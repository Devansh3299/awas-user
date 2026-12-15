import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { isValidObjectId } from '../agents/agent-metadata.service';
import { getMastraBaseUrl } from '../config/mastra.config';
import { recordItemEvent } from '../admin/admin-activity.util';

export interface UpsertWorkflowMetadataInput {
  mastraWorkflowId?: string | null;
  name: string;
  description?: string | null;
  category?: string | null;
  price?: string | null;
  rating?: string | null;
  tags?: string[];
  version?: string | null;
  origin?: string | null;
  schema?: Record<string, any>;
  nodes?: any[];
  edges?: any[];
  source?: string;
  clonedFrom?: string | null;
}

@Injectable()
export class WorkflowMetadataService {
  constructor(private readonly prisma: PrismaService) { }

  async resolveUserIdentity(userId: string): Promise<{
    ownerId: string;
    organizationId: string | null;
    owner: { name: string; email: string };
  }> {
    if (!isValidObjectId(userId)) {
      throw new UnauthorizedException('Invalid authenticated user identity.');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, organizationId: true },
    });
    if (!user) {
      throw new UnauthorizedException('Authenticated user account not found.');
    }
    const email = user.email || '';
    const displayName = user.name || (email ? email.split('@')[0] : 'Creator');
    return {
      ownerId: user.id,
      organizationId: user.organizationId || null,
      owner: {
        name: displayName,
        email,
      },
    };
  }

  private getEffectiveOwnerId(record: any): string | null {
    if (!record) return null;
    if (record.ownerId) return String(record.ownerId);
    if (record.userId) return String(record.userId);
    return null;
  }

  async findByWorkflowIdOrMastraId(idOrWorkflowId: string) {
    if (!idOrWorkflowId) return null;
    const trimmed = String(idOrWorkflowId).trim();

    let wf = await this.prisma.workflow.findUnique({
      where: { workflowId: trimmed },
    });
    if (wf) return wf;

    wf = await this.prisma.workflow.findFirst({
      where: { mastraWorkflowId: trimmed },
    });
    if (wf) return wf;

    if (isValidObjectId(trimmed)) {
      wf = await this.prisma.workflow.findUnique({
        where: { id: trimmed },
      });
      if (wf) return wf;
    }

    wf = await this.prisma.workflow.findFirst({
      where: { name: trimmed },
    });
    return wf;
  }

  async listUserAccessibleWorkflows(userId: string) {
    if (!isValidObjectId(userId)) {
      return [];
    }
    return this.prisma.workflow.findMany({
      where: {
        OR: [
          { ownerId: userId },
          { userId },
          { installedBy: { some: { userId } } },
        ],
      },
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
    });
  }

  /**
   * Fast projection query for Crew Studio / Automations list views.
   * Computes `nodesCount` inside MongoDB and omits heavy `nodes`, `edges`, and `schema` payloads.
   */
  async listUserAccessibleWorkflowSummaries(userId: string) {
    if (!isValidObjectId(userId)) {
      return [];
    }

    const userOid = { $oid: userId };
    try {
      const rows = (await this.prisma.workflow.aggregateRaw({
        pipeline: [
          {
            $match: {
              $or: [
                { ownerId: userOid },
                { userId: userOid },
                { 'installedBy.userId': userOid },
              ],
            },
          },
          { $sort: { updatedAt: -1, createdAt: -1 } },
          {
            $project: {
              _id: 0,
              workflowId: 1,
              mastraWorkflowId: 1,
              name: 1,
              description: 1,
              source: 1,
              isPublished: 1,
              userId: 1,
              ownerId: 1,
              owner: { name: 1, email: 1 },
              'installedBy.userId': 1,
              nodesCount: {
                $cond: [{ $isArray: '$nodes' }, { $size: '$nodes' }, 0],
              },
              createdAt: 1,
              updatedAt: 1,
            },
          },
        ],
      })) as unknown;

      return Array.isArray(rows) ? rows : [];
    } catch {
      // Fallback to Prisma select if aggregateRaw is unavailable
      return this.prisma.workflow.findMany({
        where: {
          OR: [
            { ownerId: userId },
            { userId },
            { installedBy: { some: { userId } } },
          ],
        },
        select: {
          workflowId: true,
          mastraWorkflowId: true,
          name: true,
          description: true,
          source: true,
          isPublished: true,
          userId: true,
          ownerId: true,
          owner: true,
          installedBy: true,
          nodes: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
      });
    }
  }

  async listPublishedWorkflows(filters?: { category?: string; search?: string }) {
    const where: any = { isPublished: true };
    if (filters?.category && filters.category !== 'All') {
      where.category = filters.category;
    }

    const workflows = await this.prisma.workflow.findMany({
      where,
      orderBy: [{ lastPublishedAt: 'desc' }, { updatedAt: 'desc' }],
    });

    if (filters?.search) {
      const q = filters.search.toLowerCase();
      return workflows.filter(
        (w) =>
          w.name?.toLowerCase().includes(q) ||
          w.description?.toLowerCase().includes(q) ||
          w.owner?.name?.toLowerCase().includes(q) ||
          w.workflowId?.toLowerCase().includes(q) ||
          w.mastraWorkflowId?.toLowerCase().includes(q),
      );
    }

    return workflows;
  }

  async assertOwnership(idOrWorkflowId: string, userId?: string, requireExists = false) {
    if (!userId || !isValidObjectId(userId)) {
      throw new UnauthorizedException('Authentication required to modify this workflow.');
    }

    const record = await this.findByWorkflowIdOrMastraId(idOrWorkflowId);
    if (!record) {
      if (requireExists) {
        throw new NotFoundException(`Workflow "${idOrWorkflowId}" not found.`);
      }
      return null;
    }

    const effectiveOwnerId = this.getEffectiveOwnerId(record);
    if (!effectiveOwnerId || effectiveOwnerId !== String(userId)) {
      throw new ForbiddenException(
        'Only the original owner can edit, delete, or re-publish this workflow.',
      );
    }

    return record;
  }

  async assertAccess(idOrWorkflowId: string, userId?: string) {
    if (!userId || !isValidObjectId(userId)) {
      throw new UnauthorizedException('Authentication required to access workflows.');
    }

    const record = await this.findByWorkflowIdOrMastraId(idOrWorkflowId);
    if (!record) {
      if (/^(wf-|custom-)/i.test(String(idOrWorkflowId || '').trim())) {
        throw new ForbiddenException('You do not have permission to access this private workflow.');
      }
      return { allowed: true, record: null, isOwner: false, isInstalled: false };
    }

    const uid = userId ? String(userId) : null;
    const effectiveOwnerId = this.getEffectiveOwnerId(record);
    const isOwner = Boolean(uid && effectiveOwnerId && effectiveOwnerId === uid);
    const isInstalled = Boolean(
      uid &&
      Array.isArray(record.installedBy) &&
      record.installedBy.some((entry) => String(entry.userId) === uid),
    );
    const isPublished = Boolean(record.isPublished);

    if (!isOwner && !isInstalled && !isPublished) {
      throw new ForbiddenException('You do not have permission to access this private workflow.');
    }

    return { allowed: true, record, isOwner, isInstalled };
  }

  async upsertWorkflowMetadata(
    workflowId: string,
    userId: string,
    input: UpsertWorkflowMetadataInput,
  ) {
    const cleanId = String(workflowId || '').trim();
    if (!cleanId) {
      throw new BadRequestException('workflowId is required.');
    }

    const existing = await this.findByWorkflowIdOrMastraId(cleanId);
    if (existing) {
      const effectiveOwnerId = this.getEffectiveOwnerId(existing);
      if (effectiveOwnerId && effectiveOwnerId !== String(userId)) {
        throw new ForbiddenException('Only the original owner can update this workflow.');
      }

      const mergedSchema = {
        ...((existing.schema as Record<string, any>) ?? {}),
        ...(input.schema ?? {}),
      };

      const identity = !existing.owner ? await this.resolveUserIdentity(userId) : null;

      return this.prisma.workflow.update({
        where: { id: existing.id },
        data: {
          name: input.name || existing.name,
          description: input.description !== undefined ? input.description : existing.description,
          category: input.category !== undefined ? input.category : existing.category,
          price: input.price !== undefined ? input.price : existing.price,
          rating: input.rating !== undefined ? input.rating : existing.rating,
          tags: input.tags !== undefined ? input.tags : existing.tags,
          version: input.version || existing.version,
          origin: input.origin !== undefined ? input.origin : existing.origin,
          mastraWorkflowId:
            input.mastraWorkflowId !== undefined
              ? input.mastraWorkflowId
              : existing.mastraWorkflowId,
          nodes: input.nodes !== undefined ? input.nodes : (existing.nodes as any),
          edges: input.edges !== undefined ? input.edges : (existing.edges as any),
          schema: mergedSchema,
          ...(identity
            ? {
              ownerId: identity.ownerId,
              organizationId: identity.organizationId,
              owner: identity.owner,
            }
            : {}),
        },
      });
    }

    const identity = await this.resolveUserIdentity(userId);
    return this.prisma.workflow.create({
      data: {
        workflowId: cleanId,
        mastraWorkflowId: input.mastraWorkflowId ?? null,
        name: input.name || cleanId,
        description: input.description ?? '',
        category: input.category ?? 'Workflow',
        price: input.price ?? 'Free',
        rating: input.rating ?? '5.0',
        tags: input.tags ?? [],
        version: input.version ?? '1.0.0',
        origin: input.origin ?? 'studio',
        schema: input.schema ?? {},
        nodes: input.nodes ?? [],
        edges: input.edges ?? [],
        userId: identity.ownerId,
        ownerId: identity.ownerId,
        organizationId: identity.organizationId,
        owner: identity.owner,
        isPublished: false,
        installedBy: [],
        clonedFrom: input.clonedFrom ?? null,
        source: input.source ?? 'studio',
      },
    });
  }

  async deleteWorkflowMetadata(idOrWorkflowId: string, userId: string) {
    const record = await this.assertOwnership(idOrWorkflowId, userId, false);
    if (!record) return null;

    await this.prisma.workflow.delete({ where: { id: record.id } });
    await this.prisma.marketplaceItem
      .deleteMany({
        where: {
          itemId: { in: [record.workflowId, ...(record.mastraWorkflowId ? [record.mastraWorkflowId] : [])] },
          type: 'workflow',
        },
      })
      .catch(() => { });
    return record;
  }

  async publishWorkflow(
    idOrWorkflowId: string,
    userId: string,
    dto: {
      name?: string;
      description?: string;
      category?: string;
      price?: string;
      rating?: string;
      tags?: string[];
      nodes?: any[];
      edges?: any[];
      schema?: Record<string, any>;
      isPublished?: boolean;
    },
  ) {
    const existing = await this.assertOwnership(idOrWorkflowId, userId, true);
    if (!existing) {
      throw new NotFoundException(`Workflow "${idOrWorkflowId}" not found.`);
    }

    const shouldPublish = dto.isPublished !== false;
    const now = new Date();
    const mergedSchema = {
      ...((existing.schema as Record<string, any>) ?? {}),
      ...(dto.schema ?? {}),
    };

    const identity = !existing.owner || !existing.ownerId ? await this.resolveUserIdentity(userId) : null;

    const updated = await this.prisma.workflow.update({
      where: { id: existing.id },
      data: {
        ...(dto.name ? { name: dto.name } : {}),
        ...(dto.description !== undefined ? { description: dto.description } : {}),
        ...(dto.category ? { category: dto.category } : {}),
        ...(dto.price !== undefined ? { price: dto.price } : {}),
        ...(dto.rating ? { rating: dto.rating } : {}),
        ...(Array.isArray(dto.tags) ? { tags: dto.tags } : {}),
        ...(Array.isArray(dto.nodes) ? { nodes: dto.nodes } : {}),
        ...(Array.isArray(dto.edges) ? { edges: dto.edges } : {}),
        schema: mergedSchema,
        ...(identity
          ? {
            ownerId: identity.ownerId,
            organizationId: identity.organizationId,
            owner: identity.owner,
          }
          : {}),
        isPublished: shouldPublish,
        ...(shouldPublish
          ? {
            publishedAt: existing.publishedAt ?? now,
            lastPublishedAt: now,
          }
          : {}),
      },
    });

    // Clean up any legacy duplicate in marketplaceItem so Marketplace reads cleanly from Workflow
    await this.prisma.marketplaceItem
      .deleteMany({
        where: {
          itemId: { in: [updated.workflowId, ...(updated.mastraWorkflowId ? [updated.mastraWorkflowId] : [])] },
          type: 'workflow',
        },
      })
      .catch(() => { });

    void recordItemEvent(this.prisma, {
      userId,
      action: shouldPublish ? 'publish' : 'unpublish',
      itemType: 'workflow',
      itemId: updated.workflowId,
      itemName: updated.name,
    });

    return updated;
  }

  async unpublishWorkflow(idOrWorkflowId: string, userId: string) {
    return this.publishWorkflow(idOrWorkflowId, userId, { isPublished: false });
  }

  private extractWorkflowAgentIdentifiers(record: any): string[] {
    const candidates = new Set<string>();
    const addCandidate = (val: unknown) => {
      if (typeof val !== 'string') return;
      const trimmed = val.trim();
      if (trimmed) candidates.add(trimmed);
    };

    const nodes = Array.isArray(record?.nodes) ? record.nodes : [];
    for (const node of nodes) {
      const data = node?.data;
      if (!data || typeof data !== 'object') continue;
      addCandidate(data.agentId);
      addCandidate(data.mastraAgentId);
      addCandidate(data.assignedAgent);
      if (node.type === 'agentNode') {
        addCandidate(data.name);
        addCandidate(data.title);
      }
    }

    const schema = (record?.schema ?? {}) as Record<string, any>;
    const collectFromObj = (obj: any) => {
      if (!obj) return;
      if (Array.isArray(obj)) {
        for (const item of obj) {
          if (typeof item === 'string') addCandidate(item);
          else if (item && typeof item === 'object') {
            addCandidate(item.agentId);
            addCandidate(item.mastraAgentId);
            addCandidate(item.id);
            addCandidate(item.name);
          }
        }
      } else if (typeof obj === 'object') {
        for (const [k, v] of Object.entries(obj)) {
          addCandidate(k);
          if (v && typeof v === 'object') {
            addCandidate((v as any).agentId);
            addCandidate((v as any).name);
          }
        }
      }
    };

    collectFromObj(schema.agents);
    collectFromObj(schema.metadata?.agents);

    const stepsMap = schema.allSteps || schema.steps;
    if (stepsMap && typeof stepsMap === 'object') {
      for (const step of Object.values(stepsMap)) {
        if (!step || typeof step !== 'object') continue;
        addCandidate((step as any).agentId);
        if (typeof (step as any).description === 'string') {
          const matches = (step as any).description.matchAll(/\(([a-z0-9-]+(?:-agent)?)\)/gi);
          for (const m of matches) {
            addCandidate(m[1]);
          }
        }
      }
    }

    const stepGraph = Array.isArray(schema.stepGraph) ? schema.stepGraph : [];
    for (const entry of stepGraph) {
      if (!entry || typeof entry !== 'object') continue;
      addCandidate(entry.agentId);
      addCandidate(entry.step?.agentId);
    }

    return Array.from(candidates);
  }

  private async syncWorkflowAgentsToUserInstalledBy(
    record: any,
    installer: { ownerId: string; owner: { name: string; email: string } },
  ) {
    const identifiers = this.extractWorkflowAgentIdentifiers(record);
    if (identifiers.length === 0) return;

    const lowerSet = new Set(identifiers.map((s) => s.toLowerCase()));
    const allAgents = await this.prisma.agent.findMany({
      where: {
        OR: [
          { mastraAgentId: { in: identifiers } },
          { name: { in: identifiers } },
        ],
      },
      select: {
        id: true,
        mastraAgentId: true,
        name: true,
        ownerId: true,
        isPublished: true,
        price: true,
        installedBy: true,
      },
    });

    const matched = allAgents.filter(
      (a) =>
        (a.mastraAgentId && lowerSet.has(a.mastraAgentId.toLowerCase())) ||
        (a.name && lowerSet.has(a.name.toLowerCase())),
    );
    const matchedLower = new Set(
      matched.flatMap((a) => [a.mastraAgentId?.toLowerCase(), a.name?.toLowerCase()].filter(Boolean)),
    );

    // Dynamically auto-register any runtime agents referenced by the workflow that aren't in DB yet
    const missingIds = identifiers.filter((id) => !matchedLower.has(id.toLowerCase()));
    if (missingIds.length > 0) {
      try {
        const res = await fetch(`${getMastraBaseUrl()}/api/agents`, {
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const raw = await res.json();
          const rtList = Array.isArray(raw)
            ? raw
            : Object.entries(raw ?? {}).map(([k, v]: [string, any]) => ({ id: v?.id || k, ...(v ?? {}) }));
          const missingLower = new Set(missingIds.map((s) => s.toLowerCase()));
          const wfOwnerId = this.getEffectiveOwnerId(record);
          const wfOwner = record.owner || null;

          for (const rt of rtList) {
            const rtId = String(rt?.id || '').trim();
            const rtName = String(rt?.name || rtId).trim();
            if (!rtId || (!missingLower.has(rtId.toLowerCase()) && !missingLower.has(rtName.toLowerCase()))) {
              continue;
            }
            const created = await this.prisma.agent
              .create({
                data: {
                  mastraAgentId: rtId,
                  name: rtName,
                  description: rt.description || '',
                  category: rt.provider || 'Assistant',
                  price: 'Free',
                  version: '1.0.0',
                  schema: {
                    instructions: rt.instructions || '',
                    systemPrompt: rt.instructions || '',
                    modelId: rt.modelId || 'google/gemini-2.5-flash',
                    provider: rt.provider || 'google',
                    source: 'mastra',
                  },
                  ownerId: wfOwnerId,
                  organizationId: record.organizationId || null,
                  owner: wfOwner,
                  isPublished: false,
                  installedBy:
                    wfOwnerId && String(wfOwnerId) === String(installer.ownerId)
                      ? []
                      : [
                          {
                            userId: installer.ownerId,
                            userName: installer.owner.name,
                            userEmail: installer.owner.email,
                            installedAt: new Date(),
                          },
                        ],
                  source: 'mastra',
                },
              })
              .catch(() => null);
            if (created) {
              matchedLower.add(rtId.toLowerCase());
            }
          }
        }
      } catch {
        // ignore Mastra unreachable fallback
      }
    }

    const wfOwnerId = this.getEffectiveOwnerId(record);
    for (const agent of matched) {
      if (agent.ownerId && String(agent.ownerId) === String(installer.ownerId)) {
        continue;
      }
      // Security: never auto-install private third-party agents or paid agents via workflow references
      const agentPrice = parseFloat(String(agent.price || '').replace(/[^0-9.]/g, ''));
      const isPaidAgent = Number.isFinite(agentPrice) && agentPrice > 0;
      const isOwnedByWorkflowOwner = Boolean(wfOwnerId && agent.ownerId && String(agent.ownerId) === String(wfOwnerId));
      if (!agent.isPublished || isPaidAgent) {
        if (!isOwnedByWorkflowOwner || !record.isPublished || isPaidAgent) {
          continue;
        }
      }
      const existingInstalls = Array.isArray(agent.installedBy) ? agent.installedBy : [];
      if (existingInstalls.some((e) => String(e.userId) === String(installer.ownerId))) {
        continue;
      }
      await this.prisma.agent
        .update({
          where: { id: agent.id },
          data: {
            installedBy: {
              push: {
                userId: installer.ownerId,
                userName: installer.owner.name,
                userEmail: installer.owner.email,
                installedAt: new Date(),
              },
            },
          },
        })
        .catch(() => { });
    }
  }

  async installWorkflow(idOrWorkflowId: string, userId: string) {
    if (!userId || !isValidObjectId(userId)) {
      throw new UnauthorizedException('Authentication required to install a workflow.');
    }

    const record = await this.findByWorkflowIdOrMastraId(idOrWorkflowId);
    if (!record) {
      throw new NotFoundException(`Workflow "${idOrWorkflowId}" not found.`);
    }

    const effectiveOwnerId = this.getEffectiveOwnerId(record);
    const isOwner = Boolean(effectiveOwnerId && effectiveOwnerId === String(userId));
    if (!record.isPublished && !isOwner) {
      throw new ForbiddenException('This workflow is not published in the Marketplace.');
    }

    // Enforce paid Marketplace paywall even if /workflows/:id/install is called directly
    if (!isOwner) {
      const priceNum = parseFloat(String(record.price || '').replace(/[^0-9.]/g, ''));
      if (Number.isFinite(priceNum) && priceNum > 0) {
        const purchase = await this.prisma.marketplacePurchase.findUnique({
          where: { userId_itemId: { userId: String(userId), itemId: record.workflowId } },
          select: { id: true },
        });
        if (!purchase) {
          throw new ForbiddenException(
            'This is a paid Marketplace workflow. Please complete checkout before installing.',
          );
        }
      }
    }

    const installer = await this.resolveUserIdentity(userId);
    const existingList = Array.isArray(record.installedBy) ? record.installedBy : [];
    const alreadyInstalled = existingList.some((entry) => String(entry.userId) === String(userId));

    if (alreadyInstalled) {
      await this.syncWorkflowAgentsToUserInstalledBy(record, installer);
      return { success: true, alreadyInstalled: true, workflow: record };
    }

    const updated = await this.prisma.workflow.update({
      where: { id: record.id },
      data: {
        installedBy: {
          push: {
            userId: installer.ownerId,
            userName: installer.owner.name,
            userEmail: installer.owner.email,
            installedAt: new Date(),
          },
        },
      },
    });

    await this.syncWorkflowAgentsToUserInstalledBy(updated, installer);

    void recordItemEvent(this.prisma, {
      userId,
      action: 'install',
      itemType: 'workflow',
      itemId: record.workflowId,
      itemName: record.name,
    });

    return { success: true, alreadyInstalled: false, workflow: updated };
  }

  async uninstallWorkflow(idOrWorkflowId: string, userId: string) {
    if (!userId || !isValidObjectId(userId)) {
      throw new UnauthorizedException('Authentication required to uninstall a workflow.');
    }

    const record = await this.findByWorkflowIdOrMastraId(idOrWorkflowId);
    if (!record) {
      throw new NotFoundException(`Workflow "${idOrWorkflowId}" not found.`);
    }

    const existingList = Array.isArray(record.installedBy) ? record.installedBy : [];
    const wasInstalled = existingList.some((entry) => String(entry.userId) === String(userId));
    if (!wasInstalled) {
      throw new NotFoundException(`Workflow "${idOrWorkflowId}" is not installed in your workspace.`);
    }

    const filtered = existingList.filter((entry) => String(entry.userId) !== String(userId));

    const updated = await this.prisma.workflow.update({
      where: { id: record.id },
      data: {
        installedBy: {
          set: filtered,
        },
      },
    });

    void recordItemEvent(this.prisma, {
      userId,
      action: 'uninstall',
      itemType: 'workflow',
      itemId: record.workflowId,
      itemName: record.name,
    });

    return {
      success: true,
      workflowId: record.workflowId,
      mastraWorkflowId: record.mastraWorkflowId,
      workflow: this.formatWorkflowView(updated, null, userId),
    };
  }

  formatWorkflowSummary(dbWorkflow: any, runtimeWorkflow: any = null, currentUserId?: string | null) {
    const extractOid = (val: any): string | null => {
      if (!val) return null;
      if (typeof val === 'object' && typeof val.$oid === 'string') return val.$oid;
      return String(val);
    };
    const extractDate = (val: any) => {
      if (!val) return null;
      if (typeof val === 'object' && val.$date !== undefined) return val.$date;
      return val;
    };

    const installedBy = Array.isArray(dbWorkflow?.installedBy) ? dbWorkflow.installedBy : [];
    const uid = currentUserId ? String(currentUserId) : null;
    const ownerId = extractOid(dbWorkflow?.ownerId) || extractOid(dbWorkflow?.userId);
    const isOwner = Boolean(uid && ownerId && ownerId === uid);
    const isInstalled = Boolean(uid && installedBy.some((r: any) => extractOid(r?.userId) === uid));
    const ownerName = dbWorkflow?.owner?.name || dbWorkflow?.owner?.email?.split('@')[0] || 'Creator';
    const workflowKey = dbWorkflow?.workflowId || dbWorkflow?.mastraWorkflowId || runtimeWorkflow?.id;
    const nodesCount =
      typeof dbWorkflow?.nodesCount === 'number'
        ? dbWorkflow.nodesCount
        : Array.isArray(dbWorkflow?.nodes)
          ? dbWorkflow.nodes.length
          : 0;

    const source = dbWorkflow?.source || (dbWorkflow?.mastraWorkflowId ? 'mastra' : 'studio');

    return {
      workflowId: workflowKey,
      name: dbWorkflow?.name || runtimeWorkflow?.name || workflowKey,
      description: dbWorkflow?.description ?? runtimeWorkflow?.description ?? '',
      source,
      nodesCount,
      isOwner,
      isInstalled,
      isPublished: Boolean(dbWorkflow?.isPublished),
      ...(!isOwner ? { owner: { name: ownerName } } : {}),
      createdAt: extractDate(dbWorkflow?.createdAt) || runtimeWorkflow?.createdAt || null,
    };
  }

  formatWorkflowView(dbWorkflow: any, runtimeWorkflow: any = null, currentUserId?: string | null) {
    const schema = (dbWorkflow?.schema ?? {}) as Record<string, any>;
    const installedBy = Array.isArray(dbWorkflow?.installedBy) ? dbWorkflow.installedBy : [];
    const uid = currentUserId ? String(currentUserId) : null;
    const ownerId = this.getEffectiveOwnerId(dbWorkflow);
    const isOwner = Boolean(uid && ownerId && ownerId === uid);
    const isInstalled = Boolean(uid && installedBy.some((r: any) => String(r.userId) === uid));

    const ownerName = dbWorkflow?.owner?.name || dbWorkflow?.owner?.email?.split('@')[0] || 'Creator';
    const ownerEmail = dbWorkflow?.owner?.email || '';

    const steps = runtimeWorkflow?.steps ?? schema.steps ?? {};
    const allSteps = runtimeWorkflow?.allSteps ?? schema.allSteps ?? steps;
    const stepGraph = Array.isArray(runtimeWorkflow?.stepGraph)
      ? runtimeWorkflow.stepGraph
      : Array.isArray(schema.stepGraph)
        ? schema.stepGraph
        : [];
    const stepsCount =
      steps && typeof steps === 'object' ? Object.keys(steps).length : stepGraph.length;

    const workflowKey = dbWorkflow?.workflowId || dbWorkflow?.mastraWorkflowId || runtimeWorkflow?.id;

    return {
      ...(runtimeWorkflow ?? {}),
      id: workflowKey,
      workflowId: workflowKey,
      mastraWorkflowId: dbWorkflow?.mastraWorkflowId || runtimeWorkflow?.id || null,
      dbId: dbWorkflow?.id || null,
      name: dbWorkflow?.name || runtimeWorkflow?.name || workflowKey,
      description: dbWorkflow?.description ?? runtimeWorkflow?.description ?? '',
      category: dbWorkflow?.category || schema.category || 'Workflow',
      price: dbWorkflow?.price || 'Free',
      rating: dbWorkflow?.rating || '5.0',
      tags: Array.isArray(dbWorkflow?.tags) ? dbWorkflow.tags : [],
      version: dbWorkflow?.version || '1.0.0',
      origin: runtimeWorkflow?.origin || dbWorkflow?.origin || (dbWorkflow?.mastraWorkflowId ? 'code' : 'studio'),
      isProcessorWorkflow: Boolean(runtimeWorkflow?.isProcessorWorkflow ?? schema.isProcessorWorkflow),
      inputSchema: runtimeWorkflow?.inputSchema ?? schema.inputSchema ?? null,
      outputSchema: runtimeWorkflow?.outputSchema ?? schema.outputSchema ?? null,
      stateSchema: runtimeWorkflow?.stateSchema ?? schema.stateSchema ?? null,
      metadata: runtimeWorkflow?.metadata ?? schema.metadata ?? {},
      options: runtimeWorkflow?.options ?? schema.options ?? {},
      steps,
      allSteps,
      stepGraph,
      stepsCount,
      nodes: Array.isArray(dbWorkflow?.nodes) ? dbWorkflow.nodes : [],
      edges: Array.isArray(dbWorkflow?.edges) ? dbWorkflow.edges : [],
      userId: ownerId,
      ownerId,
      organizationId: dbWorkflow?.organizationId ? String(dbWorkflow.organizationId) : null,
      owner: {
        name: ownerName,
        ...(isOwner ? { email: ownerEmail } : {}),
      },
      username: ownerName,
      isOwner,
      isInstalled,
      isPublished: Boolean(dbWorkflow?.isPublished),
      isPublishedToMarketplace: Boolean(dbWorkflow?.isPublished),
      publishedAt: dbWorkflow?.publishedAt || null,
      lastPublishedAt: dbWorkflow?.lastPublishedAt || null,
      ...(isOwner
        ? {
            installedBy: installedBy.map((r: any) => ({
              userId: String(r.userId),
              userName: r.userName || '',
              installedAt: r.installedAt,
            })),
          }
        : {}),
      installedCount: installedBy.length,
      clonedFrom: dbWorkflow?.clonedFrom || null,
      source: dbWorkflow?.source || (dbWorkflow?.mastraWorkflowId ? 'mastra' : 'studio'),
      createdAt: dbWorkflow?.createdAt || runtimeWorkflow?.createdAt || null,
      updatedAt: dbWorkflow?.updatedAt || runtimeWorkflow?.updatedAt || null,
    };
  }
}
