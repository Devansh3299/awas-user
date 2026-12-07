import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AgentMetadataService, isValidObjectId } from '../agents/agent-metadata.service';
import { AgentsService } from '../agents/agents.service';
import { WorkflowMetadataService } from '../workflows/workflow-metadata.service';
import { PublishMarketplaceItemDto } from './dto/publish-marketplace-item.dto';

@Injectable()
export class MarketplaceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly agentMetadata: AgentMetadataService,
    private readonly agentsService: AgentsService,
    private readonly workflowMetadata: WorkflowMetadataService,
  ) {}

  private formatPublishedWorkflowAsMarketplaceItem(workflow: any, currentUserId?: string | null) {
    const schema = (workflow.schema ?? {}) as Record<string, any>;
    const installedBy = Array.isArray(workflow.installedBy) ? workflow.installedBy : [];
    const ownerName = workflow.owner?.name || workflow.owner?.email?.split('@')[0] || 'Creator';
    const ownerEmail = workflow.owner?.email || '';
    const handle = ownerEmail ? ownerEmail.split('@')[0] : ownerName.toLowerCase().replace(/\s+/g, '');
    const uid = currentUserId ? String(currentUserId) : null;
    const ownerId = workflow.ownerId ? String(workflow.ownerId) : workflow.userId ? String(workflow.userId) : null;

    return {
      id: workflow.workflowId,
      itemId: workflow.workflowId,
      workflowId: workflow.workflowId,
      mastraWorkflowId: workflow.mastraWorkflowId || null,
      dbId: workflow.id,
      type: 'workflow',
      name: workflow.name,
      description: workflow.description || '',
      category: workflow.category || 'Workflow',
      price: workflow.price || 'Free',
      rating: workflow.rating || '5.0',
      userId: ownerId,
      ownerId,
      organizationId: workflow.organizationId ? String(workflow.organizationId) : null,
      owner: {
        name: ownerName,
        email: ownerEmail,
      },
      username: handle,
      displayName: ownerName,
      userEmail: ownerEmail,
      data: {
        ...schema,
        nodes: Array.isArray(workflow.nodes) ? workflow.nodes : [],
        edges: Array.isArray(workflow.edges) ? workflow.edges : [],
        origin: workflow.origin || 'studio',
        mastraWorkflowId: workflow.mastraWorkflowId || null,
      },
      tags: Array.isArray(workflow.tags) ? workflow.tags : [],
      isPublished: Boolean(workflow.isPublished),
      publishedAt: workflow.publishedAt || workflow.createdAt,
      lastPublishedAt: workflow.lastPublishedAt || workflow.updatedAt,
      installedBy: installedBy.map((r: any) => ({
        userId: String(r.userId),
        userName: r.userName || '',
        userEmail: r.userEmail || '',
        installedAt: r.installedAt,
      })),
      installedCount: installedBy.length,
      isOwner: Boolean(uid && ownerId && ownerId === uid),
      isInstalled: Boolean(uid && installedBy.some((r: any) => String(r.userId) === uid)),
      createdAt: workflow.createdAt,
      updatedAt: workflow.updatedAt,
    };
  }

  private formatPublishedAgentAsMarketplaceItem(agent: any, currentUserId?: string | null) {
    const schema = (agent.schema ?? {}) as Record<string, any>;
    const installedBy = Array.isArray(agent.installedBy) ? agent.installedBy : [];
    const ownerName = agent.owner?.name || agent.owner?.email?.split('@')[0] || 'Creator';
    const ownerEmail = agent.owner?.email || '';
    const handle = ownerEmail ? ownerEmail.split('@')[0] : ownerName.toLowerCase().replace(/\s+/g, '');
    const uid = currentUserId ? String(currentUserId) : null;
    const ownerId = agent.ownerId ? String(agent.ownerId) : null;

    return {
      id: agent.mastraAgentId,
      itemId: agent.mastraAgentId,
      mastraAgentId: agent.mastraAgentId,
      dbId: agent.id,
      type: 'agent',
      name: agent.name,
      description: agent.description || '',
      category: agent.category || schema.type || 'Assistant',
      price: agent.price || 'Free',
      rating: agent.rating || '5.0',
      userId: ownerId,
      ownerId,
      organizationId: agent.organizationId ? String(agent.organizationId) : null,
      owner: {
        name: ownerName,
        email: ownerEmail,
      },
      username: handle,
      displayName: ownerName,
      userEmail: ownerEmail,
      data: {
        ...schema,
        model: schema.modelId || schema.model || 'google/gemma-4-12b-qat',
        type: agent.category || schema.type || 'Assistant',
        instructions: schema.instructions || schema.systemPrompt || '',
        tools: schema.tools || [],
      },
      tags: Array.isArray(agent.tags) ? agent.tags : [],
      isPublished: Boolean(agent.isPublished),
      publishedAt: agent.publishedAt || agent.createdAt,
      lastPublishedAt: agent.lastPublishedAt || agent.updatedAt,
      installedBy: installedBy.map((r: any) => ({
        userId: String(r.userId),
        userName: r.userName || '',
        userEmail: r.userEmail || '',
        installedAt: r.installedAt,
      })),
      installedCount: installedBy.length,
      isOwner: Boolean(uid && ownerId && ownerId === uid),
      isInstalled: Boolean(uid && installedBy.some((r: any) => String(r.userId) === uid)),
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
    };
  }

  /**
   * Publish or re-publish an agent (stored in MongoDB `Agent`) or workflow (`MarketplaceItem`).
   * Strictly enforces original `ownerId`.
   */
  async publish(dto: PublishMarketplaceItemDto, authUser?: any) {
    if (!authUser?.id) {
      throw new UnauthorizedException('Authentication required to publish to the Marketplace.');
    }

    const rawId = dto.itemId || dto.id;
    const determinedType = dto.type || (rawId?.startsWith('wf-') ? 'workflow' : 'agent');

    // ── Agents: Authoritative MongoDB `Agent` collection ─────────────────────
    if (determinedType === 'agent') {
      const existingAgent = rawId ? await this.agentMetadata.findByMastraIdOrId(rawId) : null;

      if (existingAgent) {
        const updated = await this.agentMetadata.publishAgent(existingAgent.mastraAgentId, authUser.id, {
          name: dto.name,
          description: dto.description,
          category: dto.category,
          price: dto.price ?? 'Free',
          rating: dto.rating ?? '5.0',
          tags: dto.tags,
          schema: dto.data && typeof dto.data === 'object' ? dto.data : undefined,
          isPublished: true,
        });
        return this.formatPublishedAgentAsMarketplaceItem(updated, authUser.id);
      }

      // Brand-new agent created & published directly from the Marketplace modal
      const created = await this.agentsService.create(
        {
          name: dto.name,
          mastraId: rawId || undefined,
          description: dto.description || '',
          schema: {
            ...(dto.data && typeof dto.data === 'object' ? dto.data : {}),
            instructions:
              dto.data?.instructions ||
              dto.data?.systemPrompt ||
              `You are ${dto.name}, an autonomous AI specialist.`,
            modelId: dto.data?.model || dto.data?.modelId || 'google/gemma-4-12b-qat',
            type: dto.category || 'Assistant',
            source: 'repository',
          },
        },
        authUser.id,
      );

      const published = await this.agentMetadata.publishAgent(created.mastraAgentId, authUser.id, {
        name: dto.name,
        description: dto.description,
        category: dto.category || 'Assistant',
        price: dto.price ?? 'Free',
        rating: dto.rating ?? '5.0',
        tags: dto.tags ?? [],
        isPublished: true,
      });

      return this.formatPublishedAgentAsMarketplaceItem(published, authUser.id);
    }

    // ── Workflows: Authoritative MongoDB `Workflow` collection ───────────────
    const existingWf = rawId ? await this.workflowMetadata.findByWorkflowIdOrMastraId(rawId) : null;
    if (existingWf) {
      const updated = await this.workflowMetadata.publishWorkflow(existingWf.workflowId, authUser.id, {
        name: dto.name,
        description: dto.description,
        category: dto.category ?? existingWf.category ?? 'Workflow',
        price: dto.price ?? existingWf.price ?? 'Free',
        rating: dto.rating ?? existingWf.rating ?? '5.0',
        tags: dto.tags,
        nodes: Array.isArray(dto.data?.nodes) ? dto.data.nodes : undefined,
        edges: Array.isArray(dto.data?.edges) ? dto.data.edges : undefined,
        schema: dto.data && typeof dto.data === 'object' ? dto.data : undefined,
        isPublished: true,
      });
      return this.formatPublishedWorkflowAsMarketplaceItem(updated, authUser.id);
    }

    const itemId = rawId || `wf-${Date.now()}`;
    const createdWf = await this.workflowMetadata.upsertWorkflowMetadata(itemId, authUser.id, {
      name: dto.name,
      description: dto.description ?? '',
      category: dto.category ?? 'Workflow',
      price: dto.price ?? 'Free',
      rating: dto.rating ?? '5.0',
      tags: dto.tags ?? [],
      nodes: Array.isArray(dto.data?.nodes) ? dto.data.nodes : [],
      edges: Array.isArray(dto.data?.edges) ? dto.data.edges : [],
      schema: dto.data && typeof dto.data === 'object' ? dto.data : {},
      source: 'studio',
    });

    const publishedWf = await this.workflowMetadata.publishWorkflow(createdWf.workflowId, authUser.id, {
      name: dto.name,
      description: dto.description,
      category: dto.category ?? 'Workflow',
      price: dto.price ?? 'Free',
      rating: dto.rating ?? '5.0',
      tags: dto.tags ?? [],
      isPublished: true,
    });

    return this.formatPublishedWorkflowAsMarketplaceItem(publishedWf, authUser.id);
  }

  /**
   * Retrieve all published Marketplace items across all users:
   * - Published Agents (`isPublished: true`) from MongoDB `Agent` collection
   * - Published Workflows (`isPublished: true`) from MongoDB `Workflow` collection (+ legacy fallback)
   */
  async findAll(
    filters?: { type?: string; category?: string; search?: string },
    currentUserId?: string | null,
  ) {
    const normalizedType = filters?.type ? filters.type.toLowerCase() : 'all';
    const wantAgents = normalizedType === 'all' || normalizedType.includes('agent');
    const wantWorkflows = normalizedType === 'all' || normalizedType.includes('workflow');

    const [publishedAgents, publishedWorkflows, legacyWorkflowItems] = await Promise.all([
      wantAgents
        ? this.agentMetadata.listPublishedAgents({
            category: filters?.category,
            search: filters?.search,
          })
        : Promise.resolve([]),
      wantWorkflows
        ? this.workflowMetadata.listPublishedWorkflows({
            category: filters?.category,
            search: filters?.search,
          })
        : Promise.resolve([]),
      wantWorkflows
        ? this.prisma.marketplaceItem.findMany({
            where: {
              isPublished: true,
              type: 'workflow',
              ...(filters?.category && filters.category !== 'All'
                ? { category: filters.category }
                : {}),
            },
            orderBy: { updatedAt: 'desc' },
          })
        : Promise.resolve([]),
    ]);

    const agentItems = publishedAgents.map((a) =>
      this.formatPublishedAgentAsMarketplaceItem(a, currentUserId),
    );

    const workflowItems = publishedWorkflows.map((w) =>
      this.formatPublishedWorkflowAsMarketplaceItem(w, currentUserId),
    );
    const seenWfIds = new Set(workflowItems.map((w) => w.itemId));

    let legacyItems = (legacyWorkflowItems as any[]).filter((item) => !seenWfIds.has(item.itemId));
    if (filters?.search) {
      const q = filters.search.toLowerCase();
      legacyItems = legacyItems.filter(
        (item: any) =>
          item.name?.toLowerCase().includes(q) ||
          item.description?.toLowerCase().includes(q) ||
          item.username?.toLowerCase().includes(q),
      );
    }

    return [...agentItems, ...workflowItems, ...legacyItems];
  }

  async findOne(itemId: string, currentUserId?: string | null) {
    const agent = await this.agentMetadata.findByMastraIdOrId(itemId);
    if (agent && agent.isPublished) {
      return this.formatPublishedAgentAsMarketplaceItem(agent, currentUserId);
    }

    const wf = await this.workflowMetadata.findByWorkflowIdOrMastraId(itemId);
    if (wf && wf.isPublished) {
      return this.formatPublishedWorkflowAsMarketplaceItem(wf, currentUserId);
    }

    const wfItem = await this.prisma.marketplaceItem.findFirst({
      where: isValidObjectId(itemId) ? { OR: [{ itemId }, { id: itemId }] } : { itemId },
    });
    if (wfItem) {
      return wfItem;
    }

    throw new NotFoundException(`Marketplace item "${itemId}" not found`);
  }

  /**
   * Unpublish / remove an item from Marketplace (owner-only).
   */
  async remove(itemId: string, authUser?: any) {
    if (!authUser?.id) {
      throw new UnauthorizedException('Authentication required.');
    }

    const agent = await this.agentMetadata.findByMastraIdOrId(itemId);
    if (agent) {
      const updated = await this.agentMetadata.unpublishAgent(agent.mastraAgentId, authUser.id);
      return { success: true, itemId: updated.mastraAgentId, isPublished: false };
    }

    const wf = await this.workflowMetadata.findByWorkflowIdOrMastraId(itemId);
    if (wf) {
      const updated = await this.workflowMetadata.unpublishWorkflow(wf.workflowId, authUser.id);
      return { success: true, itemId: updated.workflowId, isPublished: false };
    }

    const existing = await this.prisma.marketplaceItem.findFirst({
      where: isValidObjectId(itemId) ? { OR: [{ itemId }, { id: itemId }] } : { itemId },
    });
    if (!existing) {
      throw new NotFoundException(`Marketplace item "${itemId}" not found`);
    }
    if (existing.userId && String(existing.userId) !== String(authUser.id)) {
      throw new ForbiddenException(
        'Only the original owner can unpublish or remove this marketplace item.',
      );
    }
    return this.prisma.marketplaceItem.delete({ where: { id: existing.id } });
  }

  /**
   * Install a published Marketplace agent or workflow into the user's personal Repository / Crew Studio
   * by recording the user in `installedBy` in MongoDB.
   * Auto-promotes/migrates any legacy `marketplaceItem` listing into `Agent` or `Workflow`
   * so installs ALWAYS persist to `installedBy` and immediately appear in Crew Studio / Agent Repository.
   */
  async installItem(itemId: string, authUser: any) {
    if (!authUser?.id) {
      throw new UnauthorizedException('Authentication required to install marketplace items.');
    }

    // 1. Check authoritative Agent collection
    const agent = await this.agentMetadata.findByMastraIdOrId(itemId);
    if (agent) {
      if (!agent.isPublished) {
        const legacyPub = await this.prisma.marketplaceItem.findFirst({
          where: { itemId: agent.mastraAgentId, type: 'agent', isPublished: true },
        });
        if (legacyPub) {
          await this.prisma.agent.update({
            where: { id: agent.id },
            data: {
              isPublished: true,
              publishedAt: agent.publishedAt || legacyPub.createdAt || new Date(),
              lastPublishedAt: legacyPub.updatedAt || new Date(),
            },
          });
          await this.prisma.marketplaceItem.delete({ where: { id: legacyPub.id } }).catch(() => {});
        }
      }
      const res = await this.agentMetadata.installAgent(agent.mastraAgentId, authUser.id);
      return {
        success: true,
        alreadyInstalled: res.alreadyInstalled,
        itemId: res.agent.mastraAgentId,
        item: this.formatPublishedAgentAsMarketplaceItem(res.agent, authUser.id),
      };
    }

    // 2. Check authoritative Workflow collection
    const wf = await this.workflowMetadata.findByWorkflowIdOrMastraId(itemId);
    if (wf) {
      if (!wf.isPublished) {
        const legacyPub = await this.prisma.marketplaceItem.findFirst({
          where: {
            itemId: { in: [wf.workflowId, ...(wf.mastraWorkflowId ? [wf.mastraWorkflowId] : [])] },
            type: 'workflow',
            isPublished: true,
          },
        });
        if (legacyPub) {
          await this.prisma.workflow.update({
            where: { id: wf.id },
            data: {
              name: legacyPub.name || wf.name,
              description: legacyPub.description || wf.description,
              category: legacyPub.category || wf.category,
              price: legacyPub.price || wf.price || 'Free',
              rating: legacyPub.rating || wf.rating || '5.0',
              isPublished: true,
              publishedAt: wf.publishedAt || legacyPub.createdAt || new Date(),
              lastPublishedAt: legacyPub.updatedAt || new Date(),
            },
          });
          await this.prisma.marketplaceItem.delete({ where: { id: legacyPub.id } }).catch(() => {});
        }
      }
      const res = await this.workflowMetadata.installWorkflow(wf.workflowId, authUser.id);
      return {
        success: true,
        alreadyInstalled: res.alreadyInstalled,
        itemId: res.workflow.workflowId,
        item: this.formatPublishedWorkflowAsMarketplaceItem(res.workflow, authUser.id),
      };
    }

    // 3. Legacy marketplaceItem fallback — auto-migrate into Workflow or Agent so installedBy is persisted!
    const mpItem = await this.prisma.marketplaceItem.findFirst({
      where: isValidObjectId(itemId) ? { OR: [{ itemId }, { id: itemId }] } : { itemId },
    });
    if (!mpItem || !mpItem.isPublished) {
      throw new NotFoundException(`Published marketplace item "${itemId}" not found.`);
    }

    const ownerUserId =
      mpItem.userId && isValidObjectId(mpItem.userId) ? String(mpItem.userId) : String(authUser.id);

    if (mpItem.type === 'workflow') {
      const mpData = (mpItem.data ?? {}) as Record<string, any>;
      const migratedWf = await this.workflowMetadata.upsertWorkflowMetadata(mpItem.itemId, ownerUserId, {
        name: mpItem.name,
        description: mpItem.description ?? '',
        category: mpItem.category ?? 'Workflow',
        price: mpItem.price ?? 'Free',
        rating: mpItem.rating ?? '5.0',
        tags: mpItem.tags ?? [],
        nodes: Array.isArray(mpData.nodes) ? mpData.nodes : [],
        edges: Array.isArray(mpData.edges) ? mpData.edges : [],
        schema: mpData,
        source: 'studio',
      });
      await this.prisma.workflow.update({
        where: { id: migratedWf.id },
        data: {
          isPublished: true,
          publishedAt: mpItem.createdAt || new Date(),
          lastPublishedAt: mpItem.updatedAt || new Date(),
        },
      });
      await this.prisma.marketplaceItem.delete({ where: { id: mpItem.id } }).catch(() => {});

      const res = await this.workflowMetadata.installWorkflow(migratedWf.workflowId, authUser.id);
      return {
        success: true,
        alreadyInstalled: res.alreadyInstalled,
        itemId: res.workflow.workflowId,
        item: this.formatPublishedWorkflowAsMarketplaceItem(res.workflow, authUser.id),
      };
    }

    // Legacy agent in marketplaceItem — auto-migrate into Agent collection & install
    const mpData = (mpItem.data ?? {}) as Record<string, any>;
    const migratedAgent = await this.agentMetadata.upsertAgentMetadata(mpItem.itemId, ownerUserId, {
      name: mpItem.name,
      description: mpItem.description ?? '',
      category: mpItem.category ?? 'Assistant',
      price: mpItem.price ?? 'Free',
      tags: mpItem.tags ?? [],
      schema: mpData,
      source: 'repository',
    });
    await this.prisma.agent.update({
      where: { id: migratedAgent.id },
      data: {
        isPublished: true,
        publishedAt: mpItem.createdAt || new Date(),
        lastPublishedAt: mpItem.updatedAt || new Date(),
      },
    });
    await this.prisma.marketplaceItem.delete({ where: { id: mpItem.id } }).catch(() => {});

    const res = await this.agentMetadata.installAgent(migratedAgent.mastraAgentId, authUser.id);
    return {
      success: true,
      alreadyInstalled: res.alreadyInstalled,
      itemId: res.agent.mastraAgentId,
      item: this.formatPublishedAgentAsMarketplaceItem(res.agent, authUser.id),
    };
  }

  /**
   * Uninstall a Marketplace agent or workflow from the current user's Repository / Crew Studio
   * by removing them from `installedBy` in MongoDB.
   */
  async uninstallItem(itemId: string, authUser: any) {
    if (!authUser?.id) {
      throw new UnauthorizedException('Authentication required.');
    }
    const agent = await this.agentMetadata.findByMastraIdOrId(itemId);
    if (agent) {
      return this.agentMetadata.uninstallAgent(agent.mastraAgentId, authUser.id);
    }
    const wf = await this.workflowMetadata.findByWorkflowIdOrMastraId(itemId);
    if (wf) {
      return this.workflowMetadata.uninstallWorkflow(wf.workflowId, authUser.id);
    }
    throw new NotFoundException(`Marketplace item "${itemId}" not found.`);
  }

  /**
   * List all agents and workflows installed from the Marketplace by the current user (`installedBy`).
   */
  async getInstalledItems(authUser: any) {
    if (!authUser?.id || !isValidObjectId(authUser.id)) {
      return [];
    }

    const [installedAgents, installedWorkflows] = await Promise.all([
      this.prisma.agent.findMany({
        where: {
          installedBy: {
            some: { userId: authUser.id },
          },
        },
        select: {
          id: true,
          mastraAgentId: true,
          name: true,
          ownerId: true,
          installedBy: true,
        },
      }),
      this.prisma.workflow.findMany({
        where: {
          installedBy: {
            some: { userId: authUser.id },
          },
        },
        select: {
          id: true,
          workflowId: true,
          mastraWorkflowId: true,
          name: true,
          ownerId: true,
          userId: true,
          installedBy: true,
        },
      }),
    ]);

    const agentEntries = installedAgents.map((a) => {
      const entry = (a.installedBy || []).find((r) => String(r.userId) === String(authUser.id));
      return {
        itemId: a.mastraAgentId,
        mastraAgentId: a.mastraAgentId,
        name: a.name,
        itemType: 'agent',
        ownerId: a.ownerId ? String(a.ownerId) : null,
        installedAt: entry?.installedAt || null,
      };
    });

    const workflowEntries = installedWorkflows.map((w) => {
      const entry = (w.installedBy || []).find((r) => String(r.userId) === String(authUser.id));
      return {
        itemId: w.workflowId,
        workflowId: w.workflowId,
        mastraWorkflowId: w.mastraWorkflowId || null,
        name: w.name,
        itemType: 'workflow',
        ownerId: w.ownerId ? String(w.ownerId) : w.userId ? String(w.userId) : null,
        installedAt: entry?.installedAt || null,
      };
    });

    return [...agentEntries, ...workflowEntries];
  }

  /**
   * Submit an update/change request directly to the agent's or workflow's original owner.
   */
  async createUpdateRequest(
    itemId: string,
    body: { title?: string; message?: string; agentName?: string; workflowName?: string },
    authUser: any,
  ) {
    if (!authUser?.id) {
      throw new UnauthorizedException('Authentication required to submit an update request.');
    }
    const message = String(body?.message || '').trim();
    if (!message) {
      throw new BadRequestException('Update request message is required.');
    }

    const requester = await this.agentMetadata.resolveUserIdentity(authUser.id);

    const agent = await this.agentMetadata.findByMastraIdOrId(itemId);
    if (agent) {
      return this.prisma.agentUpdateRequest.create({
        data: {
          itemType: 'agent',
          mastraAgentId: agent.mastraAgentId,
          agentName: body?.agentName || agent.name || agent.mastraAgentId,
          requesterId: requester.ownerId,
          requesterEmail: requester.owner.email,
          requesterName: requester.owner.name,
          ownerId: agent.ownerId || null,
          title: String(body?.title || '').trim() || `Update request for ${agent.name}`,
          message,
          status: 'pending',
        },
      });
    }

    const wf = await this.workflowMetadata.findByWorkflowIdOrMastraId(itemId);
    if (wf) {
      return this.prisma.agentUpdateRequest.create({
        data: {
          itemType: 'workflow',
          mastraAgentId: wf.workflowId,
          workflowId: wf.workflowId,
          agentName: body?.workflowName || body?.agentName || wf.name || wf.workflowId,
          requesterId: requester.ownerId,
          requesterEmail: requester.owner.email,
          requesterName: requester.owner.name,
          ownerId: wf.ownerId || wf.userId || null,
          title: String(body?.title || '').trim() || `Update request for ${wf.name}`,
          message,
          status: 'pending',
        },
      });
    }

    throw new NotFoundException(`Agent or workflow "${itemId}" not found.`);
  }

  /**
   * List update requests relevant to the current user (incoming as owner, or outgoing as requester).
   */
  async listUpdateRequests(authUser: any, itemId?: string) {
    if (!authUser?.id || !isValidObjectId(authUser.id)) {
      return [];
    }
    const where: any = itemId
      ? {
          AND: [
            { OR: [{ ownerId: authUser.id }, { requesterId: authUser.id }] },
            { OR: [{ mastraAgentId: itemId }, { workflowId: itemId }] },
          ],
        }
      : {
          OR: [{ ownerId: authUser.id }, { requesterId: authUser.id }],
        };
    return this.prisma.agentUpdateRequest.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Mark an update request as reviewed/resolved (strictly owner-only).
   */
  async updateRequestStatus(requestId: string, status: string, authUser: any) {
    if (!authUser?.id) {
      throw new UnauthorizedException('Authentication required.');
    }
    if (!isValidObjectId(requestId)) {
      throw new NotFoundException(`Update request "${requestId}" not found.`);
    }
    const existing = await this.prisma.agentUpdateRequest.findUnique({
      where: { id: requestId },
    });
    if (!existing) {
      throw new NotFoundException(`Update request "${requestId}" not found.`);
    }
    if (!existing.ownerId || String(existing.ownerId) !== String(authUser.id)) {
      throw new ForbiddenException('Only the original owner can update request status.');
    }
    const allowedStatuses = new Set(['pending', 'reviewed', 'resolved']);
    const nextStatus = allowedStatuses.has(status) ? status : 'reviewed';
    return this.prisma.agentUpdateRequest.update({
      where: { id: requestId },
      data: { status: nextStatus },
    });
  }
}
