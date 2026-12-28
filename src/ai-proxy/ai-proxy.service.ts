import {
  Injectable,
  Logger,
  BadRequestException,
  BadGatewayException,
  UnauthorizedException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TokensService } from '../tokens/tokens.service';
import { AgentMetadataService, isSystemAgentId } from '../agents/agent-metadata.service';
import { WorkflowMetadataService } from '../workflows/workflow-metadata.service';
import { UsageService } from '../usage/usage.service';
import { tryDecryptSecret } from '../common/crypto.util';
import { assertSafeExternalUrl, assertSafeExternalUrlWithDns } from '../common/ssrf.util';
import { isValidObjectId } from '../common/object-id.util';
import { getUserLlmBundle } from '../common/user-llm-cache.util';
import { sanitizePlatformErrorMessage } from '../core/filters/all-exceptions.filter';
import { Request } from 'express';
import * as http from 'node:http';
import * as https from 'node:https';
import { Readable } from 'node:stream';
import { getMastraBaseUrl } from '../config/mastra.config';
import {
  renderInteractiveDocumentHtml,
  stripHtmlEnhancements,
  upgradeInteractiveHtmlDocument,
} from './generated-document-template';

function engineFetch(
  url: string,
  init: RequestInit = {},
  timeoutMs = 15_000,
): Promise<Response> {
  if (init.signal) return fetch(url, init);
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

const WORKFLOW_EXECUTION_SCOPES = [
  'files:read',
  'files:write',
  'calendar:read',
  'calendar:write',
  'email:read',
  'email:draft',
  'tasks:read',
  'tasks:write',
  'crm:read',
  'crm:write',
  'production:read',
  'production:write',
  'finance:read',
  'finance:write',
  'campaigns:read',
  'knowledge:search',
  'project:read',
  'project:write',
  'approvals:read',
  'approvals:write',
  'data:read',
];

interface MastraResponse {
  status: number;
  data: any;
}

interface ProxyOptions {
  injectRequestContext?: boolean;
  preserveQuery?: boolean;
  invalidateAgents?: boolean;
  invalidateWorkflows?: boolean;
  timeoutMs?: number;
  methodOverride?: string;
}

function normalizeProviderAlias(provider?: string | null): string {
  const raw = String(provider || '').trim().toLowerCase();
  if (!raw || raw === 'custom') return '';
  if (raw === 'google') return 'gemini';
  if (raw === 'lmstudio') return 'lm-studio';
  return raw;
}

function inferProviderFromModelId(modelId?: string | null): string {
  const raw = String(modelId || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw === 'local-hardware' || raw.includes('gemma-3') || raw.includes('gemma-4') || raw.startsWith('google/gemma')) {
    return 'lm-studio';
  }
  if (raw.startsWith('google/') || raw.startsWith('gemini')) return 'gemini';
  if (raw.startsWith('anthropic/') || raw.startsWith('anthropic:') || raw.startsWith('claude')) {
    return 'anthropic';
  }
  if (raw.startsWith('cloudflare/') || raw.startsWith('cloudflare:') || raw.startsWith('@cf/')) {
    return 'cloudflare';
  }
  if (
    raw.startsWith('mistral') ||
    raw.startsWith('codestral') ||
    raw.startsWith('ministral') ||
    raw.startsWith('pixtral') ||
    raw.startsWith('open-mistral')
  ) {
    return 'mistral';
  }
  if (
    raw.startsWith('groq/') ||
    raw.startsWith('llama-3') ||
    raw.startsWith('llama3-') ||
    raw.startsWith('mixtral') ||
    raw.startsWith('gemma2-9b') ||
    raw.includes('gpt-oss')
  ) {
    return 'groq';
  }
  if (
    raw.startsWith('openai/') ||
    raw.startsWith('gpt-') ||
    raw.startsWith('o1') ||
    raw.startsWith('o3') ||
    raw.startsWith('o4')
  ) {
    return 'openai';
  }
  if (
    raw.startsWith('ollama/') ||
    raw.startsWith('llama3.2') ||
    raw.startsWith('llama3.1') ||
    raw.startsWith('phi3') ||
    raw.startsWith('codellama') ||
    raw.startsWith('deepseek-coder')
  ) {
    return 'ollama';
  }
  return '';
}

function inferStoredModelSpec(
  rawModelId?: string | null,
  rawProvider?: string | null,
): { provider: string; name: string } {
  const model = String(rawModelId || 'google/gemma-4-12b-qat').trim();
  const explicit = normalizeProviderAlias(rawProvider);
  const resolved = explicit || inferProviderFromModelId(model);

  if (resolved === 'gemini') {
    return { provider: 'google', name: model.replace(/^google\//i, '') };
  }
  if (resolved === 'anthropic') {
    return { provider: 'anthropic', name: model.replace(/^anthropic[/:]/i, '') };
  }
  if (resolved === 'cloudflare') {
    return { provider: 'cloudflare', name: model.replace(/^cloudflare[/:]/i, '') };
  }
  if (resolved === 'groq') {
    return { provider: 'groq', name: model.replace(/^groq\//i, '') };
  }
  if (resolved === 'openai') {
    return { provider: 'openai', name: model.replace(/^openai\//i, '') };
  }
  if (resolved === 'mistral') {
    return { provider: 'mistral', name: model.replace(/^mistral\//i, '') };
  }
  if (resolved === 'ollama') {
    return { provider: 'ollama', name: model.replace(/^ollama\//i, '') };
  }
  if (resolved === 'lm-studio') {
    return {
      provider: 'lm-studio',
      name: model === 'local-hardware' ? 'google/gemma-4-12b-qat' : model,
    };
  }
  return { provider: 'lm-studio', name: model };
}

function defaultModelForProvider(providerId: string): string {
  switch (normalizeProviderAlias(providerId)) {
    case 'gemini':
      return 'google/gemini-3.5-flash';
    case 'anthropic':
      return 'anthropic/claude-sonnet-4-6';
    case 'cloudflare':
      return '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
    case 'groq':
      return 'llama-3.3-70b-versatile';
    case 'openai':
      return 'gpt-4o';
    case 'mistral':
      return 'mistral-large-latest';
    case 'ollama':
      return 'llama3.2';
    case 'lm-studio':
    default:
      return 'google/gemma-4-12b-qat';
  }
}

function isEphemeralOrWorkflowAgent(agent: any): boolean {
  if (!agent) return true;
  const idStr = String(agent.id || agent.name || '').trim().toLowerCase();
  const nameStr = String(agent.name || '').trim().toLowerCase();
  if (idStr === 'agent-builder-agent' || idStr === 'studio-chat-agent') return false;
  return (
    agent.isWorkflowAgent === true ||
    agent.metadata?.isWorkflowAgent === true ||
    Boolean(agent.workflowId || agent.metadata?.workflowId) ||
    String(agent.username || agent.metadata?.username || '').trim().toLowerCase() === 'crew studio' ||
    idStr.startsWith('wf-') ||
    idStr.startsWith('custom-wf-') ||
    idStr.startsWith('agent-') ||
    idStr.startsWith('agent_') ||
    /^custom-(?:agent-)?\d{10,}(?:-\d+)?$/i.test(idStr) ||
    idStr === 'custom-agent-researcher' ||
    idStr === 'custom-agent-writer' ||
    /^(?:wf|agent)[\s_-]\d+/i.test(nameStr) ||
    /^custom agent\s*\((?:wf-|agent-|\d)/i.test(nameStr)
  );
}

export function normalizeAgentExecutionBody(body: any) {
  const messages = body?.messages;
  if (!messages) {
    return body;
  }

  const incomingThreadId = body?.threadId ?? body?.memory?.thread;
  const incomingResourceId = body?.resourceId ?? body?.memory?.resource ?? 'default-user';
  const { threadId, resourceId, memory, ...rest } = body;

  if (incomingThreadId) {
    return {
      ...rest,
      threadId: incomingThreadId,
      resourceId: incomingResourceId,
      memory: {
        ...(memory ?? {}),
        thread: incomingThreadId,
        resource: incomingResourceId,
      },
    };
  }

  return {
    ...rest,
  };
}

@Injectable()
export class AiProxyService {
  private readonly logger = new Logger(AiProxyService.name);
  private agentCache: { data: any[]; timestamp: number } | null = null;
  private workflowCache: { data: any; timestamp: number } | null = null;
  private readonly CACHE_TTL_MS = 10_000;

  private decryptProviderApiKey(
    rawKey: string | null | undefined,
    providerId: string,
    userId: string,
    isDefault = false,
  ): string | undefined {
    const dec = tryDecryptSecret(rawKey);
    if (dec.unreadable) {
      const label = isDefault ? 'default cloud provider' : 'provider';
      this.logger.warn(
        `Stored API key for ${label} "${providerId}" (user ${userId}) could not be decrypted with the current vault key.`,
      );
    }
    return !dec.unreadable && dec.value ? dec.value : undefined;
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokensService: TokensService,
    private readonly agentMetadata: AgentMetadataService,
    private readonly workflowMetadata: WorkflowMetadataService,
    private readonly usageService: UsageService,
  ) { }

  invalidateAgentCache() {
    this.agentCache = null;
  }

  invalidateWorkflowCache() {
    this.workflowCache = null;
  }

  private getInternalHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const secret = process.env.INTERNAL_API_SECRET?.trim();
    if (secret) {
      headers['x-internal-secret'] = secret;
    }
    return headers;
  }

  private async safeParseResponse(response: Response): Promise<any> {
    const contentType = response.headers.get('content-type') || '';
    const text = await response.text().catch(() => '');
    if (!text) return null;
    if (
      contentType.includes('application/json') ||
      text.trim().startsWith('{') ||
      text.trim().startsWith('[')
    ) {
      try {
        return JSON.parse(text);
      } catch {
        return { raw: text };
      }
    }
    return { raw: text };
  }

  /**
   * Fetches raw runtime + stored agent definitions from the Mastra engine (cached for 10s).
   * Used internally for enriching MongoDB-authorized agents and studio chat roster.
   */
  async listAgents(forceRefresh = false): Promise<any[]> {
    const now = Date.now();
    if (!forceRefresh && this.agentCache && now - this.agentCache.timestamp < this.CACHE_TTL_MS) {
      return this.agentCache.data;
    }

    const baseUrl = getMastraBaseUrl();

    try {
      const [agentsRes, storedRes] = await Promise.all([
        engineFetch(`${baseUrl}/api/agents`, {
          headers: { 'Content-Type': 'application/json' },
        }),
        engineFetch(`${baseUrl}/api/stored/agents?perPage=200`, {
          headers: { 'Content-Type': 'application/json' },
        }).catch(() => null),
      ]);

      if (!agentsRes.ok) {
        return this.agentCache?.data || [];
      }

      const data = await agentsRes.json();
      const rawList = Array.isArray(data)
        ? data
        : Object.entries(data ?? {}).map(([key, val]: [string, any]) => ({
          id: val?.id || key,
          ...(val ?? {}),
        }));

      const storedMap = new Map<string, any>();
      if (storedRes && storedRes.ok) {
        try {
          const storedData = await storedRes.json();
          const storedList = Array.isArray(storedData?.agents) ? storedData.agents : [];
          for (const sa of storedList) {
            if (sa?.id) storedMap.set(sa.id, sa);
          }
        } catch {
          // ignore stored metadata enrichment errors
        }
      }

      const list = rawList
        .filter((a) => !isEphemeralOrWorkflowAgent(a))
        .map((agent) => {
          const stored = storedMap.get(agent.id);
          if (!stored) return agent;
          const storedModelName =
            stored.model && !Array.isArray(stored.model)
              ? stored.model.name || stored.model.modelId
              : undefined;
          const storedProvider =
            stored.model && !Array.isArray(stored.model) ? stored.model.provider : undefined;
          return {
            ...agent,
            modelId: agent.modelId || storedModelName,
            provider: agent.provider || storedProvider,
            storedStatus: stored.status,
            activeVersionId: stored.activeVersionId,
            updatedAt: stored.updatedAt || agent.updatedAt,
            createdAt: stored.createdAt || agent.createdAt,
            metadata: {
              ...(agent.metadata ?? {}),
              ...(stored.metadata ?? {}),
            },
          };
        });

      this.agentCache = { data: list, timestamp: now };
      return list;
    } catch {
      return this.agentCache?.data || [];
    }
  }

  /**
   * Lists agents available in Studio Chat strictly scoped to the authenticated user:
   * the user's owned/installed agents plus built-in system co-pilots.
   */
  async listStudioChatAgents(userId: string) {
    if (!userId) return [];
    const [scopedAgents, runtimeAgents] = await Promise.all([
      this.listScopedAgents(userId),
      this.listAgents(),
    ]);
    const systemCopilots = (runtimeAgents || []).filter((a: any) =>
      isSystemAgentId(a?.id || a?.mastraAgentId),
    );
    const seen = new Set<string>();
    const combined: any[] = [];
    for (const a of [...scopedAgents, ...systemCopilots]) {
      const key = String(a?.mastraAgentId || a?.id || '');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      combined.push(a);
    }
    return combined;
  }

  /**
   * Computes workflow run counts strictly from the authenticated user's own runs.
   */
  async listWorkflowRunCountsScoped(userId: string) {
    if (!userId || !/^[0-9a-fA-F]{24}$/.test(userId)) {
      return { counts: {} };
    }
    const runs = await this.prisma.workflowRun.findMany({
      where: { userId },
      select: { workflowId: true },
    });
    const counts: Record<string, number> = {};
    for (const r of runs) {
      if (r.workflowId) {
        counts[r.workflowId] = (counts[r.workflowId] || 0) + 1;
      }
    }
    return { counts };
  }

  /**
   * Agent Repository listing:
   * Strictly filtered via AWAS MongoDB `Agent` metadata to return ONLY agents where:
   *   - current user is `ownerId`, OR
   *   - current user is listed in `installedBy`.
   * Enriched with live Mastra runtime details when available (gracefully falls back to MongoDB metadata).
   */
  async listScopedAgents(userId?: string, _forceRefresh = false) {
    if (!userId) {
      return [];
    }

    const dbAgents = await this.agentMetadata.listUserAccessibleAgentSummaries(userId);
    return dbAgents.map((dbAgent: any) =>
      this.agentMetadata.formatAgentSummary(dbAgent, userId),
    );
  }

  /**
   * Returns single agent details enriched with live Mastra runtime + stored agent state
   * and authoritative MongoDB ownership/marketplace metadata.
   */
  async getAgentDetails(req: Request, agentId: string): Promise<MastraResponse> {
    const userId = (req.user as any)?.id ? String((req.user as any).id) : undefined;
    const { record } = await this.agentMetadata.assertAccess(agentId, userId);

    const mastraId = record?.mastraAgentId || agentId;
    const baseUrl = getMastraBaseUrl();
    const encodedId = encodeURIComponent(mastraId);

    const [runtimeRes, storedRes] = await Promise.all([
      engineFetch(`${baseUrl}/api/agents/${encodedId}`, {
        headers: { 'Content-Type': 'application/json' },
      })
        .then(async (r) => ({ ok: r.ok, status: r.status, data: await this.safeParseResponse(r) }))
        .catch(() => ({ ok: false, status: 502, data: null })),
      engineFetch(`${baseUrl}/api/stored/agents/${encodedId}`, {
        headers: { 'Content-Type': 'application/json' },
      })
        .then(async (r) => ({ ok: r.ok, status: r.status, data: await this.safeParseResponse(r) }))
        .catch(() => ({ ok: false, status: 502, data: null })),
    ]);

    const runtimeData = runtimeRes.ok && runtimeRes.data ? runtimeRes.data : null;
    const storedData = storedRes.ok && storedRes.data ? storedRes.data : null;

    let mergedRuntime: any = runtimeData ? { ...runtimeData } : storedData ? { ...storedData } : null;
    if (mergedRuntime && storedData && typeof storedData === 'object') {
      const storedModelName =
        storedData.model && !Array.isArray(storedData.model)
          ? storedData.model.name || storedData.model.modelId
          : undefined;
      const storedProvider =
        storedData.model && !Array.isArray(storedData.model) ? storedData.model.provider : undefined;
      mergedRuntime = {
        ...mergedRuntime,
        id: mergedRuntime.id || storedData.id || mastraId,
        modelId: mergedRuntime.modelId || storedModelName,
        provider: mergedRuntime.provider || storedProvider,
        storedStatus: storedData.status,
        activeVersionId: storedData.activeVersionId,
        resolvedVersionId: storedData.resolvedVersionId,
        defaultOptions: storedData.defaultOptions ?? mergedRuntime.defaultOptions,
        storedTools: storedData.tools,
        storedModel: storedData.model,
        isStored: true,
      };
    }

    if (record) {
      return {
        status: 200,
        data: this.agentMetadata.formatAgentView(record, mergedRuntime, userId),
      };
    }

    if (mergedRuntime) {
      return {
        status: 200,
        data: {
          ...mergedRuntime,
          id: mergedRuntime.id || mastraId,
          mastraAgentId: mergedRuntime.id || mastraId,
          isOwner: false,
          isInstalled: false,
          isPublished: false,
          installedBy: [],
          installedCount: 0,
        },
      };
    }

    throw new NotFoundException(`Agent "${agentId}" not found.`);
  }

  /**
   * Enforces strict ownership against AWAS MongoDB before allowing edit/delete/version/model mutations.
   */
  async assertAgentOwnership(req: Request, agentId: string) {
    const userId = (req.user as any)?.id;
    return this.agentMetadata.assertOwnership(agentId, userId, true);
  }

  /**
   * Enforces read/execution access (owner, installer, published, or system co-pilot).
   */
  async assertAgentAccess(req: Request, agentId: string) {
    const userId = (req.user as any)?.id;
    return this.agentMetadata.assertAccess(agentId, userId);
  }

  /**
   * Creates a new agent in Mastra AND creates its authoritative ownership record in AWAS MongoDB.
   */
  async createStoredAgentForUser(req: Request): Promise<MastraResponse> {
    const userId = (req.user as any)?.id;
    if (!userId) {
      throw new UnauthorizedException('Authentication required to create an agent.');
    }

    const identity = await this.agentMetadata.resolveUserIdentity(userId);
    const body = req.body && typeof req.body === 'object' ? { ...req.body } : {};

    const rawName = String(body.name || 'Untitled Agent').trim();
    const slugBase =
      rawName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
        .slice(0, 40) || 'agent';
    const mastraAgentId =
      typeof body.id === 'string' && body.id.trim()
        ? body.id.trim()
        : `custom-${slugBase}-${Date.now()}`;
    if (isSystemAgentId(mastraAgentId)) {
      throw new BadRequestException('Cannot create an agent with a reserved system identifier.');
    }

    // Verify no other user already owns this agent ID before mutating the runtime
    await this.agentMetadata.assertOwnership(mastraAgentId, userId, false);

    const instructions =
      body.instructions ||
      body.systemPrompt ||
      `You are ${rawName}, an autonomous AI specialist.`;

    const modelSpec =
      body.model && typeof body.model === 'object'
        ? body.model
        : inferStoredModelSpec(body.modelId || body.model || 'google/gemma-4-12b-qat', body.provider);

    const toolsRecord =
      body.tools && typeof body.tools === 'object' && !Array.isArray(body.tools)
        ? body.tools
        : Array.isArray(body.tools)
          ? body.tools.reduce((acc: Record<string, any>, t: any) => {
            const tid = typeof t === 'string' ? t : t?.id || t?.name;
            if (tid) acc[tid] = { description: typeof t === 'object' ? t?.description : undefined };
            return acc;
          }, {})
          : {};

    const storedPayload = {
      ...body,
      id: mastraAgentId,
      name: rawName,
      description: body.description || '',
      instructions,
      authorId: identity.ownerId,
      model: modelSpec,
      ...(Object.keys(toolsRecord).length > 0 ? { tools: toolsRecord } : {}),
      metadata: {
        ...(body.metadata ?? {}),
        source: body.metadata?.source || 'repository',
        userId: identity.ownerId,
        ownerId: identity.ownerId,
        organizationId: identity.organizationId,
        username: identity.owner.name,
        ownerEmail: identity.owner.email,
      },
    };

    const baseUrl = getMastraBaseUrl();
    const [storedRes] = await Promise.all([
      engineFetch(`${baseUrl}/api/stored/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(storedPayload),
      }).catch(() => null),
      engineFetch(`${baseUrl}/internal/agents/register`, {
        method: 'POST',
        headers: this.getInternalHeaders(),
        body: JSON.stringify({
          id: mastraAgentId,
          name: rawName,
          description: body.description || '',
          instructions,
          modelId: modelSpec.name || modelSpec.modelId || 'google/gemma-4-12b-qat',
          tools: Object.keys(toolsRecord),
        }),
      }).catch(() => null),
    ]);

    const storedData = storedRes ? await this.safeParseResponse(storedRes) : null;
    const resolvedMastraId = storedData?.id || mastraAgentId;

    const dbRecord = await this.agentMetadata.upsertAgentMetadata(resolvedMastraId, userId, {
      name: rawName,
      description: body.description || '',
      category: body.category || body.type || 'Custom Agent',
      price: body.price || 'Free',
      version: body.version || '1.0.0',
      schema: {
        instructions,
        systemPrompt: instructions,
        modelId: modelSpec.name || modelSpec.modelId || 'google/gemma-4-12b-qat',
        provider: modelSpec.provider || 'lm-studio',
        tools: Object.keys(toolsRecord),
        defaultOptions: body.defaultOptions || null,
        source: body.metadata?.source || 'repository',
      },
      source: 'repository',
    });

    this.invalidateAgentCache();

    return {
      status: 201,
      data: this.agentMetadata.formatAgentView(dbRecord, storedData, userId),
    };
  }

  /**
   * Updates an existing agent in Mastra AND syncs its MongoDB metadata (strictly owner-only).
   */
  async updateStoredAgentForUser(req: Request, agentId: string): Promise<MastraResponse> {
    const existing = await this.assertAgentOwnership(req, agentId);
    const mastraId = existing?.mastraAgentId || agentId;

    const proxyRes = await this.proxyRequest(
      req,
      `/api/stored/agents/${encodeURIComponent(mastraId)}`,
      { invalidateAgents: true },
    );

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const schemaPatch: Record<string, any> = {};
    if (body.instructions !== undefined) {
      schemaPatch.instructions = body.instructions;
      schemaPatch.systemPrompt = body.instructions;
    }
    if (body.model && typeof body.model === 'object') {
      schemaPatch.modelId = body.model.name || body.model.modelId;
      schemaPatch.provider = body.model.provider;
    } else if (typeof body.model === 'string') {
      schemaPatch.modelId = body.model;
    }
    if (body.tools && typeof body.tools === 'object') {
      schemaPatch.tools = Array.isArray(body.tools) ? body.tools : Object.keys(body.tools);
    }
    if (body.defaultOptions !== undefined) {
      schemaPatch.defaultOptions = body.defaultOptions;
    }

    const updatedDb = await this.agentMetadata.upsertAgentMetadata(mastraId, (req.user as any).id, {
      name: body.name || existing?.name || mastraId,
      description: body.description !== undefined ? body.description : existing?.description,
      schema: schemaPatch,
    });

    return {
      status: proxyRes.status >= 200 && proxyRes.status < 300 ? proxyRes.status : 200,
      data: this.agentMetadata.formatAgentView(updatedDb, proxyRes.data, (req.user as any).id),
    };
  }

  /**
   * Deletes an agent from Mastra AND AWAS MongoDB (strictly owner-only).
   */
  async deleteStoredAgentForUser(req: Request, agentId: string): Promise<MastraResponse> {
    const existing = await this.assertAgentOwnership(req, agentId);
    const mastraId = existing?.mastraAgentId || agentId;

    const baseUrl = getMastraBaseUrl();
    await Promise.allSettled([
      engineFetch(`${baseUrl}/api/stored/agents/${encodeURIComponent(mastraId)}`, {
        method: 'DELETE',
      }),
      engineFetch(`${baseUrl}/internal/agents/${encodeURIComponent(mastraId)}`, {
        method: 'DELETE',
        headers: this.getInternalHeaders(),
      }),
    ]);

    await this.agentMetadata.deleteAgentMetadata(mastraId, (req.user as any).id);
    this.invalidateAgentCache();

    return {
      status: 200,
      data: { success: true, mastraAgentId: mastraId, message: `Agent "${mastraId}" deleted.` },
    };
  }

  /**
   * Clones/duplicates an owned, installed, or published agent into a new Mastra agent +
   * new MongoDB `Agent` record with the current user as `ownerId`.
   */
  async cloneAgentForUser(req: Request, sourceAgentId: string): Promise<MastraResponse> {
    const userId = (req.user as any)?.id;
    if (!userId) {
      throw new UnauthorizedException('Authentication required to clone an agent.');
    }

    const detailsRes = await this.getAgentDetails(req, sourceAgentId);
    const source = detailsRes.data;
    if (!source) {
      throw new NotFoundException(`Source agent "${sourceAgentId}" not found.`);
    }

    const identity = await this.agentMetadata.resolveUserIdentity(userId);
    const cloneName = String(req.body?.name || `${source.name || sourceAgentId} (Copy)`).trim();
    const slugBase =
      cloneName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
        .slice(0, 40) || 'agent';
    const newMastraId = `custom-${slugBase}-${Date.now()}`;

    const toolsRecord: Record<string, any> = {};
    if (source.storedTools && typeof source.storedTools === 'object') {
      Object.assign(toolsRecord, source.storedTools);
    } else if (source.tools && typeof source.tools === 'object') {
      const vals = Array.isArray(source.tools) ? source.tools : Object.values(source.tools);
      for (const t of vals) {
        const tid = typeof t === 'string' ? t : t?.id || t?.name;
        if (tid) toolsRecord[tid] = { description: typeof t === 'object' ? t?.description : undefined };
      }
    }

    const instructions =
      source.instructions ||
      source.initialInstructions ||
      `You are ${cloneName}, an autonomous AI specialist.`;

    const modelSpec =
      source.storedModel && !Array.isArray(source.storedModel)
        ? source.storedModel
        : inferStoredModelSpec(source.modelId || source.model || 'google/gemma-4-12b-qat', source.provider);

    const baseUrl = getMastraBaseUrl();
    const [storedRes] = await Promise.all([
      engineFetch(`${baseUrl}/api/stored/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: newMastraId,
          name: cloneName,
          description: source.description || '',
          instructions,
          authorId: identity.ownerId,
          model: modelSpec,
          ...(Object.keys(toolsRecord).length > 0 ? { tools: toolsRecord } : {}),
          ...(source.defaultOptions ? { defaultOptions: source.defaultOptions } : {}),
          metadata: {
            source: 'clone',
            clonedFrom: source.mastraAgentId || sourceAgentId,
            userId: identity.ownerId,
            ownerId: identity.ownerId,
            organizationId: identity.organizationId,
            username: identity.owner.name,
            ownerEmail: identity.owner.email,
          },
        }),
      }).catch(() => null),
      engineFetch(`${baseUrl}/internal/agents/register`, {
        method: 'POST',
        headers: this.getInternalHeaders(),
        body: JSON.stringify({
          id: newMastraId,
          name: cloneName,
          description: source.description || '',
          instructions,
          modelId: modelSpec.name || modelSpec.modelId || 'google/gemma-4-12b-qat',
          tools: Object.keys(toolsRecord),
        }),
      }).catch(() => null),
    ]);

    const storedData = storedRes ? await this.safeParseResponse(storedRes) : null;
    const finalMastraId = storedData?.id || newMastraId;

    const dbRecord = await this.agentMetadata.upsertAgentMetadata(finalMastraId, userId, {
      name: cloneName,
      description: source.description || '',
      category: source.category || source.type || 'Custom Agent',
      price: 'Free',
      version: '1.0.0',
      clonedFrom: source.mastraAgentId || sourceAgentId,
      source: 'clone',
      schema: {
        instructions,
        systemPrompt: instructions,
        modelId: modelSpec.name || modelSpec.modelId || 'google/gemma-4-12b-qat',
        provider: modelSpec.provider || 'lm-studio',
        tools: Object.keys(toolsRecord),
        defaultOptions: source.defaultOptions || null,
        source: 'clone',
        clonedFrom: source.mastraAgentId || sourceAgentId,
      },
    });

    this.invalidateAgentCache();

    return {
      status: 201,
      data: this.agentMetadata.formatAgentView(dbRecord, storedData, userId),
    };
  }

  async listWorkflows(forceRefresh = false): Promise<any[]> {
    const now = Date.now();
    if (!forceRefresh && this.workflowCache && now - this.workflowCache.timestamp < this.CACHE_TTL_MS) {
      return this.workflowCache.data;
    }

    const baseUrl = getMastraBaseUrl();
    try {
      const [runtimeRes, storedRes] = await Promise.all([
        engineFetch(`${baseUrl}/api/workflows`, {
          headers: { 'Content-Type': 'application/json' },
        }),
        engineFetch(`${baseUrl}/api/stored/workflows`, {
          headers: { 'Content-Type': 'application/json' },
        }).catch(() => null),
      ]);

      if (!runtimeRes.ok) {
        return this.workflowCache?.data || [];
      }

      const raw = await runtimeRes.json();
      const runtimeList = Array.isArray(raw)
        ? raw
        : Object.entries(raw ?? {}).map(([key, val]: [string, any]) => ({
          id: val?.id || key,
          ...(val ?? {}),
        }));

      const storedMap = new Map<string, any>();
      if (storedRes && storedRes.ok) {
        try {
          const storedJson = await storedRes.json();
          const storedArr = Array.isArray(storedJson?.workflows)
            ? storedJson.workflows
            : Array.isArray(storedJson)
              ? storedJson
              : [];
          for (const sw of storedArr) {
            if (sw?.id) storedMap.set(String(sw.id), sw);
          }
        } catch {
          // ignore stored metadata enrichment errors
        }
      }

      const allIds = new Set(runtimeList.map((w) => String(w?.id || '').trim().toLowerCase()));
      const filteredRuntime = runtimeList.filter((wf) => {
        const id = String(wf?.id || '').trim();
        if (!id) return false;
        if (wf?.isProcessorWorkflow === true || /-(input|output)-processor$/i.test(id)) return false;
        if (/[a-z][A-Z]/.test(id) && !id.includes('-')) {
          const kebab = id.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
          if (allIds.has(kebab)) return false;
        }
        return true;
      });

      const merged = filteredRuntime.map((wf) => {
        const stored = storedMap.get(String(wf.id));
        if (!stored) return wf;
        return {
          ...wf,
          description: wf.description || stored.description || '',
          origin: wf.origin || 'dynamic',
          graph: stored.graph,
          storedStatus: stored.status,
          authorId: stored.authorId,
          createdAt: stored.createdAt || wf.createdAt,
          updatedAt: stored.updatedAt || wf.updatedAt,
          metadata: {
            ...(wf.metadata ?? {}),
            ...(stored.metadata ?? {}),
          },
        };
      });

      this.workflowCache = { data: merged, timestamp: now };
      return merged;
    } catch {
      return this.workflowCache?.data || [];
    }
  }

  /**
   * Crew Studio / Workflow Repository listing:
   * Strictly filtered via AWAS MongoDB `Workflow` metadata to return ONLY workflows where:
   *   - current user is `ownerId` (or legacy `userId`), OR
   *   - current user is listed in `installedBy`.
   * Enriched with live Mastra runtime details when available.
   */
  async listScopedWorkflows(userId?: string, _forceRefresh = false) {
    if (!userId) {
      return [];
    }

    const dbWorkflows = await this.workflowMetadata.listUserAccessibleWorkflowSummaries(userId);
    return dbWorkflows.map((dbWf: any) =>
      this.workflowMetadata.formatWorkflowSummary(dbWf, null, userId),
    );
  }

  async getWorkflowDetails(req: Request, workflowId: string): Promise<MastraResponse> {
    const userId = (req.user as any)?.id ? String((req.user as any).id) : undefined;
    const { record } = await this.workflowMetadata.assertAccess(workflowId, userId);

    const mastraId = record?.mastraWorkflowId || workflowId;
    const baseUrl = getMastraBaseUrl();
    const encodedId = encodeURIComponent(mastraId);

    const [runtimeRes, storedRes] = await Promise.all([
      engineFetch(`${baseUrl}/api/workflows/${encodedId}`, {
        headers: { 'Content-Type': 'application/json' },
      })
        .then(async (r) => ({ ok: r.ok, status: r.status, data: await this.safeParseResponse(r) }))
        .catch(() => ({ ok: false, status: 502, data: null })),
      engineFetch(`${baseUrl}/api/stored/workflows/${encodedId}`, {
        headers: { 'Content-Type': 'application/json' },
      })
        .then(async (r) => ({ ok: r.ok, status: r.status, data: await this.safeParseResponse(r) }))
        .catch(() => ({ ok: false, status: 502, data: null })),
    ]);

    const runtimeData = runtimeRes.ok && runtimeRes.data ? runtimeRes.data : null;
    const storedData = storedRes.ok && storedRes.data ? storedRes.data : null;

    let mergedRuntime: any = runtimeData ? { ...runtimeData } : storedData ? { ...storedData } : null;
    if (mergedRuntime && storedData && typeof storedData === 'object') {
      mergedRuntime = {
        ...mergedRuntime,
        id: mergedRuntime.id || storedData.id || mastraId,
        graph: storedData.graph ?? mergedRuntime.graph,
        storedStatus: storedData.status,
        authorId: storedData.authorId,
        isStored: true,
      };
    }

    if (record) {
      return {
        status: 200,
        data: this.workflowMetadata.formatWorkflowView(record, mergedRuntime, userId),
      };
    }

    if (mergedRuntime) {
      return {
        status: 200,
        data: {
          ...mergedRuntime,
          id: mergedRuntime.id || mastraId,
          workflowId: mergedRuntime.id || mastraId,
          mastraWorkflowId: mergedRuntime.id || mastraId,
          isOwner: false,
          isInstalled: false,
          isPublished: false,
          installedBy: [],
          installedCount: 0,
        },
      };
    }

    throw new NotFoundException(`Workflow "${workflowId}" not found.`);
  }

  async assertWorkflowOwnership(req: Request, workflowId: string) {
    const userId = (req.user as any)?.id;
    return this.workflowMetadata.assertOwnership(workflowId, userId, true);
  }

  async assertWorkflowAccess(req: Request, workflowId: string) {
    const userId = (req.user as any)?.id;
    return this.workflowMetadata.assertAccess(workflowId, userId);
  }

  async upsertStoredWorkflowForUser(req: Request): Promise<MastraResponse> {
    const userId = (req.user as any)?.id;
    if (!userId) {
      throw new UnauthorizedException('Authentication required to create or update a workflow.');
    }

    const body = req.body && typeof req.body === 'object' ? { ...req.body } : {};
    const rawId = String(body.id || '').trim();
    if (!rawId) {
      throw new BadRequestException('Workflow id is required.');
    }

    // If workflow already exists in MongoDB, enforce strict ownership before overwriting
    const existing = await this.workflowMetadata.findByWorkflowIdOrMastraId(rawId);
    if (existing) {
      await this.workflowMetadata.assertOwnership(rawId, userId, true);
    }

    const identity = await this.workflowMetadata.resolveUserIdentity(userId);
    const enrichedBody = {
      ...body,
      metadata: {
        ...(body.metadata ?? {}),
        ownerId: identity.ownerId,
        organizationId: identity.organizationId,
        ownerEmail: identity.owner.email,
        username: identity.owner.name,
      },
    };

    const baseUrl = getMastraBaseUrl();
    const mastraRes = await engineFetch(`${baseUrl}/api/stored/workflows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(enrichedBody),
    });
    const mastraData = await this.safeParseResponse(mastraRes);
    if (!mastraRes.ok) {
      return { status: mastraRes.status, data: mastraData };
    }

    const finalId = mastraData?.id || rawId;
    const dbRecord = await this.workflowMetadata.upsertWorkflowMetadata(finalId, userId, {
      mastraWorkflowId: finalId,
      name: body.name || body.metadata?.name || finalId,
      description: body.description ?? '',
      category: body.category || body.metadata?.category || 'Workflow',
      origin: 'dynamic',
      source: 'mastra',
      schema: {
        inputSchema: body.inputSchema ?? null,
        outputSchema: body.outputSchema ?? null,
        stateSchema: body.stateSchema ?? null,
        requestContextSchema: body.requestContextSchema ?? null,
        graph: body.graph ?? [],
        metadata: enrichedBody.metadata,
        source: 'mastra',
      },
    });

    this.invalidateWorkflowCache();

    return {
      status: 201,
      data: this.workflowMetadata.formatWorkflowView(dbRecord, mastraData, userId),
    };
  }

  async deleteStoredWorkflowForUser(req: Request, workflowId: string): Promise<MastraResponse> {
    const existing = await this.assertWorkflowOwnership(req, workflowId);
    const mastraId = existing?.mastraWorkflowId || workflowId;

    const baseUrl = getMastraBaseUrl();
    await engineFetch(`${baseUrl}/api/stored/workflows/${encodeURIComponent(mastraId)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
    }).catch(() => null);

    await this.workflowMetadata.deleteWorkflowMetadata(existing?.workflowId || workflowId, (req.user as any).id);
    this.invalidateWorkflowCache();

    return {
      status: 200,
      data: { success: true, id: existing?.workflowId || workflowId, mastraWorkflowId: mastraId },
    };
  }

  async cloneWorkflowForUser(req: Request, sourceWorkflowId: string): Promise<MastraResponse> {
    const userId = (req.user as any)?.id;
    if (!userId) {
      throw new UnauthorizedException('Authentication required to clone a workflow.');
    }

    const detail = await this.getWorkflowDetails(req, sourceWorkflowId);
    const source = detail.data;
    if (!source) {
      throw new NotFoundException(`Workflow "${sourceWorkflowId}" not found.`);
    }

    const identity = await this.workflowMetadata.resolveUserIdentity(userId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const cloneName = String(body.name || `${source.name || sourceWorkflowId} (Copy)`).trim();
    const slug = cloneName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 36);
    const newWorkflowId = `wf-${slug || 'clone'}-${Date.now().toString(36)}`;

    let storedMastraId: string | null = null;
    const sourceGraph = source.graph || source.schema?.graph;
    if (Array.isArray(sourceGraph) && sourceGraph.length > 0) {
      const baseUrl = getMastraBaseUrl();
      const storedRes = await engineFetch(`${baseUrl}/api/stored/workflows`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: newWorkflowId,
          description: source.description || '',
          inputSchema: source.inputSchema || { type: 'object', properties: {} },
          outputSchema: source.outputSchema || { type: 'object', properties: {} },
          ...(source.stateSchema ? { stateSchema: source.stateSchema } : {}),
          graph: sourceGraph,
          metadata: {
            ...(source.metadata ?? {}),
            name: cloneName,
            source: 'clone',
            clonedFrom: source.workflowId || sourceWorkflowId,
            ownerId: identity.ownerId,
            organizationId: identity.organizationId,
            ownerEmail: identity.owner.email,
            username: identity.owner.name,
          },
        }),
      }).catch(() => null);

      if (storedRes && storedRes.ok) {
        const storedJson = await this.safeParseResponse(storedRes);
        storedMastraId = storedJson?.id || newWorkflowId;
      }
    }

    const dbRecord = await this.workflowMetadata.upsertWorkflowMetadata(newWorkflowId, userId, {
      mastraWorkflowId: storedMastraId || source.mastraWorkflowId || null,
      name: cloneName,
      description: source.description || '',
      category: source.category || 'Workflow',
      price: 'Free',
      version: '1.0.0',
      origin: storedMastraId ? 'dynamic' : source.origin || 'studio',
      nodes: Array.isArray(source.nodes) ? source.nodes : [],
      edges: Array.isArray(source.edges) ? source.edges : [],
      clonedFrom: source.workflowId || sourceWorkflowId,
      source: 'clone',
      schema: {
        steps: source.steps ?? {},
        allSteps: source.allSteps ?? {},
        stepGraph: source.stepGraph ?? [],
        inputSchema: source.inputSchema ?? null,
        outputSchema: source.outputSchema ?? null,
        stateSchema: source.stateSchema ?? null,
        metadata: source.metadata ?? {},
        ...(Array.isArray(sourceGraph) ? { graph: sourceGraph } : {}),
        source: 'clone',
        clonedFrom: source.workflowId || sourceWorkflowId,
      },
    });

    this.invalidateWorkflowCache();

    return {
      status: 201,
      data: this.workflowMetadata.formatWorkflowView(dbRecord, null, userId),
    };
  }

  async streamWorkflowRequest(
    req: Request,
    workflowId: string,
    subPath: string,
    userId: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    await this.workflowMetadata.assertAccess(workflowId, (req.user as any)?.id);

    const record = await this.workflowMetadata.findByWorkflowIdOrMastraId(workflowId);
    const mastraId = record?.mastraWorkflowId || workflowId;

    const rawUrl = req.originalUrl || req.url || '';
    const qIdx = rawUrl.indexOf('?');
    const querySuffix = qIdx >= 0 ? rawUrl.slice(qIdx) : '';
    const url = `${getMastraBaseUrl()}/api/workflows/${encodeURIComponent(mastraId)}/${subPath}${querySuffix}`;

    const { headers, userLlm, requestedMode } = await this.buildEngineHeaders(req, userId);
    headers.Accept = 'text/event-stream';

    const forwardBody = this.buildExecutionBody(req.body ?? {}, req, userId, userLlm, requestedMode);

    try {
      return await this.openUnlimitedStreamFetch(
        url,
        headers,
        JSON.stringify(forwardBody),
        signal,
      );
    } catch (err: any) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      throw new BadRequestException(`Failed to reach Platform Engine workflow stream: ${err.message}`);
    }
  }

  /**
   * Opens a long-lived HTTP/HTTPS streaming POST request using Node's native http/https
   * module with timeout=0 so undici's 5-minute headersTimeout/bodyTimeout never aborts
   * multi-stage workflow or agent streams.
   */
  private openUnlimitedStreamFetch(
    urlStr: string,
    headers: Record<string, string>,
    bodyStr: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    return new Promise((resolve, reject) => {
      const parsed = new URL(urlStr);
      const isHttps = parsed.protocol === 'https:';
      const transport = isHttps ? https : http;
      const bodyBuf = Buffer.from(bodyStr, 'utf8');
      const reqHeaders: Record<string, string> = {
        ...headers,
        'Content-Length': String(bodyBuf.byteLength),
      };

      const upstreamReq = transport.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          method: 'POST',
          headers: reqHeaders,
          timeout: 0,
        },
        (upstreamRes) => {
          upstreamRes.setTimeout(0);
          const respHeaders = new Headers();
          for (const [k, v] of Object.entries(upstreamRes.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) respHeaders.append(k, item);
            } else if (typeof v === 'string') {
              respHeaders.set(k, v);
            }
          }
          const webBody = Readable.toWeb(upstreamRes) as unknown as ReadableStream<Uint8Array>;
          resolve(
            new Response(webBody, {
              status: upstreamRes.statusCode || 200,
              statusText: upstreamRes.statusMessage || '',
              headers: respHeaders,
            }),
          );
        },
      );

      upstreamReq.setTimeout(0);

      const onAbort = () => {
        upstreamReq.destroy(new Error('AbortError'));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          const abortErr = new Error('Aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      upstreamReq.on('error', (err) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(err);
      });
      upstreamReq.on('close', () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      });

      upstreamReq.write(bodyBuf);
      upstreamReq.end();
    });
  }


  private async streamWorkflowRequestInner(
    url: string,
    headers: Record<string, string>,
    forwardBody: any,
    signal?: AbortSignal,
  ): Promise<Response> {
    return this.openUnlimitedStreamFetch(url, headers, JSON.stringify(forwardBody), signal);
  }

  async assertAutomationTargetAccess(
    targetType: string,
    targetId: string,
    userId: string,
  ): Promise<void> {
    if (!targetId || !userId) return;
    if (targetType === 'agent') {
      if (isSystemAgentId(targetId)) return;
      await this.agentMetadata.assertAccess(targetId, userId);
    } else if (targetType === 'workflow') {
      await this.workflowMetadata.assertAccess(targetId, userId);
    }
  }

  private async resolveSafeExecutionLlm(
    userId: string,
    executionMode?: string,
    requestedProviderId?: string,
    requestedModelId?: string,
    requestedBaseUrl?: string,
  ) {
    const userLlm = await this.getUserLlmContext(
      userId,
      executionMode,
      requestedProviderId,
      requestedModelId,
    );
    const resolvedProviderId =
      normalizeProviderAlias(requestedProviderId) ||
      inferProviderFromModelId(requestedModelId) ||
      userLlm.providerId;
    const resolvedModelId = requestedModelId || userLlm.modelId;
    const isLocalProvider = resolvedProviderId === 'lm-studio' || resolvedProviderId === 'ollama';

    // Never accept caller-supplied base URLs for cloud providers (prevents SSRF + API key exfiltration)
    let resolvedBaseUrl = userLlm.baseUrl || '';
    const candidateBase = typeof requestedBaseUrl === 'string' ? requestedBaseUrl.trim() : '';
    if (candidateBase && isLocalProvider) {
      await assertSafeExternalUrlWithDns(candidateBase, {
        allowLocalhost: true,
        label: 'Local LLM base URL',
      });
      resolvedBaseUrl = candidateBase;
    }

    const resolvedMode = executionMode || (isLocalProvider ? 'local' : userLlm.executionMode) || 'local';
    // Only forward stored API key when it belongs to the exact resolved cloud provider
    const providerMatchesKey =
      normalizeProviderAlias(userLlm.providerId) === normalizeProviderAlias(resolvedProviderId);
    const safeApiKey =
      !isLocalProvider && providerMatchesKey && userLlm.apiKey ? userLlm.apiKey : undefined;

    return {
      resolvedProviderId,
      resolvedModelId,
      resolvedBaseUrl,
      resolvedMode,
      safeApiKey,
      userLlm: { ...userLlm, baseUrl: resolvedBaseUrl },
    };
  }

  async runWorkflow(
    workflowId: string,
    input: any,
    userId: string,
    executionMode?: string,
    signal?: AbortSignal,
  ) {
    const baseUrl = getMastraBaseUrl();
    const {
      resolvedProviderId,
      resolvedModelId,
      resolvedBaseUrl,
      resolvedMode,
      safeApiKey,
    } = await this.resolveSafeExecutionLlm(
      userId,
      executionMode,
      input?.providerId,
      input?.modelId,
      input?.llmBaseUrl,
    );

    const effectiveSignal = signal ?? AbortSignal.timeout(180_000);

    let runId: string;
    try {
      const createRes = await fetch(
        `${baseUrl}/api/workflows/${encodeURIComponent(workflowId)}/create-run`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resourceId: userId }),
          signal: effectiveSignal,
        },
      );

      if (!createRes.ok) {
        const errJson = await createRes.json().catch(() => ({}));
        throw new Error(errJson?.error || `HTTP ${createRes.status} creating run`);
      }

      const createData = await createRes.json();
      runId = createData.runId;
      if (!runId) {
        throw new Error('Engine did not return a runId for workflow execution');
      }
    } catch (err: any) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      throw new BadRequestException(`Failed to initialize workflow run: ${err.message}`);
    }

    try {
      const startRes = await fetch(
        `${baseUrl}/api/workflows/${encodeURIComponent(workflowId)}/start-async?runId=${encodeURIComponent(runId)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-user-id': userId,
            'x-provider-id': resolvedProviderId,
            'x-model-id': resolvedModelId,
            'x-llm-base-url': resolvedBaseUrl,
            'x-execution-mode': resolvedMode,
            ...(safeApiKey ? { 'x-llm-api-key': safeApiKey } : {}),
          },
          body: JSON.stringify({
            inputData: input?.inputData ?? input?.input ?? input ?? {},
            resourceId: userId,
            tracingOptions: {
              metadata: {
                userId,
                'user-id': userId,
              },
            },
            requestContext: {
              'user-id': userId,
              userId,
              'workspace-id': 'awas-workspace',
              'granted-scopes': WORKFLOW_EXECUTION_SCOPES,
              'provider-id': resolvedProviderId,
              'model-id': resolvedModelId,
              'llm-base-url': resolvedBaseUrl,
              'execution-mode': resolvedMode,
            },
          }),
          signal: effectiveSignal,
        },
      );

      const startData = await startRes.json().catch(() => ({}));
      if (!startRes.ok) {
        throw new Error(startData?.error || startData?.message || `HTTP ${startRes.status} executing workflow`);
      }

      // start-async returns { status, result, steps, ... } once all steps complete
      const finalOutput =
        startData?.status === 'success' && startData?.result !== undefined
          ? startData.result
          : startData?.result ?? startData;

      return {
        success: startData?.status !== 'failed',
        status: startData?.status || 'success',
        error: startData?.error ?? null,
        workflowId,
        runId,
        result: finalOutput,
        steps: startData?.steps ?? null,
        raw: startData,
      };
    } catch (err: any) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      throw new BadRequestException(`Failed to execute workflow: ${err.message}`);
    }
  }

  async runAgent(
    agentId: string,
    input: any,
    userId: string,
    executionMode?: string,
    options?: { skipUsageRecord?: boolean },
  ) {
    const baseUrl = getMastraBaseUrl();
    const {
      resolvedProviderId,
      resolvedModelId,
      resolvedBaseUrl,
      resolvedMode,
      safeApiKey,
    } = await this.resolveSafeExecutionLlm(
      userId,
      executionMode,
      input?.providerId,
      input?.modelId,
      input?.llmBaseUrl,
    );

    const promptText =
      typeof input === 'string'
        ? input
        : input?.query || input?.prompt || input?.message || JSON.stringify(input ?? {});

    const extraContext: Record<string, any> = {};
    if (input && typeof input === 'object') {
      for (const [k, v] of Object.entries(input)) {
        if (
          k === 'query' ||
          k === 'prompt' ||
          k === 'message' ||
          k === 'providerId' ||
          k === 'modelId' ||
          k === 'llmBaseUrl'
        ) {
          continue;
        }
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          extraContext[k] = v;
        }
      }
    }

    const startedAt = Date.now();
    const res = await fetch(`${baseUrl}/api/agents/${encodeURIComponent(agentId)}/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': userId,
        'x-provider-id': resolvedProviderId,
        'x-model-id': resolvedModelId,
        'x-llm-base-url': resolvedBaseUrl,
        'x-execution-mode': resolvedMode,
        ...(safeApiKey ? { 'x-llm-api-key': safeApiKey } : {}),
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: promptText }],
        resourceId: userId,
        tracingOptions: {
          metadata: {
            userId,
            'user-id': userId,
          },
        },
        requestContext: {
          ...extraContext,
          'user-id': userId,
          userId,
          'provider-id': resolvedProviderId,
          'model-id': resolvedModelId,
          'llm-base-url': resolvedBaseUrl,
          'execution-mode': resolvedMode,
        },
      }),
      signal: AbortSignal.timeout(120_000),
    });

    const data = await res.json().catch(() => ({}));
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      if (!options?.skipUsageRecord) {
        await this.usageService.recordEvent({
          userId,
          entityType: 'agent',
          entityId: agentId,
          provider: resolvedProviderId,
          modelId: resolvedModelId,
          latencyMs,
          status: 'Failed',
        });
      }
      throw new Error(data?.error || data?.message || `HTTP ${res.status} executing agent ${agentId}`);
    }

    const usage = data?.usage || data?.totalUsage || {};
    if (!options?.skipUsageRecord) {
      await this.usageService.recordEvent({
        userId,
        entityType: 'agent',
        entityId: agentId,
        provider: resolvedProviderId,
        modelId: resolvedModelId,
        promptTokens: usage.inputTokens ?? usage.promptTokens ?? 0,
        completionTokens: usage.outputTokens ?? usage.completionTokens ?? 0,
        totalTokens: usage.totalTokens ?? 0,
        latencyMs,
        status: 'Success',
      });
    }

    return {
      success: true,
      agentId,
      executionMode: resolvedMode,
      providerId: resolvedProviderId,
      modelId: resolvedModelId,
      output: data?.text ?? data?.output ?? data,
      usage,
    };
  }

  async recordUsage(input: {
    userId?: string | null;
    entityType: 'agent' | 'workflow' | 'automation' | 'tool';
    entityId: string;
    entityName?: string;
    provider?: string;
    modelId?: string;
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    latencyMs?: number;
    status?: 'Success' | 'Failed';
  }) {
    await this.usageService.recordEvent(input);
  }

  async deductTokens(userId: string): Promise<void> {
    await this.tokensService.deductTokens(userId, 1);
  }

  async hasSufficientBalance(userId: string, requiredTokens: number): Promise<boolean> {
    return this.tokensService.hasSufficientBalance(userId, requiredTokens);
  }

  private async getUserLlmContext(
    userId?: string,
    executionMode?: string,
    requestedProviderId?: string,
    requestedModelId?: string,
  ): Promise<{
    providerId: string;
    modelId: string;
    baseUrl: string;
    apiKey?: string;
    executionMode: string;
  }> {
    if (userId && isValidObjectId(userId)) {
      try {
        const bundle = await getUserLlmBundle(this.prisma, userId);
        const targetProvider =
          normalizeProviderAlias(requestedProviderId) ||
          inferProviderFromModelId(requestedModelId);

        // 1. If a specific provider was requested (or inferred from modelId), resolve that exact provider's credentials first
        if (targetProvider) {
          const specificConn = bundle.connections.find((c) => c.providerId === targetProvider);
          const specificConfig = bundle.configs.find((c) => c.providerId === targetProvider);
          const matched = specificConn || specificConfig;
          const isLocalProvider = targetProvider === 'lm-studio' || targetProvider === 'ollama';
          if (matched) {
            const rawKey = specificConn?.apiKey || specificConfig?.apiKey;
            const apiKey = this.decryptProviderApiKey(rawKey, targetProvider, userId);
            return {
              providerId: targetProvider,
              modelId:
                requestedModelId ||
                matched.modelId ||
                defaultModelForProvider(targetProvider),
              baseUrl:
                matched.baseUrl ||
                (targetProvider === 'ollama'
                  ? 'http://127.0.0.1:11434/v1'
                  : targetProvider === 'lm-studio'
                    ? 'http://127.0.0.1:1234/v1'
                    : ''),
              apiKey,
              executionMode: isLocalProvider ? 'local' : 'cloud',
            };
          }
        }

        const mode = executionMode || bundle.defaultExecutionMode || 'cloud';

        if (mode === 'local') {
          const localConn =
            bundle.connections.find((c) => c.providerId === 'lm-studio') ||
            bundle.connections.find((c) => c.providerId === 'ollama');

          if (localConn) {
            return {
              providerId: localConn.providerId,
              modelId:
                localConn.modelId || defaultModelForProvider(localConn.providerId),
              baseUrl:
                localConn.baseUrl ||
                (localConn.providerId === 'ollama'
                  ? 'http://127.0.0.1:11434/v1'
                  : 'http://127.0.0.1:1234/v1'),
              executionMode: 'local',
            };
          }
          return {
            providerId: 'lm-studio',
            modelId: 'google/gemma-4-12b-qat',
            baseUrl: 'http://127.0.0.1:1234/v1',
            executionMode: 'local',
          };
        }

        const cloudProviders = new Set(['gemini', 'groq', 'openai', 'mistral']);
        const cloudConn =
          bundle.connections.find((c) => c.isDefault && cloudProviders.has(c.providerId)) ||
          bundle.connections.find((c) => cloudProviders.has(c.providerId)) ||
          bundle.configs.find((c) => c.isDefault && cloudProviders.has(c.providerId)) ||
          bundle.configs.find((c) => cloudProviders.has(c.providerId));

        if (cloudConn) {
          const isLocal =
            cloudConn.providerId === 'lm-studio' || cloudConn.providerId === 'ollama';
          const apiKey = this.decryptProviderApiKey(cloudConn.apiKey, cloudConn.providerId, userId, true);
          return {
            providerId: cloudConn.providerId,
            modelId:
              cloudConn.modelId || defaultModelForProvider(cloudConn.providerId),
            baseUrl:
              cloudConn.baseUrl ||
              (cloudConn.providerId === 'ollama'
                ? 'http://127.0.0.1:11434/v1'
                : cloudConn.providerId === 'lm-studio'
                  ? 'http://127.0.0.1:1234/v1'
                  : ''),
            apiKey,
            executionMode: isLocal ? 'local' : 'cloud',
          };
        }
      } catch {
        // ignore and fallback
      }
    }

    return {
      providerId: 'lm-studio',
      modelId: 'google/gemma-4-12b-qat',
      baseUrl: 'http://127.0.0.1:1234/v1',
      executionMode: 'local',
    };
  }

  private buildLightweightHeaders(req: Request, userId: string): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-user-id': userId,
    };
    const acceptLang = req.headers['accept-language'];
    if (acceptLang) {
      headers['accept-language'] = Array.isArray(acceptLang) ? acceptLang.join(', ') : acceptLang;
    }
    return headers;
  }

  private async buildEngineHeaders(req: Request, userId: string) {
    const requestedMode =
      (req.headers['x-execution-mode'] as string) || (req.query?.executionMode as string);
    const requestedProvider = (req.headers['x-provider-id'] as string) || undefined;
    const requestedModel = (req.headers['x-model-id'] as string) || undefined;
    const clientBaseUrl =
      typeof req.headers['x-llm-base-url'] === 'string'
        ? req.headers['x-llm-base-url'].trim()
        : undefined;

    const {
      resolvedProviderId,
      resolvedModelId,
      resolvedBaseUrl,
      resolvedMode,
      safeApiKey,
      userLlm,
    } = await this.resolveSafeExecutionLlm(
      userId,
      requestedMode,
      requestedProvider,
      requestedModel,
      clientBaseUrl,
    );

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-user-id': userId,
      'x-provider-id': resolvedProviderId,
      'x-model-id': resolvedModelId,
      'x-llm-base-url': resolvedBaseUrl,
      'x-execution-mode': resolvedMode,
    };

    if (safeApiKey) {
      headers['x-llm-api-key'] = safeApiKey;
    }

    // Only forward safe localization header; never trust client-spoofed tier/tenant/command flags
    const acceptLang = req.headers['accept-language'];
    if (acceptLang) {
      headers['accept-language'] = Array.isArray(acceptLang) ? acceptLang.join(', ') : acceptLang;
    }

    return { headers, userLlm, requestedMode };
  }

  private buildExecutionBody(
    rawBody: any,
    req: Request,
    userId: string,
    userLlm: any,
    requestedMode?: string,
  ) {
    const forwardBody = rawBody ? normalizeAgentExecutionBody(rawBody) : {};
    if (forwardBody && typeof forwardBody === 'object' && !Array.isArray(forwardBody)) {
      // Force memory.resource and resourceId to the authenticated userId so no caller can read/write another user's memory
      if (forwardBody.memory && typeof forwardBody.memory === 'object') {
        forwardBody.memory = {
          ...forwardBody.memory,
          resource: userId,
        };
      }
      if (forwardBody.threadId || forwardBody.resourceId) {
        forwardBody.resourceId = userId;
      }
      if (forwardBody.maxSteps === undefined) {
        forwardBody.maxSteps = 10;
      }
      forwardBody.tracingOptions = {
        ...(forwardBody.tracingOptions ?? {}),
        metadata: {
          ...(forwardBody.tracingOptions?.metadata ?? {}),
          userId,
          'user-id': userId,
        },
      };
      forwardBody.requestContext = {
        ...(forwardBody.requestContext ?? {}),
        'user-id': userId,
        userId,
        'user-tier': 'pro',
        'tenant-id': 'awas-workspace',
        'workspace-id': 'awas-workspace',
        'granted-scopes': WORKFLOW_EXECUTION_SCOPES,
        'provider-id': (req.headers['x-provider-id'] as string) || userLlm.providerId,
        'model-id': (req.headers['x-model-id'] as string) || userLlm.modelId,
        'llm-base-url': userLlm.baseUrl || '',
        'execution-mode': requestedMode || userLlm.executionMode || 'local',
      };
    }
    return forwardBody;
  }

  private async getUserMcpServers(
    userId: string,
  ): Promise<Array<{ id: string; name: string; url: string; headers?: Record<string, string> }>> {
    if (!userId) return [];
    try {
      const connections = await this.prisma.toolConnection.findMany({
        where: { userId },
        orderBy: { updatedAt: 'desc' },
      });

      const servers: Array<{
        id: string;
        name: string;
        url: string;
        headers?: Record<string, string>;
      }> = [];

      for (const conn of connections) {
        const cfg = ((conn.config as Record<string, any>) || {});
        const isMcp =
          String(conn.type || '').toUpperCase() === 'MCP' ||
          String(conn.toolId || '').toLowerCase().includes('mcp') ||
          Boolean(cfg.mcpUrl);
        if (!isMcp) continue;
        if (cfg.enabled === false) continue;

        const url = String(cfg.mcpUrl || cfg.customEndpoint || cfg.hostUrl || '').trim();
        if (!url) continue;

        const headers: Record<string, string> = {};
        if (cfg.headers && typeof cfg.headers === 'object') {
          for (const [k, v] of Object.entries(cfg.headers)) {
            if (typeof v === 'string' && v.trim()) {
              headers[k] = v.trim();
            }
          }
        }
        const tokenRes = tryDecryptSecret(conn.token);
        const apiKeyRes = tryDecryptSecret(conn.apiKey);
        const secret =
          (!tokenRes.unreadable && tokenRes.value) ||
          (!apiKeyRes.unreadable && apiKeyRes.value) ||
          '';
        if (secret && !headers.Authorization && !headers.authorization) {
          headers.Authorization = `Bearer ${secret}`;
        }

        servers.push({
          id: conn.toolId,
          name: conn.name || conn.toolId,
          url,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        });
      }

      return servers;
    } catch (err: any) {
      this.logger.warn(`Failed loading user MCP servers: ${err?.message || err}`);
      return [];
    }
  }

  async listMcpServersForUser(userId: string): Promise<{
    builtIn: any[];
    custom: any[];
  }> {
    let builtIn: any[] = [];
    try {
      const res = await engineFetch(`${getMastraBaseUrl()}/api/mcp/built-in`, {
        method: 'GET',
        headers: this.getInternalHeaders(),
      }, 10_000);
      if (res.ok) {
        const data = await res.json();
        builtIn = Array.isArray(data?.servers) ? data.servers : [];
      }
    } catch {
      builtIn = [];
    }

    const connections = userId
      ? await this.prisma.toolConnection.findMany({
          where: { userId },
          orderBy: { updatedAt: 'desc' },
        })
      : [];

    const custom = connections
      .filter((c) => {
        const cfg = ((c.config as Record<string, any>) || {});
        return (
          String(c.type || '').toUpperCase() === 'MCP' ||
          String(c.toolId || '').toLowerCase().includes('mcp') ||
          Boolean(cfg.mcpUrl)
        );
      })
      .map((c) => {
        const cfg = ((c.config as Record<string, any>) || {});
        return {
          id: c.toolId,
          name: c.name || c.toolId,
          url: String(cfg.mcpUrl || cfg.customEndpoint || cfg.hostUrl || ''),
          transport: 'http',
          enabled: cfg.enabled !== false,
          status: c.status || 'Configured',
          hasAuth: Boolean(c.token || c.apiKey),
          toolCount: typeof cfg.toolCount === 'number' ? cfg.toolCount : undefined,
          tools: Array.isArray(cfg.discoveredTools) ? cfg.discoveredTools : [],
          lastTested: c.lastTested,
          latencyMs: c.latencyMs,
          updatedAt: c.updatedAt,
        };
      });

    return { builtIn, custom };
  }

  async discoverMcpServer(
    userId: string,
    body: { name?: string; url?: string; token?: string; headers?: Record<string, string>; toolId?: string },
  ): Promise<any> {
    const rawUrl = String(body?.url || '').trim();
    if (!rawUrl) {
      throw new BadRequestException('MCP server URL is required.');
    }

    const allowLocalMcp =
      process.env.NODE_ENV !== 'production' || process.env.ALLOW_LOCAL_MCP === 'true';
    await assertSafeExternalUrlWithDns(rawUrl, {
      allowLocalhost: allowLocalMcp,
      label: 'MCP server URL',
    });

    const headers: Record<string, string> = {};
    if (body?.headers && typeof body.headers === 'object') {
      for (const [k, v] of Object.entries(body.headers)) {
        if (typeof v === 'string' && v.trim()) {
          headers[k] = v.trim();
        }
      }
    }

    let secret = typeof body?.token === 'string' ? body.token.trim() : '';
    if ((!secret || secret.includes('••••')) && body?.toolId && userId) {
      const saved = await this.prisma.toolConnection.findFirst({
        where: { userId, toolId: body.toolId },
      });
      const decTok = tryDecryptSecret(saved?.token);
      const decKey = tryDecryptSecret(saved?.apiKey);
      secret =
        (!decTok.unreadable && decTok.value) ||
        (!decKey.unreadable && decKey.value) ||
        '';
    }
    if (secret && !secret.includes('••••') && !headers.Authorization && !headers.authorization) {
      headers.Authorization = `Bearer ${secret}`;
    }

    const res = await engineFetch(
      `${getMastraBaseUrl()}/api/mcp/discover`,
      {
        method: 'POST',
        headers: this.getInternalHeaders(),
        body: JSON.stringify({
          name: body?.name || body?.toolId || 'custom_mcp',
          url: rawUrl,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        }),
      },
      18_000,
    );

    const data = await this.safeParseResponse(res);
    return data;
  }

  async streamRequest(
    req: Request,
    agentId: string,
    userId: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (!isSystemAgentId(agentId)) {
      await this.agentMetadata.assertAccess(agentId, (req.user as any)?.id);
    }

    const requestedThreadId =
      (typeof req.body?.threadId === 'string' && req.body.threadId.trim()) ||
      (typeof req.body?.memory?.thread === 'string' && req.body.memory.thread.trim()) ||
      (typeof req.body?.memory?.thread?.id === 'string' && req.body.memory.thread.id.trim()) ||
      '';
    if (requestedThreadId) {
      await this.assertMemoryThreadOwnership(requestedThreadId, userId, true);
    }

    const url = `${getMastraBaseUrl()}/api/agents/${encodeURIComponent(agentId)}/stream`;
    const { headers, userLlm, requestedMode } = await this.buildEngineHeaders(req, userId);
    headers.Accept = 'text/event-stream';

    const forwardBody = this.buildExecutionBody(req.body, req, userId, userLlm, requestedMode);
    if (agentId === 'mcp-agent') {
      const userMcpServers = await this.getUserMcpServers(userId);
      if (userMcpServers.length > 0 && forwardBody?.requestContext) {
        forwardBody.requestContext.mcpServers = userMcpServers;
      }
    }

    try {
      return await this.openUnlimitedStreamFetch(
        url,
        headers,
        JSON.stringify(forwardBody),
        signal,
      );
    } catch (err: any) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      throw new BadRequestException(`Failed to reach Platform Engine: ${err.message}`);
    }
  }

  /**
   * Evaluates either a live agent prompt/test case or an existing trace via Mastra Scorers.
   */
  async evaluateTraceOrAgent(req: Request, body: any, userId: string): Promise<MastraResponse> {
    if (!userId) {
      throw new UnauthorizedException('Authentication required to run evaluations.');
    }
    const baseUrl = getMastraBaseUrl();
    const scorerId = body?.scorerId || body?.scorerName || 'completeness-scorer';
    const scorerName = body?.scorerName || scorerId;

    // Case 1: Live benchmark prompt evaluation against an agent
    if (body?.prompt && body?.agentId) {
      await this.assertAgentAccess(req, String(body.agentId));
      const start = Date.now();
      const { headers, userLlm, requestedMode } = await this.buildEngineHeaders(req, userId);
      const genBody = this.buildExecutionBody(
        { messages: [{ role: 'user', content: String(body.prompt) }] },
        req,
        userId,
        userLlm,
        requestedMode,
      );

      let outputText = '';
      let traceId = body?.traceId || undefined;
      let runId = body?.runId || `eval-${Date.now()}`;

      try {
        const genRes = await engineFetch(
          `${baseUrl}/api/agents/${encodeURIComponent(body.agentId)}/generate`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify(genBody),
          },
          120_000,
        );
        const genData = await this.safeParseResponse(genRes);
        outputText =
          genData?.text ||
          genData?.content?.[0]?.text ||
          genData?.steps?.[0]?.text ||
          (typeof genData === 'string' ? genData : JSON.stringify(genData ?? ''));
        traceId = genData?.traceId || traceId;
        runId = genData?.runId || runId;
      } catch (err: any) {
        return {
          status: 502,
          data: {
            success: false,
            error: sanitizePlatformErrorMessage(err?.message, 502),
          },
        };
      }

      const latencyMs = Date.now() - start;

      // Attempt genuine trace scoring via observability engine when traceId exists
      let realScoreRecord: any = null;
      if (traceId) {
        try {
          const triggerRes = await engineFetch(
            `${baseUrl}/api/observability/traces/score`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                scorerName: scorerId,
                targets: [{ traceId }],
              }),
            },
            30_000,
          );
          if (triggerRes.ok) {
            for (let attempt = 0; attempt < 3; attempt++) {
              await new Promise((r) => setTimeout(r, 600));
              const checkRes = await engineFetch(
                `${baseUrl}/api/observability/scores?traceId=${encodeURIComponent(traceId)}&perPage=10`,
                { headers: { 'Content-Type': 'application/json' } },
                10_000,
              );
              if (checkRes.ok) {
                const checkData = await checkRes.json();
                const matched = (checkData?.scores || []).find(
                  (s: any) => s.scorerId === scorerId || s.scorer?.id === scorerId,
                );
                if (matched) {
                  realScoreRecord = matched;
                  break;
                }
              }
            }
          }
        } catch {
          // handled cleanly below without fabricating a fake score
        }
      }

      if (realScoreRecord) {
        return {
          status: 200,
          data: {
            success: true,
            score: realScoreRecord.score,
            latencyMs,
            reason: realScoreRecord.reason || `Evaluated using ${scorerName} (${latencyMs}ms).`,
            output: outputText,
            traceId,
            runId,
            scoreRecord: realScoreRecord,
          },
        };
      }

      return {
        status: 202,
        data: {
          success: true,
          pending: true,
          score: null,
          latencyMs,
          reason: traceId
            ? `Benchmark run completed (${latencyMs}ms); scorer ${scorerName} is processing asynchronously.`
            : `Benchmark run completed (${latencyMs}ms), but no observability trace was emitted for scorer ${scorerName}.`,
          output: outputText,
          traceId,
          runId,
          scoreRecord: null,
        },
      };
    }

    // Case 2: Score an existing trace via /api/observability/traces/score
    if (body?.traceId) {
      await this.assertTraceOwnership(String(body.traceId), userId);
      let scoreRes: Response | null = null;
      let scoreTriggerData: any = null;

      try {
        scoreRes = await engineFetch(
          `${baseUrl}/api/observability/traces/score`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              scorerName: scorerId,
              targets: [{ traceId: body.traceId, ...(body.spanId ? { spanId: body.spanId } : {}) }],
            }),
          },
          30_000,
        );
        scoreTriggerData = await this.safeParseResponse(scoreRes);
      } catch (err: any) {
        return {
          status: 502,
          data: {
            success: false,
            error: err?.message || 'Evaluation engine unreachable.',
          },
        };
      }

      if (!scoreRes || !scoreRes.ok) {
        return {
          status: scoreRes?.status || 502,
          data: {
            success: false,
            error:
              scoreTriggerData?.error ||
              scoreTriggerData?.message ||
              `Scorer "${scorerName}" failed to evaluate this trace.`,
          },
        };
      }

      for (let attempt = 0; attempt < 3; attempt++) {
        await new Promise((r) => setTimeout(r, 600));
        try {
          const checkRes = await engineFetch(
            `${baseUrl}/api/observability/scores?traceId=${encodeURIComponent(body.traceId)}&perPage=10`,
            { headers: { 'Content-Type': 'application/json' } },
            10_000,
          );
          if (checkRes.ok) {
            const checkData = await checkRes.json();
            const matched = (checkData?.scores || []).find(
              (s: any) => s.scorerId === scorerId || s.scorer?.id === scorerId,
            );
            if (matched) {
              return {
                status: 200,
                data: {
                  success: true,
                  score: matched.score,
                  reason:
                    matched.reason ||
                    scoreTriggerData?.message ||
                    'Trace scored via Platform evaluation engine.',
                  scoreRecord: matched,
                },
              };
            }
          }
        } catch {
          // continue polling
        }
      }

      return {
        status: 202,
        data: {
          success: true,
          pending: true,
          score: null,
          reason:
            scoreTriggerData?.message ||
            `Evaluation queued with ${scorerName}. Refresh scores shortly to view the computed result.`,
          scoreRecord: null,
        },
      };
    }

    return {
      status: 400,
      data: {
        success: false,
        error: 'Either traceId or prompt + agentId is required for evaluation.',
      },
    };
  }

  private requireAuthUserId(req: Request): string {
    const userId = String((req.user as any)?.id || '').trim();
    if (!userId) {
      throw new UnauthorizedException('Authentication required.');
    }
    return userId;
  }

  private buildQueryWithOverride(
    req: Request,
    enginePath: string,
    overrides: Record<string, string>,
    stripKeys: string[] = [],
  ): string {
    const [basePath, existingQs] = enginePath.split('?');
    const rawUrl = req.originalUrl || req.url || '';
    const qIdx = rawUrl.indexOf('?');
    const params = new URLSearchParams(qIdx >= 0 ? rawUrl.slice(qIdx + 1) : '');
    if (existingQs) {
      for (const [k, v] of new URLSearchParams(existingQs).entries()) {
        if (!params.has(k)) params.set(k, v);
      }
    }
    for (const k of stripKeys) params.delete(k);
    for (const [k, v] of Object.entries(overrides)) {
      params.set(k, v);
    }
    const qs = params.toString();
    return qs ? `${basePath}?${qs}` : basePath;
  }

  private extractRecordOwnerId(record: any): string | null {
    if (!record || typeof record !== 'object') return null;
    const candidate =
      record.userId ||
      record.ownerId ||
      record.resourceId ||
      record.metadata?.userId ||
      record.metadata?.ownerId ||
      record.metadata?.['user-id'] ||
      record.attributes?.userId ||
      record.attributes?.['user-id'] ||
      null;
    const cleaned = candidate ? String(candidate).trim() : '';
    if (!cleaned || cleaned === 'default-user' || cleaned === 'anonymous') return null;
    return cleaned;
  }

  private canAccessSpan(span: any, userId: string): boolean {
    const owner = this.extractRecordOwnerId(span);
    // Strict multi-tenant isolation: users may ONLY access spans explicitly owned by their userId
    return Boolean(owner && owner === userId);
  }

  private async assertTraceOwnership(traceId: string, userId: string): Promise<void> {
    const baseUrl = getMastraBaseUrl();
    const checkRes = await fetch(
      `${baseUrl}/api/observability/traces/${encodeURIComponent(traceId)}/light`,
      { headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000) },
    ).catch(() => null);

    if (!checkRes) {
      throw new BadRequestException('Failed to verify trace ownership.');
    }
    if (checkRes.status === 404) {
      throw new NotFoundException(`Trace "${traceId}" not found.`);
    }
    if (!checkRes.ok) {
      throw new ForbiddenException(`You do not have permission to access trace "${traceId}".`);
    }
    const checkData = await this.safeParseResponse(checkRes);
    const spans: any[] = Array.isArray(checkData?.spans)
      ? checkData.spans
      : checkData?.traceId
        ? [checkData]
        : [];
    if (spans.length === 0 || !spans.some((s) => this.canAccessSpan(s, userId)) || spans.some((s) => !this.canAccessSpan(s, userId))) {
      throw new ForbiddenException(`You do not have permission to access trace "${traceId}".`);
    }
  }

  /**
   * Lists observability traces strictly scoped to the authenticated user's own `userId`.
   */
  async listTracesScoped(req: Request, enginePath: string): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);

    const method = (req.method || 'GET').toUpperCase();
    let targetPath = enginePath;
    if (method === 'GET') {
      targetPath = this.buildQueryWithOverride(req, enginePath, { userId }, ['mine']);
    } else if (req.body && typeof req.body === 'object') {
      // Mastra `/api/observability/traces/query` and `/spans/query` use strict Zod schemas
      // (`{ timeRange, where, ... }`) where predicates use `{ op, left: { path }, right: { literal } }`.
      const userPredicate = {
        op: 'eq',
        left: { path: 'userId' },
        right: { literal: userId },
      };
      const existingWhere = req.body.where;
      const mergedWhere =
        existingWhere && typeof existingWhere === 'object'
          ? { op: 'and', args: [userPredicate, existingWhere] }
          : userPredicate;
      const cleanedBody = { ...req.body };
      delete cleanedBody.userId;
      delete cleanedBody.filters;
      req.body = {
        ...cleanedBody,
        where: mergedWhere,
      };
    }

    const res = await this.proxyRequest(req, targetPath, {
      preserveQuery: method !== 'GET',
    });

    if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
      if (Array.isArray(res.data.spans)) {
        res.data.spans = res.data.spans.filter((s: any) => this.canAccessSpan(s, userId));
      }
      if (Array.isArray(res.data.traces)) {
        res.data.traces = res.data.traces.filter((t: any) => this.canAccessSpan(t, userId));
      }
    }
    return res;
  }

  /**
   * Fetches a single trace (or trace sub-resource) strictly owned by the authenticated user.
   */
  async getTraceScoped(req: Request, traceId: string, enginePath: string): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    await this.assertTraceOwnership(traceId, userId);

    const res = await this.proxyRequest(req, enginePath);
    if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
      const spans: any[] = Array.isArray(res.data.spans)
        ? res.data.spans
        : res.data.span
          ? [res.data.span]
          : res.data.traceId
            ? [res.data]
            : [];
      if (spans.length > 0 && spans.some((s) => !this.canAccessSpan(s, userId))) {
        throw new ForbiddenException(`You do not have permission to view trace "${traceId}".`);
      }
    }
    return res;
  }

  /**
   * Deletes traces strictly owned by the authenticated user.
   */
  async deleteTracesScoped(req: Request): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);

    const traceIds: string[] = Array.isArray(req.body?.traceIds)
      ? req.body.traceIds.map((id: any) => String(id).trim()).filter(Boolean)
      : req.body?.traceId
        ? [String(req.body.traceId).trim()]
        : [];

    if (traceIds.length === 0) {
      throw new BadRequestException('At least one traceId is required.');
    }
    if (traceIds.length > 50) {
      throw new BadRequestException('At most 50 traceIds may be deleted per request.');
    }

    const CONCURRENCY = 10;
    for (let i = 0; i < traceIds.length; i += CONCURRENCY) {
      await Promise.all(
        traceIds.slice(i, i + CONCURRENCY).map((traceId) => this.assertTraceOwnership(traceId, userId)),
      );
    }
    req.body = { ...(req.body ?? {}), traceIds };

    return this.proxyRequest(req, '/api/observability/traces/delete');
  }

  /**
   * Scores traces strictly owned by the authenticated user.
   */
  async scoreTracesScoped(req: Request): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    const targets: any[] = Array.isArray(req.body?.targets) ? req.body.targets : [];
    for (const t of targets) {
      if (t?.traceId) {
        await this.assertTraceOwnership(String(t.traceId), userId);
      }
    }
    return this.proxyRequest(req, '/api/observability/traces/score');
  }

  /**
   * Queries evaluation scores for a trace/run owned by the authenticated user across BOTH
   * `/api/observability/scores?traceId=...` and `/api/scores/run/:runId`.
   */
  async getScoresForTraceOrRun(runOrTraceId: string, userId: string): Promise<MastraResponse> {
    if (!userId) {
      throw new UnauthorizedException('Authentication required to view scores.');
    }

    // Verify caller owns the referenced trace (if it exists in observability storage)
    const baseUrl = getMastraBaseUrl();
    const encoded = encodeURIComponent(runOrTraceId);
    const traceCheck = await fetch(`${baseUrl}/api/observability/traces/${encoded}/light`, {
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(4000),
    }).catch(() => null);

    let traceOwnedByUser = false;
    if (traceCheck && traceCheck.ok) {
      const checkData = await this.safeParseResponse(traceCheck);
      const spans: any[] = Array.isArray(checkData?.spans) ? checkData.spans : [];
      if (spans.length > 0) {
        if (spans.some((s) => !this.canAccessSpan(s, userId))) {
          throw new ForbiddenException(`You do not have permission to view scores for "${runOrTraceId}".`);
        }
        traceOwnedByUser = true;
      }
    }

    const [obsRes, runRes] = await Promise.all([
      fetch(`${baseUrl}/api/observability/scores?traceId=${encoded}&perPage=50`, {
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(8000),
      })
        .then(async (r) => (r.ok ? this.safeParseResponse(r) : null))
        .catch(() => null),
      fetch(`${baseUrl}/api/scores/run/${encoded}`, {
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(8000),
      })
        .then(async (r) => (r.ok ? this.safeParseResponse(r) : null))
        .catch(() => null),
    ]);

    const obsScores: any[] = Array.isArray(obsRes?.scores) ? obsRes.scores : [];
    const runScores: any[] = Array.isArray(runRes?.scores) ? runRes.scores : [];

    const seen = new Set<string>();
    const merged: any[] = [];
    for (const s of [...obsScores, ...runScores]) {
      const owner = this.extractRecordOwnerId(s);
      if (owner && owner !== userId) continue;
      if (!owner && !traceOwnedByUser) continue;

      const key = String(s?.scoreId || s?.id || `${s?.scorerId}-${s?.timestamp}-${s?.score}`);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({
        ...s,
        id: s?.scoreId || s?.id || key,
        scoreId: s?.scoreId || s?.id || key,
        scorerId: s?.scorerId || s?.scorer?.id || s?.scorerName || 'scorer',
        score: typeof s?.score === 'number' ? s.score : Number(s?.score ?? 0),
        reason: s?.reason || s?.metadata?.reason || null,
        timestamp: s?.timestamp || s?.createdAt || null,
      });
    }

    return {
      status: 200,
      data: {
        scores: merged,
        total: merged.length,
        pagination: { total: merged.length },
      },
    };
  }

  async listObservabilityScoresScoped(req: Request, enginePath = '/api/observability/scores'): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    const traceIdParam = typeof req.query?.traceId === 'string' ? req.query.traceId.trim() : '';
    if (traceIdParam) {
      await this.assertTraceOwnership(traceIdParam, userId);
    }

    const targetPath = this.buildQueryWithOverride(req, enginePath, { userId });
    const res = await this.proxyRequest(req, targetPath, { preserveQuery: false });
    if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
      if (Array.isArray(res.data.scores)) {
        res.data.scores = res.data.scores.filter((s: any) => {
          const owner = this.extractRecordOwnerId(s);
          return owner === userId || (Boolean(traceIdParam) && !owner);
        });
      }
    }
    return res;
  }

  async createScoreScoped(req: Request, enginePath: string): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    if (req.body?.traceId) {
      await this.assertTraceOwnership(String(req.body.traceId), userId);
    }
    if (req.body && typeof req.body === 'object') {
      req.body = {
        ...req.body,
        userId,
        metadata: {
          ...(req.body.metadata ?? {}),
          userId,
          'user-id': userId,
        },
      };
    }
    return this.proxyRequest(req, enginePath);
  }

  async listFeedbackScoped(req: Request): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    const targetPath = this.buildQueryWithOverride(req, '/api/observability/feedback', { userId });
    const res = await this.proxyRequest(req, targetPath, { preserveQuery: false });
    if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
      if (Array.isArray(res.data.feedback)) {
        res.data.feedback = res.data.feedback.filter(
          (f: any) => this.extractRecordOwnerId(f) === userId,
        );
      }
    }
    return res;
  }

  async createFeedbackScoped(req: Request): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    if (req.body?.traceId) {
      await this.assertTraceOwnership(String(req.body.traceId), userId);
    }
    if (req.body && typeof req.body === 'object') {
      req.body = {
        ...req.body,
        userId,
        metadata: {
          ...(req.body.metadata ?? {}),
          userId,
          'user-id': userId,
        },
      };
    }
    return this.proxyRequest(req, '/api/observability/feedback');
  }

  async updateFeedbackReviewStatusScoped(
    req: Request,
    feedbackId: string,
  ): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    const listTarget = `/api/observability/feedback?userId=${encodeURIComponent(userId)}&perPage=200`;
    const listRes = await this.proxyRequest(req, listTarget, {
      preserveQuery: false,
      methodOverride: 'GET',
    }).catch(() => null);
    const rawItems: any[] = Array.isArray(listRes?.data?.feedback)
      ? listRes.data.feedback
      : Array.isArray(listRes?.data)
        ? listRes.data
        : [];
    const owned = rawItems.some(
      (f: any) =>
        String(f?.id || f?.feedbackId || '') === String(feedbackId) &&
        this.extractRecordOwnerId(f) === userId,
    );
    if (!owned) {
      throw new ForbiddenException(
        `You do not have permission to update feedback "${feedbackId}".`,
      );
    }
    return this.proxyRequest(
      req,
      `/api/observability/feedback/${encodeURIComponent(feedbackId)}/review-status`,
    );
  }

  async listLogsScoped(req: Request, enginePath: string): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    const targetPath = this.buildQueryWithOverride(req, enginePath, { userId });
    const res = await this.proxyRequest(req, targetPath, { preserveQuery: false });
    if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
      if (Array.isArray(res.data.logs)) {
        res.data.logs = res.data.logs.filter((entry: any) => this.extractRecordOwnerId(entry) === userId);
      } else if (Array.isArray(res.data)) {
        res.data = res.data.filter((entry: any) => this.extractRecordOwnerId(entry) === userId);
      }
    }
    return res;
  }

  async listMetricsScoped(req: Request): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    const targetPath = this.buildQueryWithOverride(req, '/api/observability/metrics', { userId });
    return this.proxyRequest(req, targetPath, { preserveQuery: false });
  }

  // ── Strict Memory / Threads Isolation ──────────────────────────────────────

  private async assertMemoryThreadOwnership(
    threadId: string,
    userId: string,
    allowNotFound = false,
  ): Promise<void> {
    const baseUrl = getMastraBaseUrl();
    const url = `${baseUrl}/api/memory/threads/${encodeURIComponent(threadId)}`;
    let checkRes: Response | null = null;
    let lastErr: unknown = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        checkRes = await fetch(url, {
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(15_000),
        });
        break;
      } catch (err) {
        lastErr = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 600));
        }
      }
    }

    if (!checkRes) {
      const reason = lastErr instanceof Error ? lastErr.message : String(lastErr ?? 'unknown');
      console.warn(`[AiProxy] assertMemoryThreadOwnership failed for ${threadId}: ${reason}`);
      throw new BadGatewayException('Failed to verify thread ownership. Please try again.');
    }
    if (checkRes.status === 404) {
      if (allowNotFound) return;
      throw new NotFoundException(`Thread "${threadId}" not found.`);
    }
    if (!checkRes.ok) {
      throw new ForbiddenException(`You do not have permission to access thread "${threadId}".`);
    }
    const threadData = await this.safeParseResponse(checkRes);
    const owner = threadData?.resourceId || threadData?.metadata?.userId || null;
    if (!owner || String(owner) !== userId) {
      throw new ForbiddenException(`You do not have permission to access thread "${threadId}".`);
    }
  }

  async proxyMemoryScoped(req: Request, enginePath: string): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    const targetPath = this.buildQueryWithOverride(req, enginePath, { resourceId: userId });
    if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
      if (enginePath === '/api/memory/save-messages') {
        const threadIds = new Set<string>();
        if (typeof req.body.threadId === 'string' && req.body.threadId.trim()) {
          threadIds.add(req.body.threadId.trim());
        }
        if (Array.isArray(req.body.messages)) {
          req.body.messages = req.body.messages.map((m: any) => {
            if (m?.threadId) threadIds.add(String(m.threadId).trim());
            return m && typeof m === 'object' ? { ...m, resourceId: userId } : m;
          });
        }
        for (const tid of threadIds) {
          await this.assertMemoryThreadOwnership(tid, userId, true);
        }
      } else if (enginePath === '/api/memory/messages/delete') {
        const tid = typeof req.body.threadId === 'string' ? req.body.threadId.trim() : '';
        if (!tid) {
          throw new BadRequestException('threadId is required to delete memory messages.');
        }
        await this.assertMemoryThreadOwnership(tid, userId, false);
      }

      req.body = {
        ...req.body,
        resourceId: userId,
        ...(req.body.metadata && typeof req.body.metadata === 'object'
          ? { metadata: { ...req.body.metadata, userId } }
          : { metadata: { userId } }),
      };
    }
    const res = await this.proxyRequest(req, targetPath, { preserveQuery: false });
    if (res.status >= 200 && res.status < 300 && res.data) {
      const belongs = (item: any) =>
        String(item?.resourceId || item?.metadata?.userId || '') === userId;
      if (Array.isArray(res.data)) {
        res.data = res.data.filter(belongs);
      } else if (typeof res.data === 'object') {
        if (Array.isArray(res.data.threads)) res.data.threads = res.data.threads.filter(belongs);
        if (Array.isArray(res.data.messages)) res.data.messages = res.data.messages.filter(belongs);
        if (Array.isArray(res.data.results)) res.data.results = res.data.results.filter(belongs);
      }
    }
    return res;
  }

  async proxyMemoryThreadScoped(
    req: Request,
    threadId: string,
    enginePath: string,
  ): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    await this.assertMemoryThreadOwnership(threadId, userId, false);

    const targetPath = this.buildQueryWithOverride(req, enginePath, { resourceId: userId });
    if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
      req.body = { ...req.body, resourceId: userId };
    }
    return this.proxyRequest(req, targetPath, { preserveQuery: false });
  }

  // ── Strict Datasets & Experiments Isolation ────────────────────────────────

  private async assertDatasetOwnership(datasetId: string, userId: string): Promise<any> {
    const baseUrl = getMastraBaseUrl();
    const res = await fetch(`${baseUrl}/api/datasets/${encodeURIComponent(datasetId)}`, {
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    if (!res) throw new BadRequestException('Failed to verify dataset ownership.');
    if (res.status === 404) throw new NotFoundException(`Dataset "${datasetId}" not found.`);
    if (!res.ok) throw new ForbiddenException(`You do not have permission to access dataset "${datasetId}".`);
    const data = await this.safeParseResponse(res);
    const dataset = data?.dataset || data?.data || data;
    const owner = this.extractRecordOwnerId(dataset);
    if (!owner || owner !== userId) {
      throw new ForbiddenException(`You do not have permission to access dataset "${datasetId}".`);
    }
    return dataset;
  }

  async listDatasetsScoped(req: Request): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    const res = await this.proxyRequest(req, '/api/datasets');
    if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
      if (Array.isArray(res.data.datasets)) {
        res.data.datasets = res.data.datasets.filter(
          (d: any) => this.extractRecordOwnerId(d) === userId,
        );
        if (res.data.pagination) {
          res.data.pagination = { ...res.data.pagination, total: res.data.datasets.length };
        }
      } else if (Array.isArray(res.data)) {
        res.data = res.data.filter((d: any) => this.extractRecordOwnerId(d) === userId);
      }
    }
    return res;
  }

  async createDatasetScoped(req: Request): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    if (req.body && typeof req.body === 'object') {
      req.body = {
        ...req.body,
        metadata: {
          ...(req.body.metadata ?? {}),
          userId,
          ownerId: userId,
        },
      };
    }
    return this.proxyRequest(req, '/api/datasets');
  }

  async proxyDatasetScoped(
    req: Request,
    datasetId: string,
    enginePath: string,
  ): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    await this.assertDatasetOwnership(datasetId, userId);
    if (
      (req.method === 'POST' || req.method === 'PATCH') &&
      req.body &&
      typeof req.body === 'object'
    ) {
      req.body = {
        ...req.body,
        metadata: {
          ...(req.body.metadata ?? {}),
          userId,
          ownerId: userId,
        },
      };
    }
    return this.proxyRequest(req, enginePath);
  }

  async listExperimentsScoped(req: Request, enginePath = '/api/experiments'): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    const [expRes, dsRes] = await Promise.all([
      this.proxyRequest(req, enginePath),
      this.listDatasetsScoped(req).catch(() => ({ status: 200, data: { datasets: [] } })),
    ]);
    const ownedDatasetIds = new Set(
      (Array.isArray(dsRes.data?.datasets) ? dsRes.data.datasets : []).map((d: any) => String(d?.id)),
    );
    if (expRes.status >= 200 && expRes.status < 300 && expRes.data && typeof expRes.data === 'object') {
      const belongsToUser = (e: any) =>
        this.extractRecordOwnerId(e) === userId ||
        (e?.datasetId && ownedDatasetIds.has(String(e.datasetId)));
      if (Array.isArray(expRes.data.experiments)) {
        expRes.data.experiments = expRes.data.experiments.filter(belongsToUser);
      } else if (Array.isArray(expRes.data)) {
        expRes.data = expRes.data.filter(belongsToUser);
      }
    }
    return expRes;
  }

  async getExperimentScoped(req: Request, experimentId: string): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    const res = await this.proxyRequest(req, `/api/experiments/${encodeURIComponent(experimentId)}`);
    if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
      const exp = res.data.experiment || res.data;
      const owner = this.extractRecordOwnerId(exp);
      if (owner && owner !== userId) {
        throw new ForbiddenException(`You do not have permission to access experiment "${experimentId}".`);
      }
      if (!owner) {
        if (exp?.datasetId) {
          await this.assertDatasetOwnership(String(exp.datasetId), userId);
        } else {
          throw new ForbiddenException(`You do not have permission to access experiment "${experimentId}".`);
        }
      }
    }
    return res;
  }

  // ── Strict Workflow Runs Isolation ─────────────────────────────────────────

  async listMastraWorkflowRunsScoped(req: Request, workflowId: string): Promise<MastraResponse> {
    const userId = this.requireAuthUserId(req);
    const { record } = await this.assertWorkflowAccess(req, workflowId);
    const mastraId = record?.mastraWorkflowId || workflowId;
    const targetPath = this.buildQueryWithOverride(
      req,
      `/api/workflows/${encodeURIComponent(mastraId)}/runs`,
      { resourceId: userId },
    );
    const res = await this.proxyRequest(req, targetPath, { preserveQuery: false });
    if (res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object') {
      if (Array.isArray(res.data.runs)) {
        res.data.runs = res.data.runs.filter(
          (r: any) => String(r?.resourceId || '') === userId,
        );
      }
    }
    return res;
  }

  async assertMastraWorkflowRunOwnership(
    req: Request,
    workflowId: string,
    runId: string,
  ): Promise<{ mastraId: string; runData: any }> {
    const userId = this.requireAuthUserId(req);
    const { record } = await this.assertWorkflowAccess(req, workflowId);
    const mastraId = record?.mastraWorkflowId || workflowId;
    const baseUrl = getMastraBaseUrl();
    const res = await fetch(
      `${baseUrl}/api/workflows/${encodeURIComponent(mastraId)}/runs/${encodeURIComponent(runId)}`,
      { headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000) },
    ).catch(() => null);
    if (!res) {
      throw new BadRequestException('Failed to verify workflow run ownership.');
    }
    if (res.status === 404) {
      throw new NotFoundException(`Workflow run "${runId}" not found.`);
    }
    const runData = await this.safeParseResponse(res);
    if (!res.ok) {
      throw new ForbiddenException(`You do not have permission to access workflow run "${runId}".`);
    }
    const runOwner = runData?.resourceId || runData?.metadata?.userId || null;
    if (!runOwner || String(runOwner) !== userId) {
      throw new ForbiddenException(`You do not have permission to access workflow run "${runId}".`);
    }
    return { mastraId, runData };
  }

  async getMastraWorkflowRunScoped(
    req: Request,
    workflowId: string,
    runId: string,
  ): Promise<MastraResponse> {
    const { runData } = await this.assertMastraWorkflowRunOwnership(req, workflowId, runId);
    return { status: 200, data: runData };
  }

  async assertWorkflowRunIfProvided(req: Request, workflowId: string): Promise<void> {
    const runId =
      (typeof req.query?.runId === 'string' && req.query.runId.trim()) ||
      (typeof req.body?.runId === 'string' && req.body.runId.trim()) ||
      '';
    if (runId) {
      await this.assertMastraWorkflowRunOwnership(req, workflowId, runId);
    }
  }

  async deleteMastraWorkflowRunScoped(
    req: Request,
    workflowId: string,
    runId: string,
  ): Promise<MastraResponse> {
    const { mastraId } = await this.assertMastraWorkflowRunOwnership(req, workflowId, runId);
    return this.proxyRequest(
      req,
      `/api/workflows/${encodeURIComponent(mastraId)}/runs/${encodeURIComponent(runId)}`,
    );
  }

  async proxyRequest(
    req: Request,
    overridePath?: string,
    options: ProxyOptions = {},
  ): Promise<MastraResponse> {
    let targetPath = overridePath ?? this.mapAiToMastraPath(req.originalUrl || req.url);

    if (overridePath && options.preserveQuery !== false && !overridePath.includes('?')) {
      const rawUrl = req.originalUrl || req.url;
      const qIdx = rawUrl.indexOf('?');
      if (qIdx >= 0) {
        targetPath += rawUrl.slice(qIdx);
      }
    }

    const url = `${getMastraBaseUrl()}${targetPath}`;
    const method = (options.methodOverride || req.method || 'GET').toUpperCase();
    // Strictly bind identity to JWT user (never trust client-supplied x-user-id header)
    const userId = String((req.user as any)?.id || '');

    const isReadOnlyProxy =
      (method === 'GET' || method === 'HEAD' || method === 'DELETE') &&
      !options.injectRequestContext;

    let headers: Record<string, string>;
    let userLlm: any = null;
    let requestedMode: string | undefined;

    if (isReadOnlyProxy) {
      headers = this.buildLightweightHeaders(req, userId);
    } else {
      const built = await this.buildEngineHeaders(req, userId);
      headers = built.headers;
      userLlm = built.userLlm;
      requestedMode = built.requestedMode;
    }

    const rawBody = method !== 'GET' && method !== 'HEAD' ? req.body : undefined;
    let forwardBody = rawBody;
    if (rawBody !== undefined && options.injectRequestContext) {
      forwardBody = this.buildExecutionBody(rawBody, req, userId, userLlm, requestedMode);
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: forwardBody !== undefined ? JSON.stringify(forwardBody) : undefined,
        signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
      });
    } catch {
      throw new BadGatewayException('Platform Engine is temporarily unavailable. Please try again.');
    }

    if (options.invalidateAgents && response.ok) {
      this.invalidateAgentCache();
    }
    if (options.invalidateWorkflows && response.ok) {
      this.invalidateWorkflowCache();
    }

    const data = await this.safeParseResponse(response);
    if (response.status >= 400 && data && typeof data === 'object') {
      if (typeof data.error === 'string') {
        data.error = sanitizePlatformErrorMessage(data.error, response.status);
      }
      if (typeof data.message === 'string') {
        data.message = sanitizePlatformErrorMessage(data.message, response.status);
      }
    }
    return { status: response.status, data };
  }

  async saveGeneratedDocumentToDb(
    fileName: string,
    html: string,
    contentType = 'text/html; charset=utf-8',
  ): Promise<void> {
    try {
      await this.prisma.$runCommandRaw({
        update: 'GeneratedDocument',
        updates: [
          {
            q: { fileName },
            u: {
              $set: {
                fileName,
                html,
                contentType,
                updatedAt: new Date().toISOString(),
              },
            },
            upsert: true,
          },
        ],
      });
    } catch {
      // Non-fatal if DB write fails
    }
  }

  private findStageDocumentInPayload(
    payload: any,
    targetFileName: string,
    depth = 0,
  ): { title?: string; content: string; modelUsed?: string } | null {
    if (!payload || depth > 8) return null;
    if (typeof payload === 'string') {
      if (!payload.includes(targetFileName)) return null;
      const trimmed = payload.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          return this.findStageDocumentInPayload(JSON.parse(trimmed), targetFileName, depth + 1);
        } catch {
          return null;
        }
      }
      return null;
    }
    if (Array.isArray(payload)) {
      for (const item of payload) {
        const hit = this.findStageDocumentInPayload(item, targetFileName, depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    if (typeof payload === 'object') {
      const urlFields = [
        payload.documentUrl,
        payload.htmlUrl,
        payload.fileUrl,
        payload.fileName,
      ].filter((v) => typeof v === 'string');
      const matchesTarget = urlFields.some((u: string) => u.includes(targetFileName));
      const bodyText =
        typeof payload.document === 'string' && payload.document.trim()
          ? payload.document
          : typeof payload.markdownContent === 'string' && payload.markdownContent.trim()
            ? payload.markdownContent
            : typeof payload.content === 'string' && payload.content.trim()
              ? payload.content
              : '';
      if (matchesTarget && bodyText) {
        return {
          title: typeof payload.title === 'string' ? payload.title : undefined,
          content: bodyText,
          modelUsed: typeof payload.modelUsed === 'string' ? payload.modelUsed : undefined,
        };
      }
      for (const val of Object.values(payload)) {
        const hit = this.findStageDocumentInPayload(val, targetFileName, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  }

  async recoverGeneratedDocumentFromWorkflowRuns(
    fileName: string,
    embed = false,
  ): Promise<{ contentType: string; buffer: Buffer } | null> {
    try {
      const runs = await this.prisma.workflowRun.findMany({
        orderBy: { createdAt: 'desc' },
        take: 30,
        select: {
          workflowName: true,
          outputResult: true,
          timelineTree: true,
          logs: true,
        },
      });
      for (const run of runs) {
        const hit =
          this.findStageDocumentInPayload(run.timelineTree, fileName) ||
          this.findStageDocumentInPayload(run.outputResult, fileName) ||
          this.findStageDocumentInPayload(run.logs, fileName);
        if (hit) {
          const html = renderInteractiveDocumentHtml({
            title: hit.title || fileName,
            projectTitle: run.workflowName || 'AWAS Deliverable',
            format: 'markdown',
            content: hit.content,
            modelUsed: hit.modelUsed,
          });
          await this.saveGeneratedDocumentToDb(fileName, html, 'text/html; charset=utf-8');
          const outHtml = embed ? stripHtmlEnhancements(html) : html;
          return {
            contentType: 'text/html; charset=utf-8',
            buffer: Buffer.from(outHtml, 'utf8'),
          };
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  async getGeneratedDocumentFromDb(
    fileName: string,
    embed = false,
  ): Promise<{ contentType: string; buffer: Buffer } | null> {
    try {
      const res: any = await this.prisma.$runCommandRaw({
        find: 'GeneratedDocument',
        filter: { fileName },
        limit: 1,
      });
      const doc = res?.cursor?.firstBatch?.[0];
      if (doc && typeof doc.html === 'string') {
        const html = embed
          ? stripHtmlEnhancements(doc.html)
          : upgradeInteractiveHtmlDocument(doc.html, fileName);
        return {
          contentType: doc.contentType || 'text/html; charset=utf-8',
          buffer: Buffer.from(html, 'utf8'),
        };
      }
    } catch {
      // fall through to WorkflowRun recovery
    }
    return this.recoverGeneratedDocumentFromWorkflowRuns(fileName, embed);
  }

  async updateGeneratedDocumentBodyInDb(
    fileName: string,
    bodyHtml: string,
  ): Promise<{ fileName: string; updatedAt: string } | null> {
    const existing = await this.getGeneratedDocumentFromDb(fileName, false);
    if (!existing) return null;
    const raw = existing.buffer.toString('utf8');
    const startMarker = '<!-- AWAS_DOC_CONTENT_START -->';
    const endMarker = '<!-- AWAS_DOC_CONTENT_END -->';
    const sIdx = raw.indexOf(startMarker);
    const eIdx = raw.indexOf(endMarker);
    const updated =
      sIdx !== -1 && eIdx !== -1 && eIdx > sIdx
        ? raw.slice(0, sIdx + startMarker.length) +
        `<div id="doc-content" class="doc-content">\n    ${bodyHtml}\n    </div>` +
        raw.slice(eIdx)
        : raw;
    await this.saveGeneratedDocumentToDb(fileName, updated, existing.contentType);
    return { fileName, updatedAt: new Date().toISOString() };
  }

  async publishInteractiveDocumentInDb(body: any): Promise<{ fileName: string; documentUrl: string }> {
    const rawFileName = String(body?.fileName || `document-${Date.now()}.html`).trim();
    const safeBase = rawFileName.split(/[\\/]/).pop() || `document-${Date.now()}.html`;
    const fileName = /\.html?$/i.test(safeBase)
      ? safeBase
      : `${safeBase.replace(/\.[^/.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-interactive.html`;
    const content = typeof body?.content === 'string' ? body.content : '';
    const html = renderInteractiveDocumentHtml({
      title: typeof body?.title === 'string' ? body.title : safeBase,
      projectTitle: typeof body?.projectTitle === 'string' ? body.projectTitle : 'AWAS Deliverable',
      format: typeof body?.format === 'string' ? body.format : 'markdown',
      content,
      modelUsed: typeof body?.modelUsed === 'string' ? body.modelUsed : undefined,
    });
    await this.saveGeneratedDocumentToDb(fileName, html, 'text/html; charset=utf-8');
    return {
      fileName,
      documentUrl: `/ai/generated-documents/${encodeURIComponent(fileName)}`,
    };
  }

  async proxyAsset(
    path: string,
  ): Promise<{ status: number; contentType: string; buffer: Buffer | null }> {
    const url = `${getMastraBaseUrl()}${path}`;
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
        const contentType = response.headers.get('content-type') || 'application/octet-stream';
        if (!response.ok) {
          return { status: response.status, contentType, buffer: null };
        }
        const arrBuf = await response.arrayBuffer();
        return { status: response.status, contentType, buffer: Buffer.from(arrBuf) };
      } catch {
        if (attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, attempt * 300));
          continue;
        }
        return { status: 503, contentType: 'application/json', buffer: null };
      }
    }
    return { status: 503, contentType: 'application/json', buffer: null };
  }

  private mapAiToMastraPath(url: string): string {
    return url.replace(/^\/ai(?=\/|\?|$)/, '/api');
  }
}
