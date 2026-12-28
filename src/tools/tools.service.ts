import { Injectable, NotFoundException } from '@nestjs/common';
import * as net from 'net';
import { promises as dns } from 'dns';
import { PrismaService } from '../prisma/prisma.service';
import { EnvVarsService } from '../env-vars/env-vars.service';
import { encryptSecret, tryDecryptSecret, maskSecretValue } from '../common/crypto.util';
import { assertSafeExternalUrlWithDns, assertSafeHostWithDns } from '../common/ssrf.util';
import { sanitizePlatformErrorMessage } from '../core/filters/all-exceptions.filter';
import { getMastraBaseUrl } from '../config/mastra.config';
import { SaveToolConnectionDto, TestToolConnectionDto } from './dto/tool-connection.dto';

export interface ToolMetadata {
  id: string;
  name: string;
  description: string;
  category: string;
  icon: string;
  parameters: Array<{
    name: string;
    type: string;
    description: string;
    required: boolean;
    defaultValue?: any;
    options?: string[];
  }>;
  sampleInput: Record<string, any>;
  requiresCredentials: boolean;
  credentialKey?: string;
}

export const FALLBACK_TOOLS_CATALOGUE: ToolMetadata[] = [
  {
    id: 'get-weather',
    name: 'Weather Forecaster',
    description: 'Fetch current weather observations and forecasts by city name with Celsius/Fahrenheit support.',
    category: 'Weather',
    icon: 'CloudSun',
    parameters: [
      { name: 'location', type: 'string', description: 'City name or coordinates', required: true, defaultValue: 'Tokyo' },
    ],
    sampleInput: { location: 'Tokyo' },
    requiresCredentials: false,
  },
  {
    id: 'exa-search',
    name: 'Exa Neural Search',
    description: 'Perform neural and semantic web searches using Exa AI and retrieve structured text excerpts.',
    category: 'Web Search',
    icon: 'Search',
    parameters: [
      { name: 'query', type: 'string', description: 'Search query', required: true },
      { name: 'numResults', type: 'number', description: 'Max results to return (1-20)', required: false, defaultValue: 5 },
      { name: 'type', type: 'enum', description: 'Search algorithm', required: false, options: ['neural', 'keyword', 'auto'], defaultValue: 'auto' },
    ],
    sampleInput: { query: 'Next.js 15 app router best practices', numResults: 3, type: 'auto' },
    requiresCredentials: true,
    credentialKey: 'EXA_API_KEY',
  },
  {
    id: 'browser-read-url',
    name: 'Web Page Reader',
    description: 'Fetch, clean, and extract text and metadata from any public URL without running full browser instances.',
    category: 'Browser Automation',
    icon: 'Globe',
    parameters: [
      { name: 'url', type: 'string', description: 'The URL to read', required: true },
      { name: 'maxChars', type: 'number', description: 'Max text characters', required: false, defaultValue: 5000 },
    ],
    sampleInput: { url: 'https://example.com', maxChars: 3000 },
    requiresCredentials: false,
  },
  {
    id: 'browser-web-search',
    name: 'DuckDuckGo Web Search',
    description: 'Free anonymous web search powered by DuckDuckGo returning search snippets and URLs.',
    category: 'Web Search',
    icon: 'Search',
    parameters: [
      { name: 'query', type: 'string', description: 'Search query', required: true },
      { name: 'maxResults', type: 'number', description: 'Max results (1-10)', required: false, defaultValue: 5 },
    ],
    sampleInput: { query: 'TypeScript AI agents', maxResults: 5 },
    requiresCredentials: false,
  },
  {
    id: 'execute-sql',
    name: 'SQL Database Tool',
    description: 'Execute parameterized read queries against PostgreSQL or MySQL databases to query analytics and data tables.',
    category: 'Database',
    icon: 'Database',
    parameters: [
      { name: 'query', type: 'string', description: 'Parameterized SQL query', required: true },
    ],
    sampleInput: { query: 'SELECT 1 AS status, NOW() AS execution_time;' },
    requiresCredentials: true,
    credentialKey: 'DATABASE_URL',
  },
  {
    id: 'csv-parser',
    name: 'CSV Tabular Parser',
    description: 'Parse, filter, inspect, and summarize CSV tabular data with custom delimiters.',
    category: 'Productivity & Sheets',
    icon: 'FileSpreadsheet',
    parameters: [
      { name: 'csvContent', type: 'string', description: 'Raw CSV text content', required: true },
      { name: 'delimiter', type: 'string', description: 'Delimiter character', required: false, defaultValue: ',' },
    ],
    sampleInput: { csvContent: 'id,product,price\n1,Pro Plan,49\n2,Enterprise,299', delimiter: ',' },
    requiresCredentials: false,
  },
  {
    id: 'read-sheet',
    name: 'Google Sheets Assistant',
    description: 'Read rows and column data from Google Sheets spreadsheets via the Google Sheets API.',
    category: 'Productivity & Sheets',
    icon: 'FileSpreadsheet',
    parameters: [
      { name: 'spreadsheetId', type: 'string', description: 'Google Spreadsheet document ID', required: true },
      { name: 'range', type: 'string', description: 'A1 cell range notation', required: true },
    ],
    sampleInput: { spreadsheetId: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms', range: 'Sheet1!A1:D10' },
    requiresCredentials: true,
    credentialKey: 'GOOGLE_SHEETS_KEY',
  },
  {
    id: 'github-get-branches',
    name: 'GitHub Branches Explorer',
    description: 'Fetch all branches of a GitHub repository with commit SHAs and protection status.',
    category: 'Code & Repositories',
    icon: 'GitBranch',
    parameters: [
      { name: 'owner', type: 'string', description: 'Repository owner or organization name', required: true },
      { name: 'repo', type: 'string', description: 'Repository name', required: true },
    ],
    sampleInput: { owner: 'octocat', repo: 'Hello-World' },
    requiresCredentials: false,
    credentialKey: 'GITHUB_TOKEN',
  },
  {
    id: 'github-get-repo-details',
    name: 'GitHub Repository Auditor',
    description: 'Fetch GitHub repository metadata including stars, forks, open issues, default branch, language, and topics.',
    category: 'Code & Repositories',
    icon: 'Github',
    parameters: [
      { name: 'owner', type: 'string', description: 'Repository owner or organization name', required: true },
      { name: 'repo', type: 'string', description: 'Repository name', required: true },
    ],
    sampleInput: { owner: 'octocat', repo: 'Hello-World' },
    requiresCredentials: false,
    credentialKey: 'GITHUB_TOKEN',
  },
  {
    id: 'github-list-prs',
    name: 'GitHub Pull Requests Explorer',
    description: 'List pull requests for a GitHub repository by state (open, closed, all).',
    category: 'Code & Repositories',
    icon: 'GitPullRequest',
    parameters: [
      { name: 'owner', type: 'string', description: 'Repository owner or organization name', required: true },
      { name: 'repo', type: 'string', description: 'Repository name', required: true },
      { name: 'state', type: 'enum', description: 'Pull request state', required: false, options: ['open', 'closed', 'all'], defaultValue: 'open' },
    ],
    sampleInput: { owner: 'octocat', repo: 'Hello-World', state: 'open' },
    requiresCredentials: false,
    credentialKey: 'GITHUB_TOKEN',
  },
  {
    id: 'github-get-pr-diff',
    name: 'GitHub PR Auditor',
    description: 'Fetch Pull Request diffs, commit changes, and modified files from GitHub repositories.',
    category: 'Code & Repositories',
    icon: 'Github',
    parameters: [
      { name: 'owner', type: 'string', description: 'Repository owner or organization', required: true },
      { name: 'repo', type: 'string', description: 'Repository name', required: true },
      { name: 'prNumber', type: 'number', description: 'Pull Request number', required: true },
    ],
    sampleInput: { owner: 'octocat', repo: 'Hello-World', prNumber: 1 },
    requiresCredentials: true,
    credentialKey: 'GITHUB_TOKEN',
  },
  {
    id: 'slack-send-message',
    name: 'Slack Message Dispatcher',
    category: 'Communication',
    icon: 'MessageSquare',
    description: 'Post structured notifications, alerts, and workflow updates directly to Slack channels.',
    parameters: [
      { name: 'channel', type: 'string', description: 'Target channel name or ID', required: true },
      { name: 'message', type: 'string', description: 'Message markdown text', required: true },
    ],
    sampleInput: { channel: '#general', message: 'Hello from AWAS Automation Platform!' },
    requiresCredentials: true,
    credentialKey: 'SLACK_BOT_TOKEN',
  },
  {
    id: 'youtube-get-transcript',
    name: 'YouTube Video Analyst',
    category: 'Media & Video',
    icon: 'Video',
    description: 'Extract captions, closed transcripts, and video metadata from YouTube video URLs.',
    parameters: [
      { name: 'videoUrl', type: 'string', description: 'Full YouTube video URL or ID', required: true },
    ],
    sampleInput: { videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
    requiresCredentials: false,
  },
  {
    id: 'pdf-load',
    name: 'PDF Text Extractor',
    category: 'Document Analysis',
    icon: 'FileText',
    description: 'Load a PDF document from a URL and index it for search and Q&A.',
    parameters: [
      { name: 'url', type: 'string', description: 'URL of the PDF document', required: true },
    ],
    sampleInput: { url: 'https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf' },
    requiresCredentials: false,
  },
  {
    id: 'calculator_with_ui',
    name: 'Calculator & Evaluator',
    category: 'Math & Utilities',
    icon: 'Calculator',
    description: 'Perform arithmetic evaluations and mathematical calculations with safe execution.',
    parameters: [
      { name: 'num1', type: 'number', description: 'First operand number', required: true },
      { name: 'num2', type: 'number', description: 'Second operand number', required: true },
      { name: 'operation', type: 'enum', description: 'Operation type', required: true, options: ['add', 'subtract'] },
    ],
    sampleInput: { num1: 42, num2: 58, operation: 'add' },
    requiresCredentials: false,
  },
  {
    id: 'skill-list-tool',
    name: 'Agent Skills Registry',
    category: 'Math & Utilities',
    icon: 'Cpu',
    description: 'Query and discover registered capability skills available to agents in the workspace.',
    parameters: [
      { name: 'filter', type: 'string', description: 'Optional capability keyword filter', required: false },
    ],
    sampleInput: { filter: 'web' },
    requiresCredentials: false,
  },
];

@Injectable()
export class ToolsService {
  private toolsCache: { data: ToolMetadata[]; timestamp: number } | null = null;
  private readonly CACHE_TTL_MS = 10_000;

  constructor(
    private prisma: PrismaService,
    private envVarsService: EnvVarsService,
  ) {}

  private resolveConnectorId(toolId: string): string {
    const id = String(toolId || '').toLowerCase();
    if (id === 'github' || id.startsWith('github-')) return 'github';
    if (id === 'slack' || id.startsWith('slack-')) return 'slack';
    if (
      id === 'google-sheets' ||
      id.startsWith('google-sheets-') ||
      id === 'read-sheet' ||
      id === 'write-sheet'
    ) {
      return 'google-sheets';
    }
    if (id === 'exa' || id.startsWith('exa-')) return 'exa';
    if (id === 'sql' || id.startsWith('sql-') || id === 'execute-sql' || id === 'list-tables') {
      return 'sql';
    }
    return id;
  }

  /**
   * Returns all available tools merged with Mastra live tools or fallback catalog.
   */
  async listTools(category?: string, query?: string): Promise<ToolMetadata[]> {
    const now = Date.now();
    let tools: ToolMetadata[] = [];

    if (this.toolsCache && now - this.toolsCache.timestamp < this.CACHE_TTL_MS) {
      tools = this.toolsCache.data;
    } else {
      try {
        const res = await fetch(`${getMastraBaseUrl()}/api/tools`, {
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(5000),
        });

        if (res.ok) {
          const remoteTools = await res.json();
          if (Array.isArray(remoteTools) && remoteTools.length > 0) {
            tools = remoteTools;
            this.toolsCache = { data: tools, timestamp: now };
          }
        }
      } catch (err: any) {
        console.warn(`[ToolsService] Note connecting to Mastra /api/tools: ${err.message}. Using fallback catalogue.`);
      }

      if (!tools || tools.length === 0) {
        tools = FALLBACK_TOOLS_CATALOGUE;
        this.toolsCache = { data: tools, timestamp: now };
      }
    }

    let filtered = [...tools];
    if (category && category !== 'All') {
      filtered = filtered.filter((t) => t.category.toLowerCase() === category.toLowerCase());
    }
    if (query && query.trim()) {
      const q = query.toLowerCase().trim();
      filtered = filtered.filter(
        (t) =>
          t.name.toLowerCase().includes(q) ||
          t.description.toLowerCase().includes(q) ||
          t.id.toLowerCase().includes(q) ||
          t.category.toLowerCase().includes(q)
      );
    }

    return filtered;
  }

  /**
   * Returns a single tool by its ID.
   */
  async getToolById(toolId: string): Promise<ToolMetadata> {
    const tools = await this.listTools();
    const found = tools.find((t) => t.id === toolId || t.id.toLowerCase() === toolId.toLowerCase());
    if (!found) {
      throw new NotFoundException(`Tool '${toolId}' not found.`);
    }
    return found;
  }

  /**
   * Executes a tool in the interactive sandbox via the Platform Engine.
   * Resolves the connector's saved AES-256-GCM credentials and user workspace EnvVars.
   */
  async executeTool(toolId: string, inputData: any, userId: string): Promise<any> {
    const startTime = Date.now();
    const connectorId = this.resolveConnectorId(toolId);

    let credentials: Record<string, any> = {};
    let envVars: Record<string, string> = {};
    let resolvedInput = inputData ?? {};

    if (userId && userId !== 'anonymous') {
      try {
        const candidateIds = Array.from(new Set([toolId, connectorId]));
        const conns = await this.prisma.toolConnection.findMany({
          where: { userId, toolId: { in: candidateIds } },
        });
        const conn = conns.find((c) => c.toolId === toolId) || conns.find((c) => c.toolId === connectorId);
        if (conn) {
          if (conn.token) {
            const dec = tryDecryptSecret(conn.token);
            if (!dec.unreadable && dec.value) credentials.token = dec.value;
          }
          if (conn.apiKey) {
            const dec = tryDecryptSecret(conn.apiKey);
            if (!dec.unreadable && dec.value) credentials.apiKey = dec.value;
          }
          if (conn.config && typeof conn.config === 'object') {
            const rawCfg = { ...(conn.config as Record<string, any>) };
            if (typeof rawCfg.databaseUrl === 'string' && rawCfg.databaseUrl.trim()) {
              const dec = tryDecryptSecret(rawCfg.databaseUrl);
              if (!dec.unreadable && dec.value) {
                rawCfg.databaseUrl = dec.value;
              } else {
                delete rawCfg.databaseUrl;
              }
            }
            credentials = { ...rawCfg, ...credentials };
          }
        }
      } catch {}

      try {
        envVars = await this.envVarsService.resolveUserEnvMap(userId);
        resolvedInput = this.envVarsService.interpolatePayload(resolvedInput, envVars);
      } catch {}
    }

    try {
      const internalSecret = process.env.INTERNAL_API_SECRET?.trim();
      const res = await fetch(`${getMastraBaseUrl()}/api/tools/${encodeURIComponent(toolId)}/execute`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-user-id': userId,
          ...(internalSecret ? { 'x-internal-secret': internalSecret } : {}),
        },
        body: JSON.stringify({
          inputData: resolvedInput,
          credentials,
          envVars,
        }),
        signal: AbortSignal.timeout(15000),
      });

      const latencyMs = Date.now() - startTime;
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        return {
          success: false,
          toolId,
          error: sanitizePlatformErrorMessage(data?.error || data?.message, res.status),
          latencyMs,
          timestamp: new Date().toISOString(),
        };
      }

      return {
        ...data,
        latencyMs,
      };
    } catch (err: any) {
      const latencyMs = Date.now() - startTime;
      return {
        success: false,
        toolId,
        error: sanitizePlatformErrorMessage(err?.message, 502),
        latencyMs,
        timestamp: new Date().toISOString(),
      };
    }
  }

  /**
   * Lists configured tool connections for the authenticated user.
   */
  async listConnections(userId: string): Promise<any[]> {
    const connections = await this.prisma.toolConnection.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
    });

    return connections.map((c) => {
      const safeDecrypt = (val?: string | null) => {
        if (!val) return '';
        const res = tryDecryptSecret(val);
        return res.unreadable ? '' : res.value;
      };
      const rawToken = safeDecrypt(c.token);
      const rawApiKey = safeDecrypt(c.apiKey);
      const rawConfig = ((c.config as Record<string, any>) || {});
      const { databaseUrl: storedDbUrl, ...safeConfig } = rawConfig;
      const rawDbUrl = safeDecrypt(typeof storedDbUrl === 'string' ? storedDbUrl : '');
      return {
        id: c.toolId,
        dbId: c.id,
        name: c.name || c.toolId,
        type: c.type || 'Agent App',
        status: c.status,
        lastTested: c.lastTested,
        latencyMs: c.latencyMs,
        hasToken: Boolean(rawToken),
        hasApiKey: Boolean(rawApiKey),
        hasDatabaseUrl: Boolean(rawDbUrl),
        tokenMasked: rawToken ? maskSecretValue(rawToken) : null,
        apiKeyMasked: rawApiKey ? maskSecretValue(rawApiKey) : null,
        databaseUrlMasked: rawDbUrl ? maskSecretValue(rawDbUrl) : null,
        config: safeConfig,
        updatedAt: c.updatedAt,
      };
    });
  }

  /**
   * Saves or updates tool connection credentials encrypted via AES-256-GCM.
   */
  async saveConnection(userId: string, toolId: string, dto: SaveToolConnectionDto): Promise<any> {
    const hasNewToken = Boolean(dto.token && !dto.token.includes('••••') && dto.token.trim().length > 0);
    const hasNewApiKey = Boolean(dto.apiKey && !dto.apiKey.includes('••••') && dto.apiKey.trim().length > 0);

    const tokenEncrypted = hasNewToken ? encryptSecret(dto.token!.trim()) : undefined;
    const apiKeyEncrypted = hasNewApiKey ? encryptSecret(dto.apiKey!.trim()) : undefined;

    const existing = await this.prisma.toolConnection.findFirst({
      where: { userId, toolId },
    });

    const mergedConfig: Record<string, any> = {
      ...((existing?.config as Record<string, any>) || {}),
      ...(dto.config || {}),
    };
    const allowLocalMcp =
      process.env.NODE_ENV !== 'production' || process.env.ALLOW_LOCAL_MCP === 'true';
    const candidateHostUrl = (dto.hostUrl || mergedConfig.hostUrl || '').toString().trim();
    if (candidateHostUrl) {
      await assertSafeExternalUrlWithDns(candidateHostUrl, {
        allowLocalhost: allowLocalMcp,
        label: 'Tool host URL',
      });
      mergedConfig.hostUrl = candidateHostUrl;
    }
    const candidateCustomEndpoint = (dto.customEndpoint || mergedConfig.customEndpoint || '').toString().trim();
    if (candidateCustomEndpoint) {
      await assertSafeExternalUrlWithDns(candidateCustomEndpoint, {
        allowLocalhost: allowLocalMcp,
        label: 'Custom endpoint URL',
      });
      mergedConfig.customEndpoint = candidateCustomEndpoint;
    }
    const candidateDbUrl = (dto.databaseUrl || dto.config?.databaseUrl || '').toString().trim();
    if (candidateDbUrl && !candidateDbUrl.includes('••••')) {
      mergedConfig.databaseUrl = encryptSecret(candidateDbUrl);
    } else if (existing?.config && (existing.config as any).databaseUrl) {
      mergedConfig.databaseUrl = (existing.config as any).databaseUrl;
    }

    const hasEndpoint = Boolean(mergedConfig.hostUrl || mergedConfig.customEndpoint || mergedConfig.databaseUrl);
    const isNowConfigured = Boolean(
      hasNewToken ||
      hasNewApiKey ||
      hasEndpoint ||
      (existing && (existing.token || existing.apiKey)) ||
      dto.status === 'Configured' ||
      dto.status === 'Active'
    );

    const saved = await this.prisma.toolConnection.upsert({
      where: {
        userId_toolId: { userId, toolId },
      },
      create: {
        userId,
        toolId,
        name: dto.name || toolId,
        type: dto.type || 'Agent App',
        token: tokenEncrypted,
        apiKey: apiKeyEncrypted,
        config: mergedConfig,
        status: isNowConfigured ? 'Configured' : (dto.status || 'Not Configured'),
      },
      update: {
        ...(dto.name ? { name: dto.name } : {}),
        ...(dto.type ? { type: dto.type } : {}),
        ...(tokenEncrypted ? { token: tokenEncrypted } : {}),
        ...(apiKeyEncrypted ? { apiKey: apiKeyEncrypted } : {}),
        config: mergedConfig,
        status: isNowConfigured ? 'Configured' : (dto.status || 'Not Configured'),
      },
    });

    return {
      success: true,
      message: `Connection for '${toolId}' saved successfully.`,
      connection: {
        id: saved.toolId,
        status: saved.status,
        updatedAt: saved.updatedAt,
      },
    };
  }

  /**
   * Disconnects / removes tool connection credentials.
   */
  async deleteConnection(userId: string, toolId: string): Promise<any> {
    try {
      await this.prisma.toolConnection.delete({
        where: {
          userId_toolId: { userId, toolId },
        },
      });
      return { success: true, message: `Connection for '${toolId}' disconnected.` };
    } catch {
      return { success: true, message: `Connection for '${toolId}' not found or already removed.` };
    }
  }

  /**
   * Tests real outbound connectivity for a tool connector. Never fakes success.
   */
  async testConnection(userId: string, toolId: string, dto: TestToolConnectionDto): Promise<any> {
    const startTime = Date.now();

    let token = dto.token && !dto.token.includes('••••') && dto.token.trim().length > 0 ? dto.token.trim() : undefined;
    let apiKey = dto.apiKey && !dto.apiKey.includes('••••') && dto.apiKey.trim().length > 0 ? dto.apiKey.trim() : undefined;
    let config: Record<string, any> = { ...(dto.config || {}) };
    if (dto.hostUrl) config.hostUrl = dto.hostUrl.trim();
    if (dto.customEndpoint) config.customEndpoint = dto.customEndpoint.trim();
    if (dto.databaseUrl && !dto.databaseUrl.includes('••••')) config.databaseUrl = dto.databaseUrl.trim();

    const savedConn = await this.prisma.toolConnection.findFirst({
      where: { userId, toolId },
    });
    let savedCredentialUnreadable = false;
    if (savedConn) {
      if (!token && savedConn.token) {
        const dec = tryDecryptSecret(savedConn.token);
        if (dec.unreadable) savedCredentialUnreadable = true;
        else if (dec.value) token = dec.value;
      }
      if (!apiKey && savedConn.apiKey) {
        const dec = tryDecryptSecret(savedConn.apiKey);
        if (dec.unreadable) savedCredentialUnreadable = true;
        else if (dec.value) apiKey = dec.value;
      }
      config = { ...((savedConn.config as Record<string, any>) || {}), ...config };
    }

    const connector = this.resolveConnectorId(toolId);
    const endpoint = config.hostUrl || config.customEndpoint || '';
    const secret = token || apiKey || config.databaseUrl || '';

    const fail = async (message: string) => {
      const latencyMs = Date.now() - startTime;
      if (savedConn) {
        await this.prisma.toolConnection
          .updateMany({
            where: { userId, toolId },
            data: { status: 'Error', lastTested: new Date(), latencyMs },
          })
          .catch(() => {});
      }
      return {
        success: false,
        toolId,
        status: 'Error',
        latencyMs,
        message,
        timestamp: new Date().toISOString(),
      };
    };

    if (savedCredentialUnreadable && !secret) {
      return fail(
        'Saved credentials could not be decrypted by the Secure Vault. Verify your vault key configuration or re-enter your credentials.',
      );
    }

    try {
      let successMessage = '';

      if (connector === 'github') {
        if (!secret) return fail('No GitHub Personal Access Token provided.');
        const ghRes = await fetch('https://api.github.com/user', {
          headers: {
            Authorization: `Bearer ${secret}`,
            'User-Agent': 'AWAS-App/1.0',
            Accept: 'application/vnd.github.v3+json',
          },
          signal: AbortSignal.timeout(5000),
        });
        if (!ghRes.ok) {
          return fail(`GitHub verification failed (HTTP ${ghRes.status}): invalid or expired token.`);
        }
        const ghUser = (await ghRes.json()) as { login?: string; name?: string };
        successMessage = `Authenticated as GitHub user @${ghUser.login || 'unknown'}${ghUser.name ? ` (${ghUser.name})` : ''}.`;
      } else if (connector === 'slack') {
        if (!secret) return fail('No Slack Bot User OAuth Token provided.');
        const slackRes = await fetch('https://slack.com/api/auth.test', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secret}`,
            'Content-Type': 'application/json',
          },
          signal: AbortSignal.timeout(5000),
        });
        if (!slackRes.ok) {
          return fail(`Slack API unreachable (HTTP ${slackRes.status}).`);
        }
        const slackData = (await slackRes.json()) as { ok?: boolean; team?: string; user?: string; error?: string };
        if (!slackData.ok) {
          return fail(`Slack verification failed: ${slackData.error || 'invalid_auth'}.`);
        }
        successMessage = `Connected to Slack workspace '${slackData.team}' as '${slackData.user}'.`;
      } else if (connector === 'exa') {
        if (!secret) return fail('No Exa API key provided.');
        const exaRes = await fetch('https://api.exa.ai/search', {
          method: 'POST',
          headers: {
            'x-api-key': secret,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ query: 'ping', numResults: 1 }),
          signal: AbortSignal.timeout(6000),
        });
        if (!exaRes.ok) {
          return fail(`Exa verification failed (HTTP ${exaRes.status}): check your API key.`);
        }
        successMessage = 'Exa Neural Search API key verified.';
      } else if (connector === 'google-sheets') {
        if (!secret) return fail('No Google API key or OAuth token provided.');
        if (secret.startsWith('ya29.')) {
          const infoRes = await fetch(
            `https://www.googleapis.com/oauth2/v1/tokeninfo?access_token=${encodeURIComponent(secret)}`,
            { signal: AbortSignal.timeout(5000) },
          );
          if (!infoRes.ok) {
            return fail(`Google OAuth token verification failed (HTTP ${infoRes.status}).`);
          }
          successMessage = 'Google OAuth access token verified.';
        } else {
          // Validate API key against Sheets API: invalid key returns 400 API_KEY_INVALID; valid key returns 404/403 on probe ID
          const probeId = config.spreadsheetId?.trim() || '00000000000000000000000000000000000000000000';
          const sheetsRes = await fetch(
            `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(probeId)}?fields=properties.title&key=${encodeURIComponent(secret)}`,
            { signal: AbortSignal.timeout(5000) },
          );
          if (sheetsRes.ok) {
            const sheetData = (await sheetsRes.json()) as { properties?: { title?: string } };
            successMessage = `Verified Google Sheets API key${sheetData.properties?.title ? ` (Spreadsheet: ${sheetData.properties.title})` : ''}.`;
          } else {
            const errBody = await sheetsRes.text().catch(() => '');
            if (sheetsRes.status === 400 && errBody.includes('API_KEY_INVALID')) {
              return fail('Google Sheets API key is invalid (API_KEY_INVALID).');
            }
            if (sheetsRes.status === 401) {
              return fail('Google Sheets authentication failed (HTTP 401).');
            }
            if (sheetsRes.status === 404 && !config.spreadsheetId?.trim()) {
              successMessage = 'Google Sheets API key accepted by Google APIs.';
            } else {
              return fail(`Google Sheets check failed (HTTP ${sheetsRes.status}): unable to access spreadsheet.`);
            }
          }
        }
      } else if (connector === 'sql') {
        const rawStoredDbUrl = config.databaseUrl || secret;
        let dbUrlStr = '';
        if (rawStoredDbUrl) {
          const dec = tryDecryptSecret(String(rawStoredDbUrl));
          if (dec.unreadable) {
            return fail(
              'Saved database connection URL could not be decrypted by the Secure Vault. Verify your vault key configuration or re-enter it.',
            );
          }
          dbUrlStr = dec.value;
        }
        if (!dbUrlStr) return fail('No database connection URL provided.');
        let parsed: URL;
        try {
          parsed = new URL(dbUrlStr);
        } catch {
          return fail('Invalid database connection URL format.');
        }
        const proto = parsed.protocol.replace(':', '').toLowerCase();
        const allowed = ['postgres', 'postgresql', 'mysql', 'mongodb', 'mongodb+srv', 'mssql'];
        if (!allowed.includes(proto)) {
          return fail(`Unsupported database protocol '${proto}'. Use postgresql://, mysql://, or mongodb://.`);
        }
        try {
          await assertSafeHostWithDns(parsed.hostname, {
            allowLocalhost:
              process.env.NODE_ENV !== 'production' || process.env.ALLOW_LOCAL_MCP === 'true',
            label: 'Database host',
          });
        } catch (hostErr: any) {
          return fail(hostErr?.message || 'Restricted database host.');
        }
        if (proto === 'mongodb+srv') {
          await dns.resolveSrv(`_mongodb._tcp.${parsed.hostname}`);
          successMessage = `Database SRV host '${parsed.hostname}' resolved successfully.`;
        } else {
          const defaultPorts: Record<string, number> = {
            postgres: 5432,
            postgresql: 5432,
            mysql: 3306,
            mongodb: 27017,
            mssql: 1433,
          };
          const port = parsed.port ? parseInt(parsed.port, 10) : defaultPorts[proto];
          await this.verifyTcpReachable(parsed.hostname, port, 4000);
          successMessage = `Database host '${parsed.hostname}:${port}' is reachable.`;
        }
      } else if (connector === 'custom-mcp' || toolId.toLowerCase().includes('mcp') || endpoint) {
        if (!endpoint) return fail('No MCP endpoint URL provided.');
        let parsedUrl: URL;
        try {
          parsedUrl = await assertSafeExternalUrlWithDns(endpoint, {
            allowLocalhost:
              process.env.NODE_ENV !== 'production' || process.env.ALLOW_LOCAL_MCP === 'true',
            label: 'MCP endpoint URL',
          });
        } catch (urlErr: any) {
          return fail(urlErr?.message || 'Invalid or restricted MCP endpoint URL.');
        }
        const headers: Record<string, string> = {};
        if (secret) headers['Authorization'] = `Bearer ${secret}`;

        // Perform a real Mastra MCPClient handshake + tool discovery first
        let discoveredTools: Array<{ id: string; name: string; description: string }> | null = null;
        try {
          const internalHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
          const internalSecret = process.env.INTERNAL_API_SECRET?.trim();
          if (internalSecret) internalHeaders['x-internal-secret'] = internalSecret;

          const discoverRes = await fetch(`${getMastraBaseUrl()}/api/mcp/discover`, {
            method: 'POST',
            headers: internalHeaders,
            body: JSON.stringify({
              name: savedConn?.name || toolId,
              url: parsedUrl.toString(),
              ...(Object.keys(headers).length > 0 ? { headers } : {}),
            }),
            signal: AbortSignal.timeout(15_000),
          });
          const discoverJson = await discoverRes.json().catch(() => null);
          if (discoverRes.ok && discoverJson?.success) {
            const toolsList: Array<{ id: string; name: string; description: string }> =
              Array.isArray(discoverJson.tools) ? discoverJson.tools : [];
            discoveredTools = toolsList;
            successMessage = `MCP handshake succeeded — discovered ${toolsList.length} tool${toolsList.length === 1 ? '' : 's'}.`;
            if (savedConn) {
              const prevCfg = ((savedConn.config as Record<string, any>) || {});
              await this.prisma.toolConnection
                .updateMany({
                  where: { userId, toolId },
                  data: {
                    config: {
                      ...prevCfg,
                      toolCount: toolsList.length,
                      discoveredTools: toolsList.slice(0, 50),
                    },
                  },
                })
                .catch(() => {});
            }
          } else if (discoverJson?.error) {
            return fail(discoverJson.error);
          }
        } catch {
          // Fall back to direct HTTP reachability check if Mastra engine is unreachable
        }

        if (discoveredTools === null) {
          const mcpRes = await fetch(parsedUrl.toString(), {
            method: 'GET',
            headers: { Accept: 'application/json, text/event-stream', ...headers },
            redirect: 'error',
            signal: AbortSignal.timeout(4500),
          });
          if (mcpRes.status === 401 || mcpRes.status === 403) {
            return fail(`MCP server rejected credentials (HTTP ${mcpRes.status}).`);
          }
          if (mcpRes.status >= 500) {
            return fail(`MCP server returned server error (HTTP ${mcpRes.status}).`);
          }
          successMessage = `MCP endpoint reachable (HTTP ${mcpRes.status}).`;
        }
      } else {
        return fail(`Live verification is not supported for connector '${toolId}'.`);
      }

      const latencyMs = Date.now() - startTime;
      if (savedConn) {
        await this.prisma.toolConnection
          .updateMany({
            where: { userId, toolId },
            data: { status: 'Active', lastTested: new Date(), latencyMs },
          })
          .catch(() => {});
      }

      return {
        success: true,
        toolId,
        status: 'Active',
        latencyMs,
        message: `${successMessage} (${latencyMs}ms)`,
        timestamp: new Date().toISOString(),
      };
    } catch (err: any) {
      return fail(sanitizePlatformErrorMessage(err?.message, 502));
    }
  }

  private verifyTcpReachable(host: string, port: number, timeoutMs = 4000): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`Connection timed out reaching ${host}:${port}`));
      }, timeoutMs);

      socket.once('connect', () => {
        clearTimeout(timer);
        socket.end();
        resolve();
      });

      socket.once('error', (err) => {
        clearTimeout(timer);
        socket.destroy();
        reject(new Error(`Unable to reach ${host}:${port}: ${err.message}`));
      });
    });
  }
}
