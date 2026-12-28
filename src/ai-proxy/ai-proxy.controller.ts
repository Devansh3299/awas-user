import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Param,
  Req,
  Res,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import { AiProxyService } from './ai-proxy.service';
import { upgradeInteractiveHtmlDocument } from './generated-document-template';
import { OptionalJwtAuthGuard } from '../auth/optional-jwt-auth.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { sanitizePlatformErrorMessage } from '../core/filters/all-exceptions.filter';
import type { Request, Response } from 'express';
import { Readable } from 'stream';

function extractTokensFromSseChunk(textChunk: string): {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
} {
  const result: { promptTokens?: number; completionTokens?: number; totalTokens?: number } = {};
  const promptMatch = textChunk.match(/"(?:promptTokens|inputTokens)"\s*:\s*(\d+)/);
  if (promptMatch) result.promptTokens = Number(promptMatch[1]);
  const completionMatch = textChunk.match(/"(?:completionTokens|outputTokens)"\s*:\s*(\d+)/);
  if (completionMatch) result.completionTokens = Number(completionMatch[1]);
  const totalMatch = textChunk.match(/"totalTokens"\s*:\s*(\d+)/);
  if (totalMatch) result.totalTokens = Number(totalMatch[1]);
  return result;
}

@Controller('ai')
export class AiProxyController {
  constructor(private readonly aiProxyService: AiProxyService) { }

  // ── Agents Runtime & Repository Scoping ────────────────────────────────────

  @UseGuards(JwtAuthGuard)
  @Get('agents')
  async listAgents(@Req() req: Request, @Res() res: Response) {
    const forceRefresh = req.query?.refresh === 'true' || req.query?.refresh === '1';
    const userId = String((req.user as any).id);
    const agents = await this.aiProxyService.listScopedAgents(userId, forceRefresh);
    res.status(200).json(agents);
  }

  @UseGuards(JwtAuthGuard)
  @Get('studio-chat')
  async studioChat(@Req() req: Request, @Res() res: Response) {
    const userId = String((req.user as any).id);
    const agents = await this.aiProxyService.listStudioChatAgents(userId);
    res.status(200).json(agents);
  }

  @UseGuards(JwtAuthGuard)
  @Get('agents/providers')
  async getAgentProviders(@Req() req: Request, @Res() res: Response) {
    const engineResponse = await this.aiProxyService.proxyRequest(req, '/api/agents/providers');
    res.status(engineResponse.status).json(engineResponse.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('agents/:id')
  async getAgentById(
    @Param('id') agentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const engineResponse = await this.aiProxyService.getAgentDetails(req, agentId);
    res.status(engineResponse.status).json(engineResponse.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('agents/:id/clone')
  async cloneAgent(
    @Param('id') agentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const engineResponse = await this.aiProxyService.cloneAgentForUser(req, agentId);
    res.status(engineResponse.status).json(engineResponse.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('agents/:id/model')
  async updateAgentModel(
    @Param('id') agentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentOwnership(req, agentId);
    const engineResponse = await this.aiProxyService.proxyRequest(
      req,
      `/api/agents/${encodeURIComponent(agentId)}/model`,
      { invalidateAgents: true },
    );
    res.status(engineResponse.status).json(engineResponse.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('agents/:id/model/reset')
  async resetAgentModel(
    @Param('id') agentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentOwnership(req, agentId);
    const engineResponse = await this.aiProxyService.proxyRequest(
      req,
      `/api/agents/${encodeURIComponent(agentId)}/model/reset`,
      { invalidateAgents: true },
    );
    res.status(engineResponse.status).json(engineResponse.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('agents/:id/instructions/enhance')
  async enhanceAgentInstructions(
    @Param('id') agentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentOwnership(req, agentId);
    const engineResponse = await this.aiProxyService.proxyRequest(
      req,
      `/api/agents/${encodeURIComponent(agentId)}/instructions/enhance`,
    );
    res.status(engineResponse.status).json(engineResponse.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('agents/:id/runs/:runId/abort')
  async abortAgentRun(
    @Param('id') agentId: string,
    @Param('runId') runId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentAccess(req, agentId);
    const engineResponse = await this.aiProxyService.proxyRequest(
      req,
      `/api/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}/abort`,
    );
    res.status(engineResponse.status).json(engineResponse.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('agents/:id/suspended-runs')
  async getSuspendedRuns(
    @Param('id') agentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentAccess(req, agentId);
    const userId = String((req.user as any).id);
    const engineResponse = await this.aiProxyService.proxyRequest(
      req,
      `/api/agents/${encodeURIComponent(agentId)}/suspended-runs?resourceId=${encodeURIComponent(userId)}`,
      { preserveQuery: false },
    );
    if (engineResponse.status >= 200 && engineResponse.status < 300 && engineResponse.data) {
      const belongs = (r: any) =>
        String(r?.resourceId || r?.userId || r?.metadata?.userId || '') === userId;
      if (Array.isArray(engineResponse.data)) {
        engineResponse.data = engineResponse.data.filter(belongs);
      } else if (Array.isArray(engineResponse.data.runs)) {
        engineResponse.data.runs = engineResponse.data.runs.filter(belongs);
      }
    }
    res.status(engineResponse.status).json(engineResponse.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('agents/:id/tools/:toolId/execute')
  async executeAgentTool(
    @Param('id') agentId: string,
    @Param('toolId') toolId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentAccess(req, agentId);
    const engineResponse = await this.aiProxyService.proxyRequest(
      req,
      `/api/agents/${encodeURIComponent(agentId)}/tools/${encodeURIComponent(toolId)}/execute`,
      { injectRequestContext: true },
    );
    res.status(engineResponse.status).json(engineResponse.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('agents/:id/approve-tool-call')
  async approveToolCall(
    @Param('id') agentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentAccess(req, agentId);
    const engineResponse = await this.aiProxyService.proxyRequest(
      req,
      `/api/agents/${encodeURIComponent(agentId)}/approve-tool-call`,
    );
    res.status(engineResponse.status).json(engineResponse.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('agents/:id/decline-tool-call')
  async declineToolCall(
    @Param('id') agentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentAccess(req, agentId);
    const engineResponse = await this.aiProxyService.proxyRequest(
      req,
      `/api/agents/${encodeURIComponent(agentId)}/decline-tool-call`,
    );
    res.status(engineResponse.status).json(engineResponse.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('mcp/servers')
  async listMcpServers(@Req() req: Request, @Res() res: Response) {
    const userId = String((req.user as any).id);
    const data = await this.aiProxyService.listMcpServersForUser(userId);
    res.status(200).json(data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('mcp/discover')
  @HttpCode(HttpStatus.OK)
  async discoverMcpServer(@Req() req: Request, @Res() res: Response) {
    const userId = String((req.user as any).id);
    const data = await this.aiProxyService.discoverMcpServer(userId, req.body ?? {});
    res.status(data?.success === false ? 400 : 200).json(data);
  }

  // ── Chat / Run Streaming Pipeline ──────────────────────────────────────────

  @UseGuards(JwtAuthGuard, RateLimitGuard)
  @RateLimit({ windowMs: 60_000, max: 60, keyPrefix: 'ai:agent-exec' })
  @Post('agents/:id/generate')
  @HttpCode(HttpStatus.OK)
  async generate(
    @Param('id') agentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.handleStreamExecution(agentId, req, res);
  }

  @UseGuards(JwtAuthGuard, RateLimitGuard)
  @RateLimit({ windowMs: 60_000, max: 60, keyPrefix: 'ai:agent-exec' })
  @Post('agents/:id/stream')
  @HttpCode(HttpStatus.OK)
  async stream(
    @Param('id') agentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.handleStreamExecution(agentId, req, res);
  }

  private async handleStreamExecution(agentId: string, req: Request, res: Response) {
    const userId = String((req.user as any)?.id || '');
    if (!userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    if ((req.user as any)?.id) {
      const hasBalance = await this.aiProxyService.hasSufficientBalance(userId, 1).catch(() => true);
      if (!hasBalance) {
        res.status(402).json({ error: 'Insufficient token balance' });
        return;
      }
    }

    const abortController = new AbortController();
    let nodeStream: Readable | null = null;

    const cleanup = () => {
      if (!abortController.signal.aborted) {
        abortController.abort();
      }
      if (nodeStream && !nodeStream.destroyed) {
        nodeStream.destroy();
      }
    };
    res.once('close', () => {
      if (!res.writableEnded) {
        cleanup();
      }
    });

    let engineResponse: globalThis.Response;
    try {
      engineResponse = await this.aiProxyService.streamRequest(
        req,
        agentId,
        userId,
        abortController.signal,
      );
    } catch (err: any) {
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
        return;
      }
      throw err;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    if (!engineResponse.ok || !engineResponse.body) {
      let errText = `Agent Runtime error ${engineResponse.status}`;
      try {
        const j = await engineResponse.json();
        errText = j?.error || j?.message || errText;
      } catch { }
      res.write(`data: 3:${JSON.stringify(errText)}\n\n`);
      res.write(`data: d:{"finishReason":"error"}\n\n`);
      res.end();
      return;
    }

    const streamStartedAt = Date.now();
    const contentType = engineResponse.headers.get('content-type') ?? '';
    const requestedProvider = (req.headers['x-provider-id'] as string) || undefined;
    const requestedModel = (req.headers['x-model-id'] as string) || undefined;

    if (contentType.includes('text/event-stream')) {
      let streamPromptTokens = 0;
      let streamCompletionTokens = 0;
      let streamTotalTokens = 0;
      nodeStream = Readable.fromWeb(engineResponse.body as any);
      nodeStream.on('data', (chunk) => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(chunk);
        }
        try {
          const parsed = extractTokensFromSseChunk(chunk.toString('utf8'));
          if (parsed.promptTokens !== undefined) streamPromptTokens = parsed.promptTokens;
          if (parsed.completionTokens !== undefined) streamCompletionTokens = parsed.completionTokens;
          if (parsed.totalTokens !== undefined) streamTotalTokens = parsed.totalTokens;
        } catch { }
      });
      nodeStream.on('end', async () => {
        if (!res.writableEnded) res.end();
        if ((req.user as any)?.id) {
          try {
            const total =
              streamTotalTokens > 0
                ? streamTotalTokens
                : streamPromptTokens + streamCompletionTokens;
            await this.aiProxyService.deductTokens(userId);
            await this.aiProxyService.recordUsage({
              userId,
              entityType: 'agent',
              entityId: agentId,
              provider: requestedProvider,
              modelId: requestedModel,
              promptTokens: streamPromptTokens,
              completionTokens: streamCompletionTokens,
              totalTokens: total,
              latencyMs: Date.now() - streamStartedAt,
              status: 'Success',
            });
          } catch { }
        }
      });
      nodeStream.on('error', (err) => {
        console.error('[AiProxy] stream error:', err.message);
        const safeErr = sanitizePlatformErrorMessage(err.message, 502);
        try {
          res.write(`data: 3:${JSON.stringify(safeErr)}\n\n`);
          res.write(`data: d:{"finishReason":"error"}\n\n`);
        } catch { }
        res.end();
      });
    } else {
      let json: any = {};
      try {
        json = await engineResponse.json();
      } catch { }

      const text: string =
        json?.text ||
        json?.content?.[0]?.text ||
        json?.steps?.[0]?.text ||
        json?.message ||
        '';
      const usage = json?.usage || json?.totalUsage || null;

      if (text) {
        const words = text.match(/\S+\s*/g) ?? [text];
        for (const word of words) {
          res.write(`data: 0:${JSON.stringify(word)}\n\n`);
        }
      }

      if (usage) {
        const usagePayload = {
          finishReason: json?.finishReason ?? 'stop',
          usage: {
            promptTokens: usage.inputTokens ?? usage.promptTokens ?? 0,
            completionTokens: usage.outputTokens ?? usage.completionTokens ?? 0,
          },
        };
        res.write(`data: e:${JSON.stringify(usagePayload)}\n\n`);
      }

      res.write(`data: d:${JSON.stringify({ finishReason: json?.finishReason ?? 'stop' })}\n\n`);
      res.end();
      if ((req.user as any)?.id) {
        try {
          const pTokens = usage?.inputTokens ?? usage?.promptTokens ?? 0;
          const cTokens = usage?.outputTokens ?? usage?.completionTokens ?? 0;
          await this.aiProxyService.deductTokens(userId);
          await this.aiProxyService.recordUsage({
            userId,
            entityType: 'agent',
            entityId: agentId,
            provider: requestedProvider,
            modelId: requestedModel,
            promptTokens: pTokens,
            completionTokens: cTokens,
            totalTokens: usage?.totalTokens ?? pTokens + cTokens,
            latencyMs: Date.now() - streamStartedAt,
            status: 'Success',
          });
        } catch { }
      }
    }
  }

  // ── Stored Agents & Versions (CRUD + Editor APIs — Strictly Owner-Enforced) ─

  @UseGuards(JwtAuthGuard)
  @Get('stored/agents')
  async listStoredAgents(@Req() req: Request, @Res() res: Response) {
    const userId = String((req.user as any).id);
    const agents = await this.aiProxyService.listScopedAgents(userId);
    res.status(200).json({ agents });
  }

  @UseGuards(JwtAuthGuard)
  @Post('stored/agents')
  async createStoredAgent(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.createStoredAgentForUser(req);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('stored/agents/preview-instructions')
  async previewStoredAgentInstructions(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyRequest(req, '/api/stored/agents/preview-instructions');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('stored/agents/:storedAgentId')
  async getStoredAgent(
    @Param('storedAgentId') id: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentAccess(req, id);
    const r = await this.aiProxyService.proxyRequest(req, `/api/stored/agents/${encodeURIComponent(id)}`);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('stored/agents/:storedAgentId')
  async updateStoredAgent(
    @Param('storedAgentId') id: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.updateStoredAgentForUser(req, id);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('stored/agents/:storedAgentId')
  async deleteStoredAgent(
    @Param('storedAgentId') id: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.deleteStoredAgentForUser(req, id);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('stored/agents/:storedAgentId/export')
  async exportStoredAgent(
    @Param('storedAgentId') id: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentAccess(req, id);
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/stored/agents/${encodeURIComponent(id)}/export`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('stored/agents/:agentId/versions')
  async listAgentVersions(
    @Param('agentId') agentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentAccess(req, agentId);
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/stored/agents/${encodeURIComponent(agentId)}/versions`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('stored/agents/:agentId/versions')
  async createAgentVersion(
    @Param('agentId') agentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentOwnership(req, agentId);
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/stored/agents/${encodeURIComponent(agentId)}/versions`,
      { invalidateAgents: true },
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('stored/agents/:agentId/versions/compare')
  async compareAgentVersions(
    @Param('agentId') agentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentAccess(req, agentId);
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/stored/agents/${encodeURIComponent(agentId)}/versions/compare`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('stored/agents/:agentId/versions/:versionId')
  async getAgentVersion(
    @Param('agentId') agentId: string,
    @Param('versionId') versionId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentAccess(req, agentId);
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/stored/agents/${encodeURIComponent(agentId)}/versions/${encodeURIComponent(versionId)}`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('stored/agents/:agentId/versions/:versionId/activate')
  async activateAgentVersion(
    @Param('agentId') agentId: string,
    @Param('versionId') versionId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentOwnership(req, agentId);
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/stored/agents/${encodeURIComponent(agentId)}/versions/${encodeURIComponent(versionId)}/activate`,
      { invalidateAgents: true },
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('stored/agents/:agentId/versions/:versionId/restore')
  async restoreAgentVersion(
    @Param('agentId') agentId: string,
    @Param('versionId') versionId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentOwnership(req, agentId);
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/stored/agents/${encodeURIComponent(agentId)}/versions/${encodeURIComponent(versionId)}/restore`,
      { invalidateAgents: true },
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('stored/agents/:agentId/versions/:versionId')
  async deleteAgentVersion(
    @Param('agentId') agentId: string,
    @Param('versionId') versionId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertAgentOwnership(req, agentId);
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/stored/agents/${encodeURIComponent(agentId)}/versions/${encodeURIComponent(versionId)}`,
      { invalidateAgents: true },
    );
    res.status(r.status).json(r.data);
  }

  // ── Workflows (Scoped Runtime, Execution, Control & Stored CRUD) ───────────

  @UseGuards(JwtAuthGuard)
  @Get('workflows')
  async listWorkflows(@Req() req: Request, @Res() res: Response) {
    const forceRefresh = req.query?.refresh === 'true' || req.query?.refresh === '1';
    const userId = String((req.user as any).id);
    const workflows = await this.aiProxyService.listScopedWorkflows(userId, forceRefresh);
    res.status(200).json(workflows);
  }

  @UseGuards(JwtAuthGuard)
  @Get('workflows/run-counts')
  async listWorkflowRunCounts(@Req() req: Request, @Res() res: Response) {
    const userId = String((req.user as any).id);
    const data = await this.aiProxyService.listWorkflowRunCountsScoped(userId);
    res.status(200).json(data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('workflows/:id')
  async getWorkflowById(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.getWorkflowDetails(req, workflowId);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('workflows/:id/clone')
  async cloneWorkflow(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.cloneWorkflowForUser(req, workflowId);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('workflows/:id/runs')
  async listMastraWorkflowRuns(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.listMastraWorkflowRunsScoped(req, workflowId);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('workflows/:id/runs/:runId')
  async getMastraWorkflowRun(
    @Param('id') workflowId: string,
    @Param('runId') runId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.getMastraWorkflowRunScoped(req, workflowId, runId);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('workflows/:id/runs/:runId')
  async deleteMastraWorkflowRun(
    @Param('id') workflowId: string,
    @Param('runId') runId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.deleteMastraWorkflowRunScoped(req, workflowId, runId);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('workflows/:id/create-run')
  async createWorkflowRun(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { record } = await this.aiProxyService.assertWorkflowAccess(req, workflowId);
    const mastraId = record?.mastraWorkflowId || workflowId;
    if (req.body && typeof req.body === 'object') {
      req.body = { ...req.body, resourceId: String((req.user as any).id) };
    } else {
      req.body = { resourceId: String((req.user as any).id) };
    }
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/workflows/${encodeURIComponent(mastraId)}/create-run`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('workflows/:id/start')
  async startWorkflowRun(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { record } = await this.aiProxyService.assertWorkflowAccess(req, workflowId);
    await this.aiProxyService.assertWorkflowRunIfProvided(req, workflowId);
    const mastraId = record?.mastraWorkflowId || workflowId;
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/workflows/${encodeURIComponent(mastraId)}/start`,
      { injectRequestContext: true },
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('workflows/:id/start-async')
  async startWorkflowRunAsync(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { record } = await this.aiProxyService.assertWorkflowAccess(req, workflowId);
    await this.aiProxyService.assertWorkflowRunIfProvided(req, workflowId);
    const mastraId = record?.mastraWorkflowId || workflowId;
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/workflows/${encodeURIComponent(mastraId)}/start-async`,
      { injectRequestContext: true },
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard, RateLimitGuard)
  @RateLimit({ windowMs: 60_000, max: 60, keyPrefix: 'ai:workflow-exec' })
  @Post('workflows/:id/stream')
  @HttpCode(HttpStatus.OK)
  async streamWorkflow(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.handleWorkflowStream(workflowId, 'stream', req, res);
  }

  @UseGuards(JwtAuthGuard)
  @Post('workflows/:id/observe')
  @HttpCode(HttpStatus.OK)
  async observeWorkflow(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertWorkflowRunIfProvided(req, workflowId);
    return this.handleWorkflowStream(workflowId, 'observe', req, res);
  }

  @UseGuards(JwtAuthGuard)
  @Post('workflows/:id/resume')
  async resumeWorkflow(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { record } = await this.aiProxyService.assertWorkflowAccess(req, workflowId);
    await this.aiProxyService.assertWorkflowRunIfProvided(req, workflowId);
    const mastraId = record?.mastraWorkflowId || workflowId;
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/workflows/${encodeURIComponent(mastraId)}/resume`,
      { injectRequestContext: true },
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('workflows/:id/resume-async')
  async resumeWorkflowAsync(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { record } = await this.aiProxyService.assertWorkflowAccess(req, workflowId);
    await this.aiProxyService.assertWorkflowRunIfProvided(req, workflowId);
    const mastraId = record?.mastraWorkflowId || workflowId;
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/workflows/${encodeURIComponent(mastraId)}/resume-async`,
      { injectRequestContext: true },
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('workflows/:id/resume-no-wait')
  async resumeWorkflowNoWait(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { record } = await this.aiProxyService.assertWorkflowAccess(req, workflowId);
    await this.aiProxyService.assertWorkflowRunIfProvided(req, workflowId);
    const mastraId = record?.mastraWorkflowId || workflowId;
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/workflows/${encodeURIComponent(mastraId)}/resume-no-wait`,
      { injectRequestContext: true },
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('workflows/:id/restart')
  async restartWorkflow(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { record } = await this.aiProxyService.assertWorkflowAccess(req, workflowId);
    await this.aiProxyService.assertWorkflowRunIfProvided(req, workflowId);
    const mastraId = record?.mastraWorkflowId || workflowId;
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/workflows/${encodeURIComponent(mastraId)}/restart`,
      { injectRequestContext: true },
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('workflows/:id/restart-async')
  async restartWorkflowAsync(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { record } = await this.aiProxyService.assertWorkflowAccess(req, workflowId);
    await this.aiProxyService.assertWorkflowRunIfProvided(req, workflowId);
    const mastraId = record?.mastraWorkflowId || workflowId;
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/workflows/${encodeURIComponent(mastraId)}/restart-async`,
      { injectRequestContext: true },
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('workflows/:id/time-travel')
  async timeTravelWorkflow(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { record } = await this.aiProxyService.assertWorkflowAccess(req, workflowId);
    await this.aiProxyService.assertWorkflowRunIfProvided(req, workflowId);
    const mastraId = record?.mastraWorkflowId || workflowId;
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/workflows/${encodeURIComponent(mastraId)}/time-travel`,
      { injectRequestContext: true },
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('workflows/:id/time-travel-async')
  async timeTravelWorkflowAsync(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { record } = await this.aiProxyService.assertWorkflowAccess(req, workflowId);
    await this.aiProxyService.assertWorkflowRunIfProvided(req, workflowId);
    const mastraId = record?.mastraWorkflowId || workflowId;
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/workflows/${encodeURIComponent(mastraId)}/time-travel-async`,
      { injectRequestContext: true },
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('workflows/:id/time-travel-stream')
  @HttpCode(HttpStatus.OK)
  async timeTravelWorkflowStream(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiProxyService.assertWorkflowRunIfProvided(req, workflowId);
    return this.handleWorkflowStream(workflowId, 'time-travel-stream', req, res);
  }

  @UseGuards(JwtAuthGuard, RateLimitGuard)
  @RateLimit({ windowMs: 60_000, max: 60, keyPrefix: 'ai:workflow-exec' })
  @Post('workflows/:id/run')
  async runWorkflow(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { record } = await this.aiProxyService.assertWorkflowAccess(req, workflowId);
    const mastraId = record?.mastraWorkflowId || workflowId;
    const userId = String((req.user as any).id);

    if ((req.user as any)?.id) {
      const hasBalance = await this.aiProxyService.hasSufficientBalance(userId, 1).catch(() => true);
      if (!hasBalance) {
        res.status(402).json({ error: 'Insufficient token balance' });
        return;
      }
    }

    const abortController = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded && !abortController.signal.aborted) {
        abortController.abort();
      }
    });

    const requestedMode = (req.headers['x-execution-mode'] as string) || undefined;
    const headerOverrides = {
      providerId: (req.headers['x-provider-id'] as string) || undefined,
      modelId: (req.headers['x-model-id'] as string) || undefined,
      llmBaseUrl: (req.headers['x-llm-base-url'] as string) || undefined,
    };

    const runStartedAt = Date.now();
    try {
      const result: any = await this.aiProxyService.runWorkflow(
        mastraId,
        { ...headerOverrides, ...(req.body && typeof req.body === 'object' ? req.body : {}) },
        userId,
        requestedMode,
        abortController.signal,
      );
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
        return;
      }
      if ((req.user as any)?.id) {
        try {
          await this.aiProxyService.deductTokens(userId);
          await this.aiProxyService.recordUsage({
            userId,
            entityType: 'workflow',
            entityId: mastraId,
            entityName: record?.name || mastraId,
            modelId: headerOverrides.modelId,
            promptTokens: result?.usage?.inputTokens ?? result?.usage?.promptTokens ?? 0,
            completionTokens: result?.usage?.outputTokens ?? result?.usage?.completionTokens ?? 0,
            totalTokens: result?.usage?.totalTokens ?? 0,
            latencyMs: Date.now() - runStartedAt,
            status: 'Success',
          });
        } catch { }
      }

      res.status(200).json(result);
    } catch (err: any) {
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
        return;
      }
      throw err;
    }
  }

  private async handleWorkflowStream(
    workflowId: string,
    subPath: string,
    req: Request,
    res: Response,
  ) {
    const userId = String((req.user as any)?.id || '');
    if (!userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const isAuthedUser = true;
    const shouldMeter = isAuthedUser && subPath !== 'observe';

    if (shouldMeter) {
      const hasBalance = await this.aiProxyService.hasSufficientBalance(userId, 1).catch(() => true);
      if (!hasBalance) {
        res.status(402).json({ error: 'Insufficient token balance' });
        return;
      }
    }

    const abortController = new AbortController();
    let nodeStream: Readable | null = null;
    const streamStartedAt = Date.now();
    const requestedProvider = (req.headers['x-provider-id'] as string) || undefined;
    const requestedModel = (req.headers['x-model-id'] as string) || undefined;

    const cleanup = () => {
      if (!abortController.signal.aborted) {
        abortController.abort();
      }
      if (nodeStream && !nodeStream.destroyed) {
        nodeStream.destroy();
      }
    };
    res.once('close', () => {
      if (!res.writableEnded) {
        cleanup();
      }
    });

    let engineResponse: globalThis.Response;
    try {
      engineResponse = await this.aiProxyService.streamWorkflowRequest(
        req,
        workflowId,
        subPath,
        userId,
        abortController.signal,
      );
    } catch (err: any) {
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
        return;
      }
      throw err;
    }

    if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
      return;
    }

    if (!engineResponse.ok || !engineResponse.body) {
      const errJson = await engineResponse.json().catch(() => ({ error: `HTTP ${engineResponse.status}` }));
      res.status(engineResponse.status || 502).json(errJson);
      return;
    }

    const contentType = engineResponse.headers.get('content-type') || 'text/event-stream; charset=utf-8';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    let streamPromptTokens = 0;
    let streamCompletionTokens = 0;
    let streamTotalTokens = 0;
    let streamFailed = false;

    nodeStream = Readable.fromWeb(engineResponse.body as any);
    const keepaliveTimer = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.write('\n');
        } catch {
          clearInterval(keepaliveTimer);
        }
      } else {
        clearInterval(keepaliveTimer);
      }
    }, 20_000);
    nodeStream.on('data', (chunk) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(chunk);
      }
      try {
        const parsed = extractTokensFromSseChunk(chunk.toString('utf8'));
        if (parsed.promptTokens !== undefined) streamPromptTokens = parsed.promptTokens;
        if (parsed.completionTokens !== undefined) streamCompletionTokens = parsed.completionTokens;
        if (parsed.totalTokens !== undefined) streamTotalTokens = parsed.totalTokens;
      } catch { }
    });
    nodeStream.on('end', async () => {
      clearInterval(keepaliveTimer);
      if (!res.writableEnded) res.end();
      if (shouldMeter && !streamFailed) {
        try {
          const total =
            streamTotalTokens > 0
              ? streamTotalTokens
              : streamPromptTokens + streamCompletionTokens;
          await this.aiProxyService.deductTokens(userId);
          await this.aiProxyService.recordUsage({
            userId,
            entityType: 'workflow',
            entityId: workflowId,
            provider: requestedProvider,
            modelId: requestedModel,
            promptTokens: streamPromptTokens,
            completionTokens: streamCompletionTokens,
            totalTokens: total,
            latencyMs: Date.now() - streamStartedAt,
            status: 'Success',
          });
        } catch { }
      }
    });
    nodeStream.on('error', async () => {
      clearInterval(keepaliveTimer);
      if (!res.writableEnded) res.end();
      if (shouldMeter) {
        try {
          await this.aiProxyService.recordUsage({
            userId,
            entityType: 'workflow',
            entityId: workflowId,
            provider: requestedProvider,
            modelId: requestedModel,
            latencyMs: Date.now() - streamStartedAt,
            status: 'Failed',
          });
        } catch { }
      }
    });
    res.once('close', () => clearInterval(keepaliveTimer));
  }

  // ── Stored / Dynamic Workflows CRUD ────────────────────────────────────────

  @UseGuards(JwtAuthGuard)
  @Get('stored/workflows')
  async listStoredWorkflows(@Req() req: Request, @Res() res: Response) {
    const userId = String((req.user as any).id);
    const workflows = await this.aiProxyService.listScopedWorkflows(userId, false);
    res.status(200).json({ workflows, total: workflows.length });
  }

  @UseGuards(JwtAuthGuard)
  @Post('stored/workflows')
  async upsertStoredWorkflow(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.upsertStoredWorkflowForUser(req);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('stored/workflows/:id')
  async getStoredWorkflow(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.getWorkflowDetails(req, workflowId);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('stored/workflows/:id')
  async deleteStoredWorkflow(
    @Param('id') workflowId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.deleteStoredWorkflowForUser(req, workflowId);
    res.status(r.status).json(r.data);
  }

  // ── Memory & Threads (Strictly User-Scoped) ────────────────────────────────

  @UseGuards(JwtAuthGuard)
  @Get('memory/status')
  async getMemoryStatus(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryScoped(req, '/api/memory/status');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('memory/config')
  async getMemoryConfig(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryScoped(req, '/api/memory/config');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('memory/observational-memory')
  async getObservationalMemory(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryScoped(req, '/api/memory/observational-memory');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('memory/search')
  async searchMemory(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryScoped(req, '/api/memory/search');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('memory/threads')
  async getThreads(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryScoped(req, '/api/memory/threads');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('memory/threads')
  async createThread(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryScoped(req, '/api/memory/threads');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('memory/threads/:id')
  async getThread(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryThreadScoped(
      req,
      id,
      `/api/memory/threads/${encodeURIComponent(id)}`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('memory/threads/:id')
  async updateThread(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryThreadScoped(
      req,
      id,
      `/api/memory/threads/${encodeURIComponent(id)}`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('memory/threads/:id')
  async deleteThread(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryThreadScoped(
      req,
      id,
      `/api/memory/threads/${encodeURIComponent(id)}`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('memory/threads/:id/messages')
  async getMessages(@Param('id') threadId: string, @Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryThreadScoped(
      req,
      threadId,
      `/api/memory/threads/${encodeURIComponent(threadId)}/messages`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('memory/threads/:id/clone')
  async cloneThread(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryThreadScoped(
      req,
      id,
      `/api/memory/threads/${encodeURIComponent(id)}/clone`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('memory/threads/:id/working-memory')
  async getWorkingMemory(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryThreadScoped(
      req,
      id,
      `/api/memory/threads/${encodeURIComponent(id)}/working-memory`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('memory/threads/:id/working-memory')
  async updateWorkingMemory(@Param('id') id: string, @Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryThreadScoped(
      req,
      id,
      `/api/memory/threads/${encodeURIComponent(id)}/working-memory`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('memory/save-messages')
  async saveMessages(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryScoped(req, '/api/memory/save-messages');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('memory/messages/delete')
  async deleteMessages(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyMemoryScoped(req, '/api/memory/messages/delete');
    res.status(r.status).json(r.data);
  }

  // ── Evaluations, Scorers, Datasets & Experiments (Strictly User-Scoped) ────

  @UseGuards(JwtAuthGuard)
  @Get('scores/scorers')
  async listScorers(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyRequest(req, '/api/scores/scorers');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('scores/scorers/:scorerId')
  async getScorer(@Param('scorerId') scorerId: string, @Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyRequest(
      req,
      `/api/scores/scorers/${encodeURIComponent(scorerId)}`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('scores/run/:runId')
  async getScoresByRun(@Param('runId') runId: string, @Req() req: Request, @Res() res: Response) {
    const userId = String((req.user as any).id);
    const r = await this.aiProxyService.getScoresForTraceOrRun(runId, userId);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('scores/scorer/:scorerId')
  async getScoresByScorer(
    @Param('scorerId') scorerId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.listObservabilityScoresScoped(
      req,
      `/api/scores/scorer/${encodeURIComponent(scorerId)}`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('scores/entity/:entityType/:entityId')
  async getScoresByEntity(
    @Param('entityType') entityType: string,
    @Param('entityId') entityId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.listObservabilityScoresScoped(
      req,
      `/api/scores/entity/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('scores')
  async saveScore(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.createScoreScoped(req, '/api/scores');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard, RateLimitGuard)
  @RateLimit({ windowMs: 60_000, max: 30, keyPrefix: 'ai:evaluate' })
  @Post('evaluate')
  @HttpCode(HttpStatus.OK)
  async evaluate(@Req() req: Request, @Res() res: Response) {
    const userId = String((req.user as any).id);
    const result = await this.aiProxyService.evaluateTraceOrAgent(req, req.body, userId);
    res.status(result.status).json(result.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('datasets')
  async listDatasets(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.listDatasetsScoped(req);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('datasets')
  async createDataset(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.createDatasetScoped(req);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('datasets/:datasetId')
  async getDataset(@Param('datasetId') datasetId: string, @Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyDatasetScoped(
      req,
      datasetId,
      `/api/datasets/${encodeURIComponent(datasetId)}`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('datasets/:datasetId')
  async updateDataset(
    @Param('datasetId') datasetId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.proxyDatasetScoped(
      req,
      datasetId,
      `/api/datasets/${encodeURIComponent(datasetId)}`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('datasets/:datasetId')
  async deleteDataset(
    @Param('datasetId') datasetId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.proxyDatasetScoped(
      req,
      datasetId,
      `/api/datasets/${encodeURIComponent(datasetId)}`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('datasets/:datasetId/items')
  async listDatasetItems(
    @Param('datasetId') datasetId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.proxyDatasetScoped(
      req,
      datasetId,
      `/api/datasets/${encodeURIComponent(datasetId)}/items`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('datasets/:datasetId/items')
  async createDatasetItem(
    @Param('datasetId') datasetId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.proxyDatasetScoped(
      req,
      datasetId,
      `/api/datasets/${encodeURIComponent(datasetId)}/items`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('datasets/:datasetId/items/:itemId')
  async deleteDatasetItem(
    @Param('datasetId') datasetId: string,
    @Param('itemId') itemId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.proxyDatasetScoped(
      req,
      datasetId,
      `/api/datasets/${encodeURIComponent(datasetId)}/items/${encodeURIComponent(itemId)}`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('datasets/:datasetId/experiments')
  async listDatasetExperiments(
    @Param('datasetId') datasetId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.proxyDatasetScoped(
      req,
      datasetId,
      `/api/datasets/${encodeURIComponent(datasetId)}/experiments`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('datasets/:datasetId/experiments')
  async createDatasetExperiment(
    @Param('datasetId') datasetId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.proxyDatasetScoped(
      req,
      datasetId,
      `/api/datasets/${encodeURIComponent(datasetId)}/experiments`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('datasets/:datasetId/experiments/:experimentId/results')
  async getDatasetExperimentResults(
    @Param('datasetId') datasetId: string,
    @Param('experimentId') experimentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.proxyDatasetScoped(
      req,
      datasetId,
      `/api/datasets/${encodeURIComponent(datasetId)}/experiments/${encodeURIComponent(experimentId)}/results`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('experiments')
  async listExperiments(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.listExperimentsScoped(req, '/api/experiments');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('experiments/review-summary')
  async getExperimentsReviewSummary(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.listExperimentsScoped(req, '/api/experiments/review-summary');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('experiments/:experimentId')
  async getExperiment(
    @Param('experimentId') experimentId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.getExperimentScoped(req, experimentId);
    res.status(r.status).json(r.data);
  }

  // ── Observability: Traces, Spans, Scores, Feedback (Review), Metrics & Logs ─

  @UseGuards(JwtAuthGuard)
  @Get('observability/traces')
  async listTraces(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.listTracesScoped(req, '/api/observability/traces');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('observability/traces/light')
  async listTracesLight(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.listTracesScoped(req, '/api/observability/traces/light');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('observability/traces/query')
  async queryTraces(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.listTracesScoped(req, '/api/observability/traces/query');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('observability/spans/query')
  async querySpans(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.listTracesScoped(req, '/api/observability/spans/query');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('observability/traces/score')
  async scoreTraces(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.scoreTracesScoped(req);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('observability/traces/delete')
  async deleteTraces(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.deleteTracesScoped(req);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('observability/traces/:traceId')
  async getTrace(@Param('traceId') traceId: string, @Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.getTraceScoped(
      req,
      traceId,
      `/api/observability/traces/${encodeURIComponent(traceId)}`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('observability/traces/:traceId/light')
  async getTraceLight(@Param('traceId') traceId: string, @Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.getTraceScoped(
      req,
      traceId,
      `/api/observability/traces/${encodeURIComponent(traceId)}/light`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('observability/traces/:traceId/trajectory')
  async getTraceTrajectory(
    @Param('traceId') traceId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.getTraceScoped(
      req,
      traceId,
      `/api/observability/traces/${encodeURIComponent(traceId)}/trajectory`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('observability/traces/:traceId/spans/:spanId')
  async getSpan(
    @Param('traceId') traceId: string,
    @Param('spanId') spanId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.getTraceScoped(
      req,
      traceId,
      `/api/observability/traces/${encodeURIComponent(traceId)}/spans/${encodeURIComponent(spanId)}`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('observability/traces/:traceId/:spanId/scores')
  async getSpanScores(
    @Param('traceId') traceId: string,
    @Param('spanId') spanId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.getTraceScoped(
      req,
      traceId,
      `/api/observability/traces/${encodeURIComponent(traceId)}/${encodeURIComponent(spanId)}/scores`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('observability/scores')
  async listObservabilityScores(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.listObservabilityScoresScoped(req, '/api/observability/scores');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('observability/scores')
  async createObservabilityScore(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.createScoreScoped(req, '/api/observability/scores');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('observability/feedback')
  async listFeedback(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.listFeedbackScoped(req);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Post('observability/feedback')
  async createFeedback(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.createFeedbackScoped(req);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('observability/feedback/:feedbackId/review-status')
  async updateFeedbackReviewStatus(
    @Param('feedbackId') feedbackId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const r = await this.aiProxyService.updateFeedbackReviewStatusScoped(req, feedbackId);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('observability/metrics')
  async listObservabilityMetrics(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.listMetricsScoped(req);
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('observability/logs')
  async listObservabilityLogs(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.listLogsScoped(req, '/api/observability/logs');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('observability/capabilities')
  async getObservabilityCapabilities(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyRequest(req, '/api/observability/capabilities');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('logs/transports')
  async getLogTransports(@Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.proxyRequest(req, '/api/logs/transports');
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('logs')
  async getLogs(@Req() req: Request, @Res() res: Response) {
    const transportId = (req.query as any)?.transportId ?? 'default';
    const r = await this.aiProxyService.listLogsScoped(
      req,
      `/api/logs?transportId=${encodeURIComponent(transportId)}`,
    );
    res.status(r.status).json(r.data);
  }

  @UseGuards(JwtAuthGuard)
  @Get('logs/:runId')
  async getLogsByRun(@Param('runId') runId: string, @Req() req: Request, @Res() res: Response) {
    const r = await this.aiProxyService.listLogsScoped(
      req,
      `/api/logs/${encodeURIComponent(runId)}`,
    );
    res.status(r.status).json(r.data);
  }

  @Get('generated-images/:fileName')
  async getGeneratedImage(@Param('fileName') fileName: string, @Res() res: Response) {
    if (!/^[a-zA-Z0-9._-]+$/.test(fileName) || fileName.includes('..')) {
      res.status(400).json({ error: 'Invalid file name' });
      return;
    }
    const asset = await this.aiProxyService.proxyAsset(
      `/api/generated-images/${encodeURIComponent(fileName)}`,
    );
    if (!asset.buffer) {
      res.status(asset.status).json({ error: 'Image not found' });
      return;
    }
    res.setHeader('Content-Type', asset.contentType);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.status(200).send(asset.buffer);
  }

  @Post('generated-documents/publish')
  async publishGeneratedDocument(@Req() req: Request, @Res() res: Response) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (!body.content || typeof body.content !== 'string') {
      res.status(400).json({ error: 'content is required' });
      return;
    }
    const published = await this.aiProxyService.publishInteractiveDocumentInDb(body);
    res.status(200).json(published);
  }

  @Get('generated-documents/:fileName')
  async getGeneratedDocument(
    @Param('fileName') fileName: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const isEmbed = req.query?.embed === '1';
    const fromDb = await this.aiProxyService.getGeneratedDocumentFromDb(fileName, isEmbed);
    if (fromDb) {
      res.setHeader('Content-Type', fromDb.contentType);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.status(200).send(fromDb.buffer);
      return;
    }

    const embedSuffix = isEmbed ? '?embed=1' : '';
    const asset = await this.aiProxyService.proxyAsset(
      `/api/generated-documents/${encodeURIComponent(fileName)}${embedSuffix}`,
    );
    if (!asset.buffer) {
      if (asset.status === 503) {
        res.setHeader('Retry-After', '2');
        res.status(503).json({
          error: 'Document server is starting or temporarily unreachable. Please refresh in a moment.',
        });
        return;
      }
      res.status(asset.status).json({ error: 'Document not found' });
      return;
    }
    let outBuffer = asset.buffer;
    if (!isEmbed && asset.contentType.includes('text/html')) {
      const upgradedHtml = upgradeInteractiveHtmlDocument(asset.buffer.toString('utf8'), fileName);
      outBuffer = Buffer.from(upgradedHtml, 'utf8');
      void this.aiProxyService.saveGeneratedDocumentToDb(
        fileName,
        upgradedHtml,
        asset.contentType,
      );
    }
    res.setHeader('Content-Type', asset.contentType);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.status(200).send(outBuffer);
  }

  @Put('generated-documents/:fileName')
  async updateGeneratedDocumentPut(
    @Param('fileName') fileName: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const html = typeof req.body?.html === 'string' ? req.body.html : typeof req.body?.content === 'string' ? req.body.content : '';
    if (!html) {
      res.status(400).json({ error: 'html content is required' });
      return;
    }
    const dbUpdated = await this.aiProxyService.updateGeneratedDocumentBodyInDb(fileName, html);
    const mastraRes = await this.aiProxyService
      .proxyRequest(req, `/api/generated-documents/${encodeURIComponent(fileName)}`)
      .catch(() => null);
    if (dbUpdated) {
      res.status(200).json({ success: true, ...dbUpdated });
      return;
    }
    if (mastraRes) {
      res.status(mastraRes.status).json(mastraRes.data);
      return;
    }
    res.status(404).json({ error: 'Document not found' });
  }

  @Post('generated-documents/:fileName')
  async updateGeneratedDocumentPost(
    @Param('fileName') fileName: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.updateGeneratedDocumentPut(fileName, req, res);
  }
}
