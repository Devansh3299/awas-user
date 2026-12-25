import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { SaveModelConfigDto } from './dto/save-model-config.dto';
import { LlmConnectionService } from '../llm-connection/llm-connection.service';
import {
  encryptTrimmedSecret,
  maskSecretValue,
  maskStoredSecret,
  resolveStoredSecret,
} from '../common/crypto.util';
import { assertSafeExternalUrlWithDns } from '../common/ssrf.util';
import { invalidateUserLlmCache } from '../common/user-llm-cache.util';
import { sanitizePlatformErrorMessage } from '../core/filters/all-exceptions.filter';
import { getMastraBaseUrl } from '../config/mastra.config';

// ─────────────────────────────────────────────────────────────────────────────
// Static provider catalogue — the source-of-truth list for the UI
// ─────────────────────────────────────────────────────────────────────────────

export const PROVIDER_CATALOGUE = [
  {
    providerId: 'groq',
    displayName: 'Groq',
    description: 'Ultra-fast cloud inference (LPU). Best for speed-sensitive tasks.',
    requiresApiKey: true,
    supportsBaseUrl: false,
    docsUrl: 'https://console.groq.com/keys',
    models: [
      { modelId: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B', contextWindow: 131072, recommended: true },
      { modelId: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B', contextWindow: 131072, recommended: false },
      { modelId: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B Versatile', contextWindow: 128000, recommended: false },
      { modelId: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B Instant', contextWindow: 128000, recommended: false },
      { modelId: 'meta-llama/llama-4-scout-17b-16e-instruct', label: 'Llama 4 Scout 17B', contextWindow: 131072, recommended: false },
    ],
    envVars: ['GROQ_API_KEY'],
  },
  {
    providerId: 'gemini',
    displayName: 'Google Gemini',
    description: 'Google\'s multimodal LLM. Best for complex reasoning and long context.',
    requiresApiKey: true,
    supportsBaseUrl: false,
    docsUrl: 'https://aistudio.google.com/app/apikey',
    models: [
      { modelId: 'google/gemini-3.5-flash', label: 'Gemini 3.5 Flash', contextWindow: 1048576, recommended: true },
      { modelId: 'google/gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', contextWindow: 1048576, recommended: false },
      { modelId: 'google/gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite', contextWindow: 1048576, recommended: false },
      { modelId: 'google/gemini-3-flash-preview', label: 'Gemini 3 Flash Preview', contextWindow: 1048576, recommended: false },
    ],
    envVars: ['GOOGLE_GENERATIVE_AI_API_KEY'],
  },
  {
    providerId: 'anthropic',
    displayName: 'Anthropic Claude',
    description: 'Anthropic Claude frontier reasoning & coding models (configured server-side in Mastra).',
    requiresApiKey: true,
    supportsBaseUrl: false,
    docsUrl: 'https://console.anthropic.com/settings/keys',
    models: [
      { modelId: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6', contextWindow: 200000, recommended: true },
      { modelId: 'anthropic/claude-sonnet-5-5', label: 'Claude Sonnet 5.5', contextWindow: 200000, recommended: false },
      { modelId: 'anthropic/claude-opus-4-7', label: 'Claude Opus 4.7', contextWindow: 200000, recommended: false },
      { modelId: 'anthropic/claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5', contextWindow: 200000, recommended: false },
    ],
    envVars: ['ANTHROPIC_API_KEY'],
  },
  {
    providerId: 'cloudflare',
    displayName: 'Cloudflare Workers AI',
    description: 'Serverless edge AI inference on Cloudflare Workers AI (Llama 3.3, Qwen Coder, DeepSeek R1).',
    requiresApiKey: true,
    supportsBaseUrl: true,
    defaultBaseUrl: 'https://api.cloudflare.com/client/v4/accounts/a0015c58a19ec5a7d0002d201b72ef9b/ai/v1',
    docsUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    models: [
      { modelId: '@cf/ibm-granite/granite-4.0-h-micro', label: 'IBM Granite 4.0 H Micro (Free)', contextWindow: 131000, recommended: true },
      { modelId: '@cf/utter-project/eurollm-9b-it', label: 'EuroLLM 9B IT (Free)', contextWindow: 32000, recommended: false },
      { modelId: '@cf/daily-co/phonellm-mini-alpha-2', label: 'PhoneLLM Mini Alpha 2 (Free)', contextWindow: 262140, recommended: false },
      { modelId: '@cf/mistral/mistral-7b-instruct-v0.2-lora', label: 'Mistral 7B Instruct v0.2 LoRA (Free)', contextWindow: 15000, recommended: false },
      { modelId: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', label: 'Llama 3.3 70B Instruct (Fast)', contextWindow: 128000, recommended: false },
      { modelId: '@cf/meta/llama-3.1-8b-instruct', label: 'Llama 3.1 8B Instruct', contextWindow: 128000, recommended: false },
      { modelId: '@cf/qwen/qwen2.5-coder-32b-instruct', label: 'Qwen 2.5 Coder 32B', contextWindow: 32768, recommended: false },
      { modelId: '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b', label: 'DeepSeek R1 Distill Qwen 32B', contextWindow: 80000, recommended: false },
      { modelId: '@cf/mistralai/mistral-small-3.1-24b-instruct', label: 'Mistral Small 3.1 24B', contextWindow: 128000, recommended: false },
    ],
    envVars: ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'],
  },
  {
    providerId: 'ollama',
    displayName: 'Ollama (Local)',
    description: 'Privacy-first local inference. 100% on-premise, zero data leakage.',
    requiresApiKey: false,
    supportsBaseUrl: true,
    defaultBaseUrl: 'http://localhost:11434/v1',
    docsUrl: 'https://ollama.com/library',
    models: [
      { modelId: 'llama3.2', label: 'Llama 3.2 (3B)', contextWindow: 128000, recommended: true },
      { modelId: 'llama3.1', label: 'Llama 3.1 (8B)', contextWindow: 128000, recommended: false },
      { modelId: 'mistral', label: 'Mistral 7B', contextWindow: 32000, recommended: false },
      { modelId: 'gemma2', label: 'Gemma2 9B', contextWindow: 8192, recommended: false },
      { modelId: 'phi3', label: 'Phi3 (3.8B)', contextWindow: 128000, recommended: false },
      { modelId: 'codellama', label: 'Code Llama 7B', contextWindow: 16000, recommended: false },
      { modelId: 'deepseek-coder', label: 'DeepSeek Coder 6.7B', contextWindow: 16000, recommended: false },
    ],
    envVars: ['OLLAMA_BASE_URL', 'OLLAMA_MODEL'],
  },
  {
    providerId: 'openai',
    displayName: 'OpenAI',
    description: 'Industry-standard GPT models. Widely supported and feature-rich.',
    requiresApiKey: true,
    supportsBaseUrl: true,
    defaultBaseUrl: 'https://api.openai.com/v1',
    docsUrl: 'https://platform.openai.com/api-keys',
    models: [
      { modelId: 'gpt-4o', label: 'GPT-4o', contextWindow: 128000, recommended: true },
      { modelId: 'gpt-4o-mini', label: 'GPT-4o Mini', contextWindow: 128000, recommended: false },
      { modelId: 'gpt-4-turbo', label: 'GPT-4 Turbo', contextWindow: 128000, recommended: false },
      { modelId: 'gpt-3.5-turbo', label: 'GPT-3.5 Turbo', contextWindow: 16385, recommended: false },
    ],
    envVars: ['OPENAI_API_KEY'],
  },
  {
    providerId: 'mistral',
    displayName: 'Mistral AI',
    description: 'High-efficiency frontier & coding models from Mistral AI.',
    requiresApiKey: true,
    supportsBaseUrl: true,
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    docsUrl: 'https://console.mistral.ai/api-keys',
    models: [
      { modelId: 'mistral-large-latest', label: 'Mistral Large', contextWindow: 128000, recommended: true },
      { modelId: 'mistral-medium-latest', label: 'Mistral Medium', contextWindow: 128000, recommended: false },
      { modelId: 'mistral-small-latest', label: 'Mistral Small', contextWindow: 128000, recommended: false },
      { modelId: 'codestral-latest', label: 'Codestral', contextWindow: 256000, recommended: false },
      { modelId: 'ministral-8b-latest', label: 'Ministral 8B', contextWindow: 128000, recommended: false },
    ],
    envVars: ['MISTRAL_API_KEY'],
  },
  {
    providerId: 'lm-studio',
    displayName: 'LM Studio (Local)',
    description: 'OpenAI-compatible local server. Run any GGUF model privately.',
    requiresApiKey: false,
    supportsBaseUrl: true,
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    docsUrl: 'https://lmstudio.ai',
    models: [
      { modelId: 'google/gemma-4-12b-qat', label: 'Gemma 4 12B QAT', contextWindow: 8192, recommended: true },
      { modelId: 'google/gemma-3-4b', label: 'Gemma 3 4B', contextWindow: 8192, recommended: false },
      { modelId: 'nvidia/nemotron-3-nano-4b', label: 'Nemotron 3 Nano 4B', contextWindow: 4096, recommended: false },
      { modelId: 'qwen2.5-coder-7b-instruct', label: 'Qwen 2.5 Coder 7B Instruct', contextWindow: 32768, recommended: false },
      { modelId: 'zai-org/glm-4.6v-flash', label: 'GLM 4.6V Flash', contextWindow: 16384, recommended: false },
      { modelId: 'google/gemma-4-e4b', label: 'Gemma 4 E4B', contextWindow: 8192, recommended: false },
    ],
    envVars: ['LM_STUDIO_BASE_URL', 'LM_STUDIO_MODEL'],
  },
] as const;

// ─────────────────────────────────────────────────────────────────────────────

@Injectable()
export class LlmModelsService {
  private readonly logger = new Logger(LlmModelsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly llmConnectionService: LlmConnectionService,
  ) { }

  // ── 1. List all providers with runtime status and saved vault config ─────────

  /**
   * Returns the static provider catalogue enriched with:
   * - `isActive`: whether the provider is currently reachable or verified.
   * - User's saved config (masked API key, baseUrl, modelId, isEnabled, etc.)
   */
  async getProviders(userId: string) {
    // Fetch user's saved configs from both modelConfig and llmConnection
    const [savedConfigs, llmConnections] = await Promise.all([
      this.prisma.modelConfig.findMany({ where: { userId } }),
      this.prisma.llmConnection.findMany({ where: { userId } }),
    ]);
    const configMap = new Map(savedConfigs.map((c) => [c.providerId, c]));
    const connectionMap = new Map(llmConnections.map((c) => [c.providerId, c]));

    // Prepare probe inputs before launching LM Studio, Ollama, and Gemini probes concurrently
    const lmsConn = connectionMap.get('lm-studio');
    const lmsSaved = configMap.get('lm-studio');
    const lmsUrl = lmsConn?.baseUrl || lmsSaved?.baseUrl || undefined;

    const ollamaConn = connectionMap.get('ollama');
    const ollamaSaved = configMap.get('ollama');
    const ollamaUrl = (
      ollamaConn?.baseUrl ||
      ollamaSaved?.baseUrl ||
      process.env.OLLAMA_BASE_URL ||
      'http://127.0.0.1:11434/v1'
    ).replace(/\/v1\/?$/, '');

    const geminiConn = connectionMap.get('gemini');
    const geminiSaved = configMap.get('gemini');
    const geminiKeyInfo = resolveStoredSecret(geminiConn?.apiKey, geminiSaved?.apiKey);
    const geminiPlainKey =
      geminiKeyInfo.value ||
      process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
      process.env.GEMINI_API_KEY ||
      '';

    const groqConn = connectionMap.get('groq');
    const groqSaved = configMap.get('groq');
    const groqKeyInfo = resolveStoredSecret(groqConn?.apiKey, groqSaved?.apiKey);
    const groqPlainKey = groqKeyInfo.value || process.env.GROQ_API_KEY || '';

    const [lmsProbe, ollamaProbe, geminiProbe, groqProbe, mastraProvidersProbe] = await Promise.allSettled([
      this.llmConnectionService.fetchLiveModels('lm-studio'),
      this.probeOllamaModels(ollamaUrl),
      geminiPlainKey && !geminiPlainKey.includes('your-')
        ? this.fetchLiveGeminiModels(geminiPlainKey)
        : Promise.resolve([]),
      groqPlainKey && !groqPlainKey.includes('your-')
        ? this.fetchLiveGroqModels(groqPlainKey)
        : Promise.resolve([]),
      fetch(`${getMastraBaseUrl()}/api/agents/providers`, {
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(2500),
      })
        .then(async (r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ]);

    const mastraConnectedProviders = new Set<string>();
    if (mastraProvidersProbe.status === 'fulfilled' && mastraProvidersProbe.value) {
      const rawList = Array.isArray(mastraProvidersProbe.value)
        ? mastraProvidersProbe.value
        : Array.isArray(mastraProvidersProbe.value?.providers)
          ? mastraProvidersProbe.value.providers
          : [];
      for (const mp of rawList) {
        if (mp?.connected === true && typeof mp?.id === 'string') {
          const id = mp.id.toLowerCase();
          mastraConnectedProviders.add(id);
          if (id === 'google') mastraConnectedProviders.add('gemini');
        }
      }
    }

    let liveLmStudioModels: any[] = [];
    let isLmStudioReachable = false;
    if (lmsProbe.status === 'fulfilled' && lmsProbe.value) {
      const lmsResult: any = lmsProbe.value;
      if (Array.isArray(lmsResult.models) && lmsResult.models.length > 0) {
        liveLmStudioModels = lmsResult.models.filter((m: any) => {
          const id = String(m.modelId || m.id || '');
          return m.type !== 'embedding' && !/embed/i.test(id);
        });
      }
      isLmStudioReachable = Boolean(lmsResult.isServerRunning);
    }

    const liveOllamaModels: any[] =
      ollamaProbe.status === 'fulfilled' ? ollamaProbe.value.models : [];
    const isOllamaReachable =
      ollamaProbe.status === 'fulfilled' ? ollamaProbe.value.reachable : false;

    const liveGeminiModels: any[] =
      geminiProbe.status === 'fulfilled' ? geminiProbe.value : [];
    const liveGroqModels: any[] =
      groqProbe.status === 'fulfilled' ? groqProbe.value : [];

    return PROVIDER_CATALOGUE.map((provider) => {
      const saved = configMap.get(provider.providerId);
      const conn = connectionMap.get(provider.providerId);

      let models: any[] = [...provider.models];

      if (provider.providerId === 'gemini' && liveGeminiModels.length > 0) {
        models = liveGeminiModels;
      } else if (provider.providerId === 'groq' && liveGroqModels.length > 0) {
        models = liveGroqModels;
      } else if (provider.providerId === 'ollama' && liveOllamaModels.length > 0) {
        models = liveOllamaModels;
      } else if (provider.providerId === 'lm-studio' && liveLmStudioModels.length > 0) {
        models = liveLmStudioModels.map((m: any) => ({
          modelId: m.modelId || m.id,
          label: m.label || m.name || m.modelId || m.id,
          name: m.name || m.displayName,
          device: m.device || m.primaryDevice,
          deviceTag: m.deviceTag,
          devices: m.devices,
          isRemote: m.isRemote ?? false,
          isLoaded: m.isLoaded ?? false,
          params: m.params,
          architecture: m.architecture,
          quantization: m.quantization,
          contextWindow: m.contextWindow || 8192,
          recommended: Boolean(
            m.recommended ||
            (typeof (m.id || m.modelId) === 'string' &&
              ((m.id || m.modelId).includes('gemma-3-4b') || (m.id || m.modelId).includes('gemma-4-12b')))
          ),
        }));
      } else if (conn?.availableModels && Array.isArray(conn.availableModels) && conn.availableModels.length > 0) {
        models = (conn.availableModels as any[])
          .filter((m: any) => {
            const id = typeof m === 'string' ? m : String(m.modelId || m.id || '');
            return m?.type !== 'embedding' && !/embed/i.test(id);
          })
          .map((m: any) => ({
            modelId: typeof m === 'string' ? m : m.modelId || m.id,
            label: typeof m === 'string' ? m : m.label || m.name || m.modelId || m.id,
            name: m.name || m.displayName,
            device: m.device || m.primaryDevice,
            deviceTag: m.deviceTag,
            devices: m.devices,
            isRemote: m.isRemote ?? false,
            isLoaded: m.isLoaded ?? false,
            params: m.params,
            contextWindow: m.contextWindow || 8192,
            recommended: Boolean(
              m.recommended ||
              (typeof (m.id || m.modelId) === 'string' &&
                ((m.id || m.modelId).includes('gemma-3-4b') || (m.id || m.modelId).includes('gemma-4-12b')))
            ),
          }));
      }

      const keyInfo =
        provider.providerId === 'gemini'
          ? geminiKeyInfo
          : resolveStoredSecret(conn?.apiKey, saved?.apiKey);
      if (keyInfo.unreadable) {
        this.logger.warn(
          `Stored API key for provider "${provider.providerId}" (user ${userId}) could not be decrypted with the current vault key.`,
        );
      }
      const plainKey = keyInfo.value;
      const baseUrl = conn?.baseUrl || saved?.baseUrl || (provider.providerId === 'lm-studio' ? 'http://127.0.0.1:1234/v1' : undefined);
      const modelId = conn?.modelId || saved?.modelId || models[0]?.modelId;
      const isLms = provider.providerId === 'lm-studio';
      const isOllama = provider.providerId === 'ollama';
      const resolvedTestStatus = isLms
        ? (isLmStudioReachable ? (conn?.testStatus || 'ok') : 'error')
        : isOllama
          ? (isOllamaReachable ? (conn?.testStatus || 'ok') : (conn?.testStatus || saved?.testStatus))
          : keyInfo.unreadable
            ? 'error'
            : (conn?.testStatus || saved?.testStatus);

      const isMastraServerConnected =
        provider.providerId === 'anthropic' && mastraConnectedProviders.has('anthropic');
      const isProviderActive = isLms
        ? isLmStudioReachable
        : isOllama
          ? isOllamaReachable
          : Boolean(
            isMastraServerConnected ||
            ((conn?.testStatus === 'ok' || saved?.testStatus === 'ok') &&
              (conn?.isEnabled ?? saved?.isEnabled ?? true)),
          );

      return {
        ...provider,
        models,
        // Active status derived from real connectivity and saved test state
        isActive: isProviderActive,
        activeModelId: isProviderActive ? modelId : null,
        // User's saved config
        userConfig: (saved || conn)
          ? {
            hasApiKey: keyInfo.hasSecret,
            apiKeyMasked: plainKey ? maskSecretValue(plainKey) : null,
            apiKeyUnreadable: keyInfo.unreadable,
            baseUrl,
            modelId,
            isEnabled: conn?.isEnabled ?? saved?.isEnabled ?? true,
            isDefault: conn?.isDefault ?? saved?.isDefault ?? false,
            lastTested: conn?.lastTested || saved?.lastTested,
            testStatus: resolvedTestStatus,
            latencyMs: isLms && !isLmStudioReachable ? 0 : conn?.latencyMs,
          }
          : null,
      };
    });
  }

  // ── 2. Get user's saved model configs (raw) ──────────────────────────────────

  async getUserConfigs(userId: string) {
    const [configs, connections] = await Promise.all([
      this.prisma.modelConfig.findMany({ where: { userId } }),
      this.prisma.llmConnection.findMany({ where: { userId } }),
    ]);

    const connMap = new Map(connections.map((c) => [c.providerId, c]));

    // Mask API keys before returning, preferring rich llmConnection data
    return configs.map((c) => {
      const conn = connMap.get(c.providerId);
      const masked = maskStoredSecret(conn?.apiKey, c.apiKey);
      return {
        ...c,
        name: conn?.name,
        baseUrl: conn?.baseUrl || c.baseUrl,
        modelId: conn?.modelId || c.modelId,
        availableModels: conn?.availableModels,
        latencyMs: conn?.latencyMs,
        hasApiKey: masked.hasSecret,
        apiKeyUnreadable: masked.unreadable,
        apiKey: masked.masked,
      };
    });
  }

  // ── 3. Save / update a model config ─────────────────────────────────────────

  async saveConfig(userId: string, dto: SaveModelConfigDto) {
    const { providerId, apiKey, baseUrl, modelId, isEnabled, isDefault } = dto;

    // Encrypt trimmed API key at rest using AES-256-GCM
    const encodedKey = encryptTrimmedSecret(apiKey);
    const defaultUrl = providerId === 'lm-studio' ? (baseUrl || 'http://127.0.0.1:1234/v1') : baseUrl;
    if (defaultUrl) {
      await assertSafeExternalUrlWithDns(defaultUrl, {
        allowLocalhost: providerId === 'lm-studio' || providerId === 'ollama',
        label: 'Provider base URL',
      });
    }

    // If setting this provider as default, clear default from all others first
    if (isDefault) {
      await Promise.all([
        this.prisma.modelConfig.updateMany({
          where: { userId, isDefault: true },
          data: { isDefault: false },
        }),
        this.prisma.llmConnection.updateMany({
          where: { userId, isDefault: true },
          data: { isDefault: false },
        }),
      ]);
    }

    const config = await this.prisma.modelConfig.upsert({
      where: { userId_providerId: { userId, providerId } },
      create: {
        userId,
        providerId,
        apiKey: encodedKey,
        baseUrl: defaultUrl,
        modelId,
        isEnabled,
        isDefault: isDefault ?? false,
      },
      update: {
        ...(encodedKey !== undefined ? { apiKey: encodedKey } : {}),
        ...(defaultUrl !== undefined ? { baseUrl: defaultUrl } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
        isEnabled,
        ...(isDefault !== undefined ? { isDefault } : {}),
      },
    });

    // Also persist to new llmConnection collection
    try {
      await this.prisma.llmConnection.upsert({
        where: { userId_providerId: { userId, providerId } },
        create: {
          userId,
          providerId,
          name: providerId === 'lm-studio' ? 'LM Studio (127.0.0.1:1234)' : undefined,
          apiKey: encodedKey,
          baseUrl: defaultUrl,
          modelId,
          isEnabled,
          isDefault: isDefault ?? false,
        },
        update: {
          ...(encodedKey !== undefined ? { apiKey: encodedKey } : {}),
          ...(defaultUrl !== undefined ? { baseUrl: defaultUrl } : {}),
          ...(modelId !== undefined ? { modelId } : {}),
          isEnabled,
          ...(isDefault !== undefined ? { isDefault } : {}),
        },
      });
    } catch (e) {
      this.logger.warn(`llmConnection sync warning: ${e.message}`);
    }

    invalidateUserLlmCache(userId);
    const maskedSaved = maskStoredSecret(config.apiKey);
    return {
      ...config,
      hasApiKey: maskedSaved.hasSecret,
      apiKeyUnreadable: maskedSaved.unreadable,
      apiKey: maskedSaved.masked,
    };
  }

  // ── 4. Delete a config ───────────────────────────────────────────────────────

  async deleteConfig(userId: string, providerId: string) {
    const where = { userId_providerId: { userId, providerId } };
    const [existingConfig, existingConn] = await Promise.all([
      this.prisma.modelConfig.findUnique({ where, select: { id: true } }),
      this.prisma.llmConnection.findUnique({ where, select: { id: true } }),
    ]);
    if (!existingConfig && !existingConn) {
      throw new NotFoundException(`No config found for provider "${providerId}"`);
    }
    await Promise.all([
      existingConfig ? this.prisma.modelConfig.delete({ where }) : Promise.resolve(),
      existingConn ? this.prisma.llmConnection.delete({ where }) : Promise.resolve(),
    ]);
    invalidateUserLlmCache(userId);
    return { deleted: true, providerId };
  }

  // ── 5. Test connection ───────────────────────────────────────────────────────

  /**
   * Tests a provider connection by forwarding to Mastra's /api/models/test endpoint.
   * If Mastra doesn't have the endpoint, falls back to a lightweight direct ping.
   */
  async testConnection(userId: string, providerId: string, apiKey?: string, baseUrl?: string, modelId?: string) {
    let resolvedApiKey = apiKey?.trim() ? apiKey.trim() : undefined;
    let resolvedBaseUrl = baseUrl;
    let resolvedModelId = modelId;
    let savedKeyUnreadable = false;

    if (userId) {
      try {
        const [saved, conn] = await Promise.all([
          this.prisma.modelConfig.findUnique({
            where: { userId_providerId: { userId, providerId } },
            select: { apiKey: true, baseUrl: true, modelId: true },
          }),
          this.prisma.llmConnection.findUnique({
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
        this.logger.warn(`Could not resolve user saved credentials for test: ${err.message}`);
      }
    }

    const provider = PROVIDER_CATALOGUE.find((p) => p.providerId === providerId);
    if (provider?.requiresApiKey && !resolvedApiKey) {
      return {
        success: false,
        latencyMs: 0,
        message: savedKeyUnreadable
          ? `Saved API key for ${provider.displayName || providerId} could not be decrypted by the Secure Vault. Verify your vault key configuration or enter a new API key.`
          : `No API key configured for ${provider.displayName || providerId}. Please enter or save your API key.`,
      };
    }

    // Direct provider ping
    const result = await this.directProviderPing(providerId, resolvedApiKey, resolvedBaseUrl, resolvedModelId);
    await this.updateTestStatus(userId, providerId, result.success ? 'ok' : 'error', result.latencyMs);
    return result;
  }

  // ── Private helpers ──────────────────────────────────────────────────────────

  private async updateTestStatus(userId: string, providerId: string, status: 'ok' | 'error', latencyMs?: number) {
    if (!userId) return;
    try {
      const now = new Date();
      await Promise.all([
        this.prisma.modelConfig.updateMany({
          where: { userId, providerId },
          data: {
            testStatus: status,
            lastTested: now,
          },
        }),
        this.prisma.llmConnection.updateMany({
          where: { userId, providerId },
          data: {
            testStatus: status,
            lastTested: now,
            latencyMs,
          },
        }),
      ]);
      invalidateUserLlmCache(userId);
    } catch (err: any) {
      this.logger.warn(`Failed to update test status: ${err?.message}`);
    }
  }

  /**
   * Fallback direct provider connectivity check.
   * For API providers: sends a minimal API request.
   * For local providers: checks if the server responds.
   */
  private async directProviderPing(
    providerId: string,
    apiKey?: string,
    baseUrl?: string,
    modelId?: string,
  ): Promise<{ success: boolean; latencyMs: number; message: string; modelId?: string }> {
    const start = Date.now();

    try {
      switch (providerId) {
        case 'groq': {
          const key = apiKey;
          if (!key) return { success: false, latencyMs: 0, message: 'No Groq API key configured for user' };
          const resp = await fetch('https://api.groq.com/openai/v1/models', {
            headers: { Authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(10000),
          });
          if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            return { success: false, latencyMs: Date.now() - start, message: err?.error?.message ?? `HTTP ${resp.status}` };
          }
          const data = await resp.json();
          const models = data?.data?.map((m: any) => m.id) ?? [];
          return {
            success: true,
            latencyMs: Date.now() - start,
            message: `Connected. ${models.length} models available.`,
            modelId: modelId ?? models[0] ?? 'llama-3.3-70b-versatile',
          };
        }

        case 'gemini': {
          const key = apiKey;
          if (!key || key === 'your-google-api-key') {
            return { success: false, latencyMs: 0, message: 'No Google Gemini API key configured for user' };
          }
          const resp = await fetch(
            'https://generativelanguage.googleapis.com/v1beta/models',
            {
              headers: { 'x-goog-api-key': key },
              signal: AbortSignal.timeout(10000),
            },
          );
          if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            return { success: false, latencyMs: Date.now() - start, message: err?.error?.message ?? `HTTP ${resp.status}` };
          }
          return { success: true, latencyMs: Date.now() - start, message: 'Connected to Google Gemini API.', modelId: modelId ?? 'google/gemini-3.5-flash' };
        }

        case 'cloudflare': {
          const key = apiKey;
          if (!key) {
            return { success: false, latencyMs: 0, message: 'No Cloudflare API token configured for user' };
          }
          const resp = await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', {
            headers: { Authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(10000),
          });
          const data: any = await resp.json().catch(() => ({}));
          if (!resp.ok || data?.success !== true || data?.result?.status !== 'active') {
            const msg = data?.errors?.[0]?.message || `Cloudflare token verification failed (HTTP ${resp.status})`;
            return { success: false, latencyMs: Date.now() - start, message: msg };
          }
          return {
            success: true,
            latencyMs: Date.now() - start,
            message: 'Cloudflare API token verified and active.',
            modelId: modelId ?? '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
          };
        }

        case 'ollama': {
          const ollamaUrl = (baseUrl ?? process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434/v1').replace('/v1', '');
          await assertSafeExternalUrlWithDns(ollamaUrl, { allowLocalhost: true, label: 'Ollama base URL' });
          const resp = await fetch(`${ollamaUrl}/api/tags`, {
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
          });
          if (!resp.ok) {
            return { success: false, latencyMs: Date.now() - start, message: `Ollama server not reachable at ${ollamaUrl}` };
          }
          const data = await resp.json();
          const models = data?.models ?? [];
          return {
            success: true,
            latencyMs: Date.now() - start,
            message: `Ollama running. ${models.length} model(s) pulled.`,
            modelId: modelId ?? models[0]?.name ?? 'llama3.2',
          };
        }

        case 'openai': {
          const key = apiKey;
          if (!key) return { success: false, latencyMs: 0, message: 'No OpenAI API key configured for user' };
          const base = (baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
          await assertSafeExternalUrlWithDns(base, { allowLocalhost: false, label: 'OpenAI base URL' });
          const resp = await fetch(`${base}/models`, {
            headers: { Authorization: `Bearer ${key}` },
            redirect: 'error',
            signal: AbortSignal.timeout(10000),
          });
          if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            return { success: false, latencyMs: Date.now() - start, message: err?.error?.message ?? `HTTP ${resp.status}` };
          }
          return { success: true, latencyMs: Date.now() - start, message: 'Connected to OpenAI API.', modelId: modelId ?? 'gpt-4o' };
        }

        case 'mistral': {
          const key = apiKey;
          if (!key) return { success: false, latencyMs: 0, message: 'No Mistral AI API key configured for user' };
          const base = (baseUrl || 'https://api.mistral.ai/v1').replace(/\/+$/, '');
          await assertSafeExternalUrlWithDns(base, { allowLocalhost: false, label: 'Mistral base URL' });
          const resp = await fetch(`${base}/models`, {
            headers: { Authorization: `Bearer ${key}` },
            redirect: 'error',
            signal: AbortSignal.timeout(10000),
          });
          if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            return { success: false, latencyMs: Date.now() - start, message: err?.error?.message ?? err?.message ?? `HTTP ${resp.status}` };
          }
          const data = await resp.json().catch(() => ({}));
          const models = data?.data?.map((m: any) => m.id) ?? [];
          return {
            success: true,
            latencyMs: Date.now() - start,
            message: `Connected to Mistral AI. ${models.length} models available.`,
            modelId: modelId ?? 'mistral-large-latest',
          };
        }

        case 'lm-studio': {
          const rawUrl = baseUrl ?? process.env.LM_STUDIO_BASE_URL ?? 'http://127.0.0.1:1234/v1';
          const lmsUrl = rawUrl.replace(/\/+$/, '');
          await assertSafeExternalUrlWithDns(lmsUrl, { allowLocalhost: true, label: 'LM Studio base URL' });
          const modelsUrl = lmsUrl.endsWith('/v1') ? `${lmsUrl}/models` : `${lmsUrl}/v1/models`;
          const chatUrl = lmsUrl.endsWith('/v1') ? `${lmsUrl}/chat/completions` : `${lmsUrl}/v1/chat/completions`;

          const resp = await fetch(modelsUrl, { redirect: 'error', signal: AbortSignal.timeout(6000) });
          if (!resp.ok) {
            return { success: false, latencyMs: Date.now() - start, message: `LM Studio not reachable at ${modelsUrl}` };
          }
          const data = await resp.json();
          const models = (data?.data ?? []).filter((m: any) => !/embed/i.test(String(m?.id || '')));
          const activeModel = modelId ?? models[0]?.id ?? 'google/gemma-4-12b-qat';

          try {
            await fetch(chatUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                model: activeModel,
                messages: [{ role: 'user', content: 'hi' }],
                max_tokens: 5,
              }),
              redirect: 'error',
              signal: AbortSignal.timeout(10000),
            });
          } catch {
            // Models responded, chat completion verification is optional
          }

          return {
            success: true,
            latencyMs: Date.now() - start,
            message: `LM Studio running at ${lmsUrl}. ${models.length} model(s) loaded.`,
            modelId: activeModel,
          };
        }

        default:
          return { success: false, latencyMs: 0, message: `Unknown provider: ${providerId}` };
      }
    } catch (err: any) {
      return {
        success: false,
        latencyMs: Date.now() - start,
        message: sanitizePlatformErrorMessage(err?.message, 502),
      };
    }
  }

  private readonly ollamaProbeCache = new Map<
    string,
    { expiresAt: number; value: { models: any[]; reachable: boolean } }
  >();
  private readonly ollamaProbeInFlight = new Map<
    string,
    Promise<{ models: any[]; reachable: boolean }>
  >();

  private async probeOllamaModels(
    ollamaUrl: string,
  ): Promise<{ models: any[]; reachable: boolean }> {
    const key = ollamaUrl.replace(/\/+$/, '');
    const now = Date.now();
    const cached = this.ollamaProbeCache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }

    const inFlight = this.ollamaProbeInFlight.get(key);
    if (inFlight) return inFlight;

    const promise = (async () => {
      try {
        await assertSafeExternalUrlWithDns(key, {
          allowLocalhost: true,
          label: 'Ollama base URL',
        });
        const ollamaResp = await fetch(`${key}/api/tags`, {
          redirect: 'error',
          signal: AbortSignal.timeout(1200),
        });
        if (!ollamaResp.ok) {
          return { models: [], reachable: false };
        }
        const ollamaData: any = await ollamaResp.json();
        const pulled = Array.isArray(ollamaData?.models) ? ollamaData.models : [];
        const models = pulled
          .filter((m: any) => !/embed/i.test(String(m?.name || '')))
          .map((m: any) => ({
            modelId: m.name,
            label: m.name,
            contextWindow: 32768,
            recommended: false,
            isLoaded: true,
          }));
        return { models, reachable: true };
      } catch {
        return { models: [], reachable: false };
      }
    })()
      .then((value) => {
        if (this.ollamaProbeCache.size >= 16) {
          const oldest = this.ollamaProbeCache.keys().next().value;
          if (oldest) this.ollamaProbeCache.delete(oldest);
        }
        this.ollamaProbeCache.set(key, { expiresAt: Date.now() + 20_000, value });
        return value;
      })
      .finally(() => {
        this.ollamaProbeInFlight.delete(key);
      });

    this.ollamaProbeInFlight.set(key, promise);
    return promise;
  }

  private readonly MAX_GEMINI_CACHE_ENTRIES = 64;
  private readonly geminiModelsCache = new Map<string, { expiresAt: number; models: any[] }>();
  private readonly geminiModelsInFlight = new Map<string, Promise<any[]>>();

  private hashKey(rawKey: string): string {
    return crypto.createHash('sha256').update(rawKey).digest('hex');
  }

  private async fetchLiveGeminiModels(apiKey: string): Promise<any[]> {
    const cacheKey = this.hashKey(apiKey);
    const cached = this.geminiModelsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      // Refresh LRU ordering
      this.geminiModelsCache.delete(cacheKey);
      this.geminiModelsCache.set(cacheKey, cached);
      return cached.models;
    }

    const inFlight = this.geminiModelsInFlight.get(cacheKey);
    if (inFlight) return inFlight;

    const promise = (async () => {
      try {
        const resp = await fetch(
          'https://generativelanguage.googleapis.com/v1beta/models',
          {
            headers: { 'x-goog-api-key': apiKey },
            signal: AbortSignal.timeout(5000),
          },
        );
        if (!resp.ok) return [];
        const data: any = await resp.json();
        const rawList = Array.isArray(data?.models) ? data.models : [];

        const EXCLUDED_RE = /(-tts|-image|nano-banana|lyria|transcribe|robotics|computer-use|embed)/i;
        const models = rawList
          .filter((m: any) => {
            const methods: string[] = Array.isArray(m?.supportedGenerationMethods)
              ? m.supportedGenerationMethods
              : [];
            if (!methods.includes('generateContent')) return false;
            const rawName = String(m?.name || '').replace(/^models\//, '');
            if (!rawName || EXCLUDED_RE.test(rawName)) return false;
            return rawName.startsWith('gemini-') || rawName.startsWith('gemma-');
          })
          .map((m: any) => {
            const rawName = String(m.name).replace(/^models\//, '');
            return {
              modelId: `google/${rawName}`,
              label: m.displayName || rawName,
              contextWindow: Number(m.inputTokenLimit) || 1048576,
              recommended:
                rawName === 'gemini-3.5-flash' ||
                rawName === 'gemini-3.5-flash-lite' ||
                rawName === 'gemini-3.1-flash-lite',
            };
          })
          // Newest / recommended Gemini models first
          .reverse();

        if (models.length > 0) {
          if (this.geminiModelsCache.size >= this.MAX_GEMINI_CACHE_ENTRIES) {
            const oldest = this.geminiModelsCache.keys().next().value;
            if (oldest) this.geminiModelsCache.delete(oldest);
          }
          this.geminiModelsCache.set(cacheKey, {
            expiresAt: Date.now() + 5 * 60_000,
            models,
          });
        }
        return models;
      } catch {
        return [];
      }
    })().finally(() => {
      this.geminiModelsInFlight.delete(cacheKey);
    });

    this.geminiModelsInFlight.set(cacheKey, promise);
    return promise;
  }

  private readonly groqModelsCache = new Map<string, { expiresAt: number; models: any[] }>();
  private readonly groqModelsInFlight = new Map<string, Promise<any[]>>();

  private async fetchLiveGroqModels(apiKey: string): Promise<any[]> {
    const cacheKey = this.hashKey(apiKey);
    const cached = this.groqModelsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      this.groqModelsCache.delete(cacheKey);
      this.groqModelsCache.set(cacheKey, cached);
      return cached.models;
    }

    const inFlight = this.groqModelsInFlight.get(cacheKey);
    if (inFlight) return inFlight;

    const promise = (async () => {
      try {
        const resp = await fetch('https://api.groq.com/openai/v1/models', {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(5000),
        });
        if (!resp.ok) return [];
        const data: any = await resp.json();
        const rawList = Array.isArray(data?.data) ? data.data : [];

        const EXCLUDED_RE = /(whisper|tts|playai|orpheus|guard|safeguard|embed|moderation|distil-whisper)/i;
        const models = rawList
          .filter((m: any) => {
            if (m?.active === false) return false;
            const id = String(m?.id || '').trim();
            if (!id || EXCLUDED_RE.test(id)) return false;
            return true;
          })
          .map((m: any, idx: number) => {
            const id = String(m.id).trim();
            return {
              modelId: id,
              label: id,
              contextWindow: Number(m.context_window) || 128000,
              recommended: idx === 0,
            };
          });

        if (models.length > 0) {
          if (this.groqModelsCache.size >= this.MAX_GEMINI_CACHE_ENTRIES) {
            const oldest = this.groqModelsCache.keys().next().value;
            if (oldest) this.groqModelsCache.delete(oldest);
          }
          this.groqModelsCache.set(cacheKey, {
            expiresAt: Date.now() + 5 * 60_000,
            models,
          });
        }
        return models;
      } catch {
        return [];
      }
    })().finally(() => {
      this.groqModelsInFlight.delete(cacheKey);
    });

    this.groqModelsInFlight.set(cacheKey, promise);
    return promise;
  }
}
