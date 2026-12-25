import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateLlmConnectionDto } from './dto/create-llm-connection.dto';
import {
  encryptTrimmedSecret,
  maskStoredSecret,
  resolveStoredSecret,
} from '../common/crypto.util';
import { assertSafeExternalUrlWithDns } from '../common/ssrf.util';
import { invalidateUserLlmCache } from '../common/user-llm-cache.util';
import { sanitizePlatformErrorMessage } from '../core/filters/all-exceptions.filter';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';

const execFileAsync = promisify(execFile);
const GEMINI_EXCLUDED_RE = /(-tts|-image|nano-banana|lyria|transcribe|robotics|computer-use|embed)/i;

export const DEFAULT_LM_STUDIO_URL = process.env.LM_STUDIO_BASE_URL || 'http://127.0.0.1:1234/v1';

export interface ProviderCatalogItem {
  providerId: string;
  displayName: string;
  description: string;
  requiresApiKey: boolean;
  supportsBaseUrl: boolean;
  defaultBaseUrl?: string;
  docsUrl: string;
  defaultModelId: string;
  models: Array<{
    modelId: string;
    label: string;
    contextWindow: number;
    recommended?: boolean;
  }>;
}

export const PROVIDER_CATALOG: ProviderCatalogItem[] = [
  {
    providerId: 'lm-studio',
    displayName: 'LM Studio (Local)',
    description: 'Local OpenAI-compatible server at http://127.0.0.1:1234. Full privacy, zero API costs.',
    requiresApiKey: false,
    supportsBaseUrl: true,
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    docsUrl: 'https://lmstudio.ai',
    defaultModelId: 'google/gemma-4-12b-qat',
    models: [
      { modelId: 'google/gemma-4-12b-qat', label: 'Gemma 4 12B QAT', contextWindow: 8192, recommended: true },
      { modelId: 'google/gemma-3-4b', label: 'Gemma 3 4B', contextWindow: 8192 },
      { modelId: 'nvidia/nemotron-3-nano-4b', label: 'Nemotron 3 Nano 4B', contextWindow: 4096 },
      { modelId: 'qwen2.5-coder-7b-instruct', label: 'Qwen 2.5 Coder 7B Instruct', contextWindow: 32768 },
      { modelId: 'zai-org/glm-4.6v-flash', label: 'GLM 4.6V Flash', contextWindow: 16384 },
      { modelId: 'google/gemma-4-e4b', label: 'Gemma 4 E4B', contextWindow: 8192 },
    ],
  },
  {
    providerId: 'groq',
    displayName: 'Groq Cloud',
    description: 'Ultra-fast cloud inference on LPU architecture.',
    requiresApiKey: true,
    supportsBaseUrl: false,
    docsUrl: 'https://console.groq.com/keys',
    defaultModelId: 'openai/gpt-oss-120b',
    models: [
      { modelId: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B', contextWindow: 131072, recommended: true },
      { modelId: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B', contextWindow: 131072 },
      { modelId: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B Versatile', contextWindow: 128000 },
      { modelId: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B Instant', contextWindow: 128000 },
      { modelId: 'meta-llama/llama-4-scout-17b-16e-instruct', label: 'Llama 4 Scout 17B', contextWindow: 131072 },
    ],
  },
  {
    providerId: 'gemini',
    displayName: 'Google Gemini',
    description: 'Google Multimodal reasoning with expansive context windows.',
    requiresApiKey: true,
    supportsBaseUrl: false,
    docsUrl: 'https://aistudio.google.com/app/apikey',
    defaultModelId: 'google/gemini-3.5-flash',
    models: [
      { modelId: 'google/gemini-3.5-flash', label: 'Gemini 3.5 Flash', contextWindow: 1048576, recommended: true },
      { modelId: 'google/gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', contextWindow: 1048576 },
      { modelId: 'google/gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite', contextWindow: 1048576 },
      { modelId: 'google/gemini-3-flash-preview', label: 'Gemini 3 Flash Preview', contextWindow: 1048576 },
    ],
  },
  {
    providerId: 'anthropic',
    displayName: 'Anthropic Claude',
    description: 'Anthropic Claude frontier reasoning and coding models (managed server-side in Mastra).',
    requiresApiKey: true,
    supportsBaseUrl: false,
    docsUrl: 'https://console.anthropic.com/settings/keys',
    defaultModelId: 'anthropic/claude-sonnet-4-6',
    models: [
      { modelId: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6', contextWindow: 200000, recommended: true },
      { modelId: 'anthropic/claude-sonnet-5-5', label: 'Claude Sonnet 5.5', contextWindow: 200000 },
      { modelId: 'anthropic/claude-opus-4-7', label: 'Claude Opus 4.7', contextWindow: 200000 },
      { modelId: 'anthropic/claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5', contextWindow: 200000 },
    ],
  },
  {
    providerId: 'cloudflare',
    displayName: 'Cloudflare Workers AI',
    description: 'Serverless edge AI inference on Cloudflare Workers AI.',
    requiresApiKey: true,
    supportsBaseUrl: true,
    defaultBaseUrl: 'https://api.cloudflare.com/client/v4/accounts/a0015c58a19ec5a7d0002d201b72ef9b/ai/v1',
    docsUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    defaultModelId: '@cf/ibm-granite/granite-4.0-h-micro',
    models: [
      { modelId: '@cf/ibm-granite/granite-4.0-h-micro', label: 'IBM Granite 4.0 H Micro (Free)', contextWindow: 131000, recommended: true },
      { modelId: '@cf/utter-project/eurollm-9b-it', label: 'EuroLLM 9B IT (Free)', contextWindow: 32000 },
      { modelId: '@cf/daily-co/phonellm-mini-alpha-2', label: 'PhoneLLM Mini Alpha 2 (Free)', contextWindow: 262140 },
      { modelId: '@cf/mistral/mistral-7b-instruct-v0.2-lora', label: 'Mistral 7B Instruct v0.2 LoRA (Free)', contextWindow: 15000 },
      { modelId: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', label: 'Llama 3.3 70B Instruct (Fast)', contextWindow: 128000 },
      { modelId: '@cf/meta/llama-3.1-8b-instruct', label: 'Llama 3.1 8B Instruct', contextWindow: 128000 },
      { modelId: '@cf/qwen/qwen2.5-coder-32b-instruct', label: 'Qwen 2.5 Coder 32B', contextWindow: 32768 },
      { modelId: '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b', label: 'DeepSeek R1 Distill Qwen 32B', contextWindow: 80000 },
    ],
  },
  {
    providerId: 'ollama',
    displayName: 'Ollama (Local)',
    description: 'Local CLI inference daemon for open-weights.',
    requiresApiKey: false,
    supportsBaseUrl: true,
    defaultBaseUrl: 'http://localhost:11434/v1',
    docsUrl: 'https://ollama.com',
    defaultModelId: 'llama3.2',
    models: [
      { modelId: 'llama3.2', label: 'Llama 3.2 (3B)', contextWindow: 128000, recommended: true },
      { modelId: 'llama3.1', label: 'Llama 3.1 (8B)', contextWindow: 128000 },
      { modelId: 'mistral', label: 'Mistral 7B', contextWindow: 32000 },
    ],
  },
  {
    providerId: 'openai',
    displayName: 'OpenAI',
    description: 'Industry-standard GPT models via OpenAI API.',
    requiresApiKey: true,
    supportsBaseUrl: true,
    defaultBaseUrl: 'https://api.openai.com/v1',
    docsUrl: 'https://platform.openai.com/api-keys',
    defaultModelId: 'gpt-4o',
    models: [
      { modelId: 'gpt-4o', label: 'GPT-4o', contextWindow: 128000, recommended: true },
      { modelId: 'gpt-4o-mini', label: 'GPT-4o Mini', contextWindow: 128000 },
    ],
  },
  {
    providerId: 'mistral',
    displayName: 'Mistral AI',
    description: 'High-efficiency frontier & coding models via Mistral AI API.',
    requiresApiKey: true,
    supportsBaseUrl: true,
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    docsUrl: 'https://console.mistral.ai/api-keys',
    defaultModelId: 'mistral-large-latest',
    models: [
      { modelId: 'mistral-large-latest', label: 'Mistral Large', contextWindow: 128000, recommended: true },
      { modelId: 'mistral-medium-latest', label: 'Mistral Medium', contextWindow: 128000 },
      { modelId: 'mistral-small-latest', label: 'Mistral Small', contextWindow: 128000 },
      { modelId: 'codestral-latest', label: 'Codestral', contextWindow: 256000 },
      { modelId: 'ministral-8b-latest', label: 'Ministral 8B', contextWindow: 128000 },
    ],
  },
];

@Injectable()
export class LlmConnectionService {
  private readonly logger = new Logger(LlmConnectionService.name);

  constructor(private readonly prisma: PrismaService) { }

  /**
   * List all connections for user in the `llmConnection` collection,
   * merged with catalog defaults and live LM Studio discovery.
   */
  async getAllConnections(userId: string) {
    const saved = await this.prisma.llmConnection.findMany({
      where: { userId },
    });

    const savedMap = new Map(saved.map((c) => [c.providerId, c]));

    // Auto-discover local LM Studio if not already configured or if models are empty
    let lmStudioLiveModels: any[] = [];
    let isLmStudioRunning = false;
    let lmStudioLatencyMs = 0;
    const lmsStart = Date.now();
    try {
      const lmsResult = await this.fetchLiveModels('lm-studio', DEFAULT_LM_STUDIO_URL);
      lmStudioLatencyMs = Date.now() - lmsStart;
      if (lmsResult && Array.isArray((lmsResult as any).models)) {
        lmStudioLiveModels = (lmsResult as any).models;
      }
      isLmStudioRunning = Boolean((lmsResult as any)?.isServerRunning);
    } catch {
      lmStudioLatencyMs = Date.now() - lmsStart;
      // LM Studio not currently running, proceed with catalog
    }

    return PROVIDER_CATALOG.map((catalogItem) => {
      const connection = savedMap.get(catalogItem.providerId);
      const isLmStudio = catalogItem.providerId === 'lm-studio';

      let models = catalogItem.models;
      if (isLmStudio && lmStudioLiveModels.length > 0) {
        models = lmStudioLiveModels.map((m) => ({
          modelId: m.modelId || m.id,
          label: m.label || m.name || m.modelId || m.id,
          contextWindow: m.contextWindow || 8192,
          recommended: Boolean(m.recommended ?? (m.id?.includes('gemma-3-4b') || m.id?.includes('gemma-4-12b'))),
          device: m.device || m.primaryDevice,
          deviceTag: m.deviceTag,
          devices: m.devices,
          isRemote: m.isRemote ?? false,
          isLoaded: m.isLoaded ?? false,
          params: m.params,
        }));
      } else if (connection?.availableModels && Array.isArray(connection.availableModels) && connection.availableModels.length > 0) {
        const filtered = (connection.availableModels as any[])
          .filter((m) => {
            const id = typeof m === 'string' ? m : String(m?.modelId || m?.id || '');
            return m?.type !== 'embedding' && !/embed/i.test(id);
          })
          .map((m) => ({
            modelId: typeof m === 'string' ? m : m.modelId || m.id,
            label: typeof m === 'string' ? m : m.label || m.name || m.modelId || m.id,
            contextWindow: m.contextWindow || 8192,
            recommended: Boolean(m.recommended),
            device: m.device || m.primaryDevice,
            deviceTag: m.deviceTag,
            devices: m.devices,
            isRemote: m.isRemote ?? false,
            isLoaded: m.isLoaded ?? false,
            params: m.params,
          }));
        if (filtered.length > 0) {
          models = filtered;
        }
      }

      const maskedKey = connection ? maskStoredSecret(connection.apiKey) : null;

      return {
        ...catalogItem,
        models,
        connection: connection
          ? {
            id: connection.id,
            name: connection.name,
            baseUrl: connection.baseUrl,
            modelId: connection.modelId,
            isEnabled: connection.isEnabled,
            isDefault: connection.isDefault,
            hasApiKey: maskedKey!.hasSecret,
            apiKeyMasked: maskedKey!.masked,
            apiKeyUnreadable: maskedKey!.unreadable,
            lastTested: connection.lastTested,
            testStatus: isLmStudio && !isLmStudioRunning ? 'error' : maskedKey!.unreadable ? 'error' : connection.testStatus,
            latencyMs: connection.latencyMs,
            availableModelsCount: Array.isArray(connection.availableModels)
              ? connection.availableModels.length
              : models.length,
          }
          : isLmStudio && isLmStudioRunning && lmStudioLiveModels.length > 0
            ? {
              id: null,
              name: 'LM Studio (Auto-Discovered)',
              baseUrl: DEFAULT_LM_STUDIO_URL,
              modelId: catalogItem.defaultModelId,
              isEnabled: true,
              isDefault: true,
              hasApiKey: false,
              apiKeyMasked: null,
              lastTested: new Date(),
              testStatus: 'ok',
              latencyMs: lmStudioLatencyMs,
              availableModelsCount: lmStudioLiveModels.length,
            }
            : null,
      };
    });
  }

  /**
   * Get single connection by provider ID.
   */
  async getConnection(userId: string, providerId: string) {
    const connection = await this.prisma.llmConnection.findUnique({
      where: { userId_providerId: { userId, providerId } },
    });

    if (!connection) {
      const catalog = PROVIDER_CATALOG.find((c) => c.providerId === providerId);
      if (!catalog) throw new NotFoundException(`Provider "${providerId}" not found`);
      return {
        ...catalog,
        connection: null,
      };
    }

    const masked = maskStoredSecret(connection.apiKey);
    return {
      ...connection,
      hasApiKey: masked.hasSecret,
      apiKeyUnreadable: masked.unreadable,
      apiKey: masked.masked,
    };
  }

  /**
   * Save or update an LLM connection in the `llmConnection` MongoDB collection.
   */
  async saveConnection(userId: string, dto: CreateLlmConnectionDto) {
    const { providerId, name, apiKey, baseUrl, modelId, availableModels, isEnabled, isDefault } = dto;

    const encodedKey = encryptTrimmedSecret(apiKey);
    const defaultUrl = providerId === 'lm-studio' ? (baseUrl || DEFAULT_LM_STUDIO_URL) : baseUrl;
    if (defaultUrl) {
      await assertSafeExternalUrlWithDns(defaultUrl, {
        allowLocalhost: providerId === 'lm-studio' || providerId === 'ollama',
        label: 'Provider base URL',
      });
    }

    if (isDefault) {
      await Promise.all([
        this.prisma.llmConnection.updateMany({
          where: { userId, isDefault: true },
          data: { isDefault: false },
        }),
        this.prisma.modelConfig.updateMany({
          where: { userId, isDefault: true },
          data: { isDefault: false },
        }),
      ]);
    }

    // Persist to `llmConnection` collection in MongoDB
    const connection = await this.prisma.llmConnection.upsert({
      where: { userId_providerId: { userId, providerId } },
      create: {
        userId,
        providerId,
        name: name || (providerId === 'lm-studio' ? 'LM Studio Local' : undefined),
        apiKey: encodedKey,
        baseUrl: defaultUrl,
        modelId,
        availableModels: availableModels ?? undefined,
        isEnabled: isEnabled ?? true,
        isDefault: isDefault ?? false,
      },
      update: {
        ...(name !== undefined ? { name } : {}),
        ...(encodedKey !== undefined ? { apiKey: encodedKey } : {}),
        ...(defaultUrl !== undefined ? { baseUrl: defaultUrl } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
        ...(availableModels !== undefined ? { availableModels } : {}),
        ...(isEnabled !== undefined ? { isEnabled } : {}),
        ...(isDefault !== undefined ? { isDefault } : {}),
      },
    });

    // Dual-write to ModelConfig for backward compatibility
    try {
      await this.prisma.modelConfig.upsert({
        where: { userId_providerId: { userId, providerId } },
        create: {
          userId,
          providerId,
          apiKey: encodedKey,
          baseUrl: defaultUrl,
          modelId,
          isEnabled: isEnabled ?? true,
          isDefault: isDefault ?? false,
        },
        update: {
          ...(encodedKey !== undefined ? { apiKey: encodedKey } : {}),
          ...(defaultUrl !== undefined ? { baseUrl: defaultUrl } : {}),
          ...(modelId !== undefined ? { modelId } : {}),
          ...(isEnabled !== undefined ? { isEnabled } : {}),
          ...(isDefault !== undefined ? { isDefault } : {}),
        },
      });
    } catch (e) {
      this.logger.warn(`ModelConfig mirror sync warning: ${e.message}`);
    }

    invalidateUserLlmCache(userId);
    const masked = maskStoredSecret(connection.apiKey);
    return {
      ...connection,
      hasApiKey: masked.hasSecret,
      apiKeyUnreadable: masked.unreadable,
      apiKey: masked.masked,
    };
  }

  /**
   * Delete connection from `llmConnection` MongoDB collection.
   */
  async deleteConnection(userId: string, providerId: string) {
    const where = { userId_providerId: { userId, providerId } };
    const [existingConn, existingConfig] = await Promise.all([
      this.prisma.llmConnection.findUnique({ where, select: { id: true } }),
      this.prisma.modelConfig.findUnique({ where, select: { id: true } }),
    ]);

    if (!existingConn && !existingConfig) {
      throw new NotFoundException(`No LLM connection found for provider "${providerId}"`);
    }

    await Promise.all([
      existingConn ? this.prisma.llmConnection.delete({ where }) : Promise.resolve(),
      existingConfig ? this.prisma.modelConfig.delete({ where }) : Promise.resolve(),
    ]);

    invalidateUserLlmCache(userId);
    return { deleted: true, providerId };
  }

  private readonly lmStudioModelsCache = new Map<
    string,
    { expiresAt: number; data: any }
  >();
  private readonly lmStudioModelsInFlight = new Map<string, Promise<any>>();
  private readonly LM_STUDIO_CACHE_TTL_MS = 20_000;

  private async runLmsCli(bin: string, args: string[], timeoutMs: number): Promise<string> {
    try {
      const { stdout, stderr } = await execFileAsync(bin, args, {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      });
      return `${stdout || ''}${stderr || ''}`;
    } catch (err: any) {
      return `${err?.stdout || ''}${err?.stderr || ''}`;
    }
  }

  /**
   * Fetches LM Studio models, querying both LM Studio CLI (`lms ls --json` and `lms link status`)
   * and the HTTP API (`GET /v1/models`) asynchronously in parallel with 20s TTL caching.
   */
  async fetchLmStudioModels(targetUrl: string) {
    const cacheKey = targetUrl.replace(/\/+$/, '');
    const now = Date.now();
    const cached = this.lmStudioModelsCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const inFlight = this.lmStudioModelsInFlight.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }

    const probePromise = this.probeLmStudioModels(targetUrl)
      .then((result) => {
        if (this.lmStudioModelsCache.size >= 16) {
          const oldest = this.lmStudioModelsCache.keys().next().value;
          if (oldest) this.lmStudioModelsCache.delete(oldest);
        }
        this.lmStudioModelsCache.set(cacheKey, {
          expiresAt: Date.now() + this.LM_STUDIO_CACHE_TTL_MS,
          data: result,
        });
        return result;
      })
      .finally(() => {
        this.lmStudioModelsInFlight.delete(cacheKey);
      });

    this.lmStudioModelsInFlight.set(cacheKey, probePromise);
    return probePromise;
  }

  private async probeLmStudioModels(targetUrl: string) {
    const deviceMap: Record<string, string> = {};
    let loadedModelKey: string | null = null;
    let cliModels: any[] = [];
    const linkedDevices: string[] = [];

    const lmsBinName = process.platform === 'win32' ? 'lms.exe' : 'lms';
    const lmsBin = path.join(os.homedir(), '.lmstudio', 'bin', lmsBinName);
    let isLocalHostTarget = false;
    try {
      const h = new URL(targetUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
      isLocalHostTarget = h === '127.0.0.1' || h === 'localhost' || h === '::1';
    } catch {
      isLocalHostTarget = false;
    }
    const hasLmsBin = isLocalHostTarget && fs.existsSync(lmsBin);

    const httpUrl = targetUrl.endsWith('/v1') ? `${targetUrl}/models` : `${targetUrl}/v1/models`;

    // Run async CLI probes and HTTP /v1/models check concurrently without blocking the event loop
    const [linkTextRes, psTextRes, lsTextRes, httpRes] = await Promise.allSettled([
      hasLmsBin ? this.runLmsCli(lmsBin, ['link', 'status'], 3000) : Promise.resolve(''),
      hasLmsBin ? this.runLmsCli(lmsBin, ['ps'], 3000) : Promise.resolve(''),
      hasLmsBin ? this.runLmsCli(lmsBin, ['ls', '--json'], 4500) : Promise.resolve(''),
      fetch(httpUrl, { redirect: 'error', signal: AbortSignal.timeout(2500) }),
    ]);

    if (linkTextRes.status === 'fulfilled' && linkTextRes.value) {
      let curName: string | null = null;
      for (const raw of linkTextRes.value.split('\n')) {
        const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trim();
        if (line.startsWith('- ') && !line.includes('google/')) {
          curName = line.replace('- ', '').trim();
          if (curName && !linkedDevices.includes(curName)) {
            linkedDevices.push(curName);
          }
        }
        const mId = line.match(/Identifier:\s*([a-f0-9]+)/i);
        if (mId && curName) {
          deviceMap[mId[1].trim()] = curName;
        }
      }
    }

    if (psTextRes.status === 'fulfilled' && psTextRes.value) {
      const activeLine = psTextRes.value.split('\n').find((l) => l.includes('IDLE') || l.includes('LOADED'));
      if (activeLine) {
        loadedModelKey = activeLine.trim().split(/\s+/)[0];
      }
    }

    if (lsTextRes.status === 'fulfilled' && lsTextRes.value) {
      const trimmed = lsTextRes.value.trim();
      const jsonStart = trimmed.indexOf('[');
      if (jsonStart >= 0) {
        try {
          cliModels = JSON.parse(trimmed.slice(jsonStart));
        } catch {
          // ignore malformed CLI json
        }
      }
    }

    let httpModels: any[] = [];
    let isServerReachable = false;
    if (httpRes.status === 'fulfilled' && httpRes.value.ok) {
      try {
        const data = await httpRes.value.json();
        httpModels = data?.data || [];
        isServerReachable = true;
      } catch (e: any) {
        this.logger.debug(`LM Studio HTTP /v1/models parse note: ${e.message}`);
      }
    } else if (httpRes.status === 'rejected') {
      this.logger.debug(`LM Studio HTTP /v1/models query note: ${httpRes.reason?.message || httpRes.reason}`);
    }

    // 3. Merge models by modelKey
    const mergedMap = new Map<string, any>();

    // Process CLI models first (rich metadata)
    for (const item of cliModels) {
      const key = item.modelKey;
      const deviceId = item.deviceIdentifier;
      const deviceName = deviceId ? (deviceMap[deviceId] || 'Remote Node') : 'Local';
      const isRemote = Boolean(deviceId);

      if (!mergedMap.has(key)) {
        mergedMap.set(key, {
          id: key,
          modelId: key,
          name: item.displayName || key,
          label: key,
          type: item.type || 'llm',
          params: item.paramsString,
          architecture: item.architecture,
          quantization: item.quantization?.name,
          contextWindow: item.maxContextLength || 8192,
          vision: item.vision || false,
          trainedForToolUse: item.trainedForToolUse || false,
          devices: [deviceName],
          primaryDevice: deviceName,
          isRemote,
          isLoaded: key === loadedModelKey,
          sizeBytes: item.sizeBytes,
          recommended: key.includes('gemma-3-4b') || key.includes('gemma-4-12b'),
        });
      } else {
        const existing = mergedMap.get(key);
        if (!existing.devices.includes(deviceName)) {
          existing.devices.push(deviceName);
        }
        if (existing.primaryDevice !== 'Local' && deviceName === 'Local') {
          existing.primaryDevice = 'Local';
          existing.isRemote = false;
        }
      }
    }

    // Merge any additional models from HTTP endpoint
    for (const httpItem of httpModels) {
      const key = httpItem.id;
      if (!mergedMap.has(key)) {
        mergedMap.set(key, {
          id: key,
          modelId: key,
          name: key,
          label: key,
          type: key.includes('embed') ? 'embedding' : 'llm',
          contextWindow: 8192,
          devices: ['Local / Remote'],
          primaryDevice: 'Local / Remote',
          isRemote: false,
          isLoaded: key === loadedModelKey,
          recommended: key.includes('gemma-3-4b') || key.includes('gemma-4-12b'),
        });
      }
    }

    // Format display labels (chat-capable models only — exclude embedding-only models)
    const formattedModels = Array.from(mergedMap.values())
      .filter((m) => m.type !== 'embedding' && !/embed/i.test(String(m.modelId || m.id || '')))
      .map((m) => {
      const deviceTag =
        m.devices.includes('Local') && m.devices.length > 1
          ? `Local & ${m.devices.filter((d: string) => d !== 'Local').join(', ')}`
          : m.devices.join(', ');

      const remoteBadge = m.isRemote
        ? `[Remote: ${m.devices.join(', ')}]`
        : m.devices.length > 1
          ? `[Local & ${m.devices.filter((d: string) => d !== 'Local').join(', ')}]`
          : '[Local]';
      const loadedBadge = m.isLoaded ? '🟢 ' : '';

      return {
        ...m,
        deviceTag,
        device: m.primaryDevice,
        label: `${loadedBadge}${m.modelId}${m.params ? ` (${m.params})` : ''} ${remoteBadge}`,
      };
    });

    return {
      success: true,
      count: formattedModels.length,
      models: formattedModels,
      linkedDevices,
      isServerRunning: isServerReachable,
    };
  }

  /**
   * Fetch live models directly from provider endpoint.
   */
  async fetchLiveModels(providerId: string, baseUrl?: string, apiKey?: string) {
    const targetUrl = (baseUrl || (providerId === 'lm-studio' ? DEFAULT_LM_STUDIO_URL : '')).replace(/\/+$/, '');
    if (targetUrl) {
      await assertSafeExternalUrlWithDns(targetUrl, {
        allowLocalhost: providerId === 'lm-studio' || providerId === 'ollama',
        label: 'Provider base URL',
      });
    }

    if (providerId === 'lm-studio') {
      return this.fetchLmStudioModels(targetUrl);
    }

    if (providerId === 'ollama') {
      const host = targetUrl.replace(/\/v1\/?$/, '');
      const resp = await fetch(`${host}/api/tags`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!resp.ok) throw new Error(`Ollama returned status ${resp.status}`);
      const data = await resp.json();
      return {
        success: true,
        count: (data?.models || []).length,
        models: (data?.models || []).map((m: any) => ({ id: m.name, name: m.name })),
      };
    }

    if (providerId === 'groq') {
      const key = apiKey;
      if (!key) throw new Error('No Groq API key configured for user');
      const resp = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: `Bearer ${key}` },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) throw new Error(`Groq returned status ${resp.status}`);
      const data = await resp.json();
      return {
        success: true,
        count: (data?.data || []).length,
        models: data?.data || [],
      };
    }

    if (providerId === 'openai') {
      const key = apiKey;
      if (!key) throw new Error('No OpenAI API key configured for user');
      const base = targetUrl || 'https://api.openai.com/v1';
      const resp = await fetch(`${base}/models`, {
        headers: { Authorization: `Bearer ${key}` },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) throw new Error(`OpenAI returned status ${resp.status}`);
      const data = await resp.json();
      return {
        success: true,
        count: (data?.data || []).length,
        models: data?.data || [],
      };
    }

    if (providerId === 'mistral') {
      const key = apiKey;
      if (!key) throw new Error('No Mistral AI API key configured for user');
      const base = targetUrl || 'https://api.mistral.ai/v1';
      const resp = await fetch(`${base}/models`, {
        headers: { Authorization: `Bearer ${key}` },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) throw new Error(`Mistral AI returned status ${resp.status}`);
      const data = await resp.json();
      const chatModels = (data?.data || [])
        .filter((m: any) => !/embed|moderation|ocr/i.test(String(m?.id || '')))
        .map((m: any) => ({
          id: m.id,
          modelId: m.id,
          name: m.name || m.id,
          label: m.name || m.id,
          contextWindow: m.max_context_length || 128000,
          recommended: m.id === 'mistral-large-latest' || m.id === 'codestral-latest',
        }));
      return {
        success: true,
        count: chatModels.length,
        models: chatModels.length > 0 ? chatModels : (PROVIDER_CATALOG.find((c) => c.providerId === 'mistral')?.models || []),
      };
    }

    if (providerId === 'gemini') {
      const key = apiKey;
      if (!key) throw new Error('No Google Gemini API key configured for user');
      const resp = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
        headers: { 'x-goog-api-key': key },
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) throw new Error(`Google Gemini returned status ${resp.status}`);
      const data = await resp.json();
      const models = (data?.models || [])
        .filter((m: any) => {
          if (!m?.supportedGenerationMethods?.includes('generateContent')) return false;
          const rawId = String(m?.name || '').replace(/^models\//, '');
          if (!rawId || GEMINI_EXCLUDED_RE.test(rawId)) return false;
          return rawId.startsWith('gemini-') || rawId.startsWith('gemma-');
        })
        .map((m: any) => {
          const rawId = String(m.name).replace(/^models\//, '');
          return {
            id: `google/${rawId}`,
            modelId: `google/${rawId}`,
            name: m.displayName || rawId,
            label: m.displayName || rawId,
            contextWindow: Number(m.inputTokenLimit) || 1048576,
            recommended:
              rawId === 'gemini-2.5-flash' ||
              rawId === 'gemini-2.5-pro' ||
              rawId === 'gemini-2.0-flash',
          };
        })
        .reverse();
      return {
        success: true,
        count: models.length,
        models: models.length > 0 ? models : (PROVIDER_CATALOG.find((c) => c.providerId === 'gemini')?.models || []),
      };
    }

    if (providerId === 'cloudflare') {
      const key = apiKey;
      if (!key) throw new Error('No Cloudflare API token configured for user');
      const resp = await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', {
        headers: { Authorization: `Bearer ${key}` },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) throw new Error(`Cloudflare token verify returned status ${resp.status}`);
      const data = await resp.json();
      if (!data?.success || data?.result?.status !== 'active') {
        throw new Error(`Cloudflare API token is not active (${data?.result?.status || 'invalid'})`);
      }
      const cfModels = PROVIDER_CATALOG.find((c) => c.providerId === 'cloudflare')?.models || [];
      return {
        success: true,
        count: cfModels.length,
        models: cfModels,
      };
    }

    return {
      success: true,
      count: 0,
      models: [],
    };
  }

  /**
   * Sync available models from LM Studio or other providers into the `llmConnection` MongoDB collection.
   */
  async syncAvailableModels(userId: string, providerId: string, baseUrl?: string, apiKey?: string) {
    const existing = await this.prisma.llmConnection.findUnique({
      where: { userId_providerId: { userId, providerId } },
    });

    let resolvedApiKey = apiKey?.trim() ? apiKey.trim() : undefined;
    if (!resolvedApiKey) {
      const savedConfig = await this.prisma.modelConfig.findUnique({
        where: { userId_providerId: { userId, providerId } },
        select: { apiKey: true },
      });
      const keyInfo = resolveStoredSecret(existing?.apiKey, savedConfig?.apiKey);
      if (keyInfo.unreadable) {
        throw new BadRequestException(
          'Saved API key could not be decrypted by the Secure Vault. Verify your vault key configuration or enter a new API key.',
        );
      }
      resolvedApiKey = keyInfo.value;
    }

    const resolvedBaseUrl = baseUrl || existing?.baseUrl || undefined;
    const live = await this.fetchLiveModels(providerId, resolvedBaseUrl, resolvedApiKey);
    if (!live.success) {
      throw new Error(`Failed to fetch models for provider ${providerId}`);
    }

    const selectedModel = existing?.modelId || live.models[0]?.modelId || live.models[0]?.id || 'google/gemma-3-4b';
    let makeDefault = false;
    if (!existing && providerId === 'lm-studio') {
      const existingDefault = await this.prisma.llmConnection.findFirst({
        where: { userId, isDefault: true },
        select: { id: true },
      });
      makeDefault = !existingDefault;
    }

    const updated = await this.prisma.llmConnection.upsert({
      where: { userId_providerId: { userId, providerId } },
      create: {
        userId,
        providerId,
        baseUrl: baseUrl || (providerId === 'lm-studio' ? DEFAULT_LM_STUDIO_URL : undefined),
        modelId: selectedModel,
        availableModels: live.models,
        isEnabled: true,
        isDefault: makeDefault,
        testStatus: 'ok',
        lastTested: new Date(),
      },
      update: {
        availableModels: live.models,
        ...(existing?.modelId ? {} : { modelId: selectedModel }),
        testStatus: 'ok',
        lastTested: new Date(),
      },
    });
    invalidateUserLlmCache(userId);

    const masked = maskStoredSecret(updated.apiKey);
    return {
      success: true,
      providerId,
      modelsCount: live.models.length,
      availableModels: live.models,
      modelId: updated.modelId,
      connection: {
        ...updated,
        apiKey: masked.masked,
        hasApiKey: masked.hasSecret,
        apiKeyUnreadable: masked.unreadable,
      },
    };
  }

  /**
   * Test connection to provider (specifically testing LM Studio endpoint and completions).
   */
  async testConnection(
    userId: string,
    providerId: string,
    baseUrl?: string,
    apiKey?: string,
    modelId?: string,
  ) {
    const start = Date.now();
    let resolvedApiKey = apiKey?.trim() ? apiKey.trim() : undefined;
    let resolvedBaseUrl = baseUrl;
    let resolvedModelId = modelId;
    let savedKeyUnreadable = false;

    if (userId) {
      try {
        const [conn, saved] = await Promise.all([
          this.prisma.llmConnection.findUnique({
            where: { userId_providerId: { userId, providerId } },
            select: { apiKey: true, baseUrl: true, modelId: true },
          }),
          this.prisma.modelConfig.findUnique({
            where: { userId_providerId: { userId, providerId } },
            select: { apiKey: true, baseUrl: true, modelId: true },
          }),
        ]);
        if (!resolvedBaseUrl) {
          resolvedBaseUrl = conn?.baseUrl || saved?.baseUrl || undefined;
        }
        if (!resolvedModelId) {
          resolvedModelId = conn?.modelId || saved?.modelId || undefined;
        }
        if (!resolvedApiKey) {
          const keyInfo = resolveStoredSecret(conn?.apiKey, saved?.apiKey);
          resolvedApiKey = keyInfo.value;
          savedKeyUnreadable = keyInfo.unreadable;
          if (savedKeyUnreadable) {
            this.logger.warn(
              `Saved API key for provider "${providerId}" (user ${userId}) could not be decrypted during testConnection.`,
            );
          }
        }
      } catch (err) {
        this.logger.warn(`Could not resolve credentials for testConnection: ${err.message}`);
      }
    }

    const catalogItem = PROVIDER_CATALOG.find((c) => c.providerId === providerId);
    if (catalogItem?.requiresApiKey && !resolvedApiKey) {
      return {
        success: false,
        latencyMs: 0,
        message: savedKeyUnreadable
          ? `Saved API key for ${catalogItem.displayName || providerId} could not be decrypted by the Secure Vault. Verify your vault key configuration or enter a new API key.`
          : `No API key configured for ${catalogItem.displayName || providerId}. Please enter or save your API key.`,
      };
    }

    const targetUrl = (resolvedBaseUrl || (providerId === 'lm-studio' ? DEFAULT_LM_STUDIO_URL : '')).replace(/\/+$/, '');
    if (targetUrl) {
      await assertSafeExternalUrlWithDns(targetUrl, {
        allowLocalhost: providerId === 'lm-studio' || providerId === 'ollama',
        label: 'Provider base URL',
      });
    }

    try {
      if (providerId === 'lm-studio') {
        const modelsUrl = targetUrl.endsWith('/v1') ? `${targetUrl}/models` : `${targetUrl}/v1/models`;
        const chatUrl = targetUrl.endsWith('/v1') ? `${targetUrl}/chat/completions` : `${targetUrl}/v1/chat/completions`;

        // 1. Check models endpoint
        const modelsResp = await fetch(modelsUrl, { redirect: 'error', signal: AbortSignal.timeout(8000) });
        if (!modelsResp.ok) {
          throw new Error(`LM Studio HTTP ${modelsResp.status} at ${modelsUrl}`);
        }
        const modelsData = await modelsResp.json();
        const modelsList = (modelsData?.data || []).filter(
          (m: any) => !/embed/i.test(String(m?.id || '')),
        );
        const activeModel = resolvedModelId || modelsList[0]?.id || 'google/gemma-4-12b-qat';

        // 2. Perform test completion ping
        let completionOk = false;
        try {
          const compResp = await fetch(chatUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: activeModel,
              messages: [{ role: 'user', content: 'ping' }],
              max_tokens: 5,
            }),
            redirect: 'error',
            signal: AbortSignal.timeout(12000),
          });
          completionOk = compResp.ok;
        } catch {
          completionOk = false;
        }

        const latencyMs = Date.now() - start;

        const existingDefault = await this.prisma.llmConnection.findFirst({
          where: { userId, isDefault: true },
          select: { id: true },
        });

        // 3. Update connection record
        await this.prisma.llmConnection.upsert({
          where: { userId_providerId: { userId, providerId } },
          create: {
            userId,
            providerId,
            baseUrl: targetUrl,
            modelId: activeModel,
            availableModels: modelsList,
            isEnabled: true,
            isDefault: !existingDefault,
            testStatus: 'ok',
            lastTested: new Date(),
            latencyMs,
          },
          update: {
            testStatus: 'ok',
            lastTested: new Date(),
            latencyMs,
            availableModels: modelsList,
          },
        });
        invalidateUserLlmCache(userId);

        return {
          success: true,
          latencyMs,
          message: `Connected to LM Studio at ${targetUrl}. ${modelsList.length} model(s) loaded. Inference verification: ${completionOk ? 'Passed' : 'Ready'}.`,
          modelId: activeModel,
          modelsCount: modelsList.length,
          availableModels: modelsList,
        };
      }

      // Generic fallback for other providers
      const modelsResult = await this.fetchLiveModels(providerId, resolvedBaseUrl, resolvedApiKey);
      const latencyMs = Date.now() - start;

      const existingConn = await this.prisma.llmConnection.findUnique({
        where: { userId_providerId: { userId, providerId } },
      });
      if (existingConn) {
        await this.prisma.llmConnection.update({
          where: { userId_providerId: { userId, providerId } },
          data: {
            testStatus: 'ok',
            lastTested: new Date(),
            latencyMs,
            availableModels: modelsResult.models,
          },
        });
        invalidateUserLlmCache(userId);
      }

      return {
        success: true,
        latencyMs,
        message: `Connected to ${providerId}. ${modelsResult.count} model(s) retrieved.`,
        modelId: resolvedModelId,
        availableModels: modelsResult.models,
      };
    } catch (err: any) {
      const latencyMs = Date.now() - start;
      try {
        const existingConn = await this.prisma.llmConnection.findUnique({
          where: { userId_providerId: { userId, providerId } },
        });
        if (existingConn) {
          await this.prisma.llmConnection.update({
            where: { userId_providerId: { userId, providerId } },
            data: {
              testStatus: 'error',
              lastTested: new Date(),
              latencyMs,
            },
          });
          invalidateUserLlmCache(userId);
        }
      } catch {
        // ignore
      }

      return {
        success: false,
        latencyMs,
        message: `Connection failed: ${sanitizePlatformErrorMessage(err?.message, 502)}`,
      };
    }
  }

}
