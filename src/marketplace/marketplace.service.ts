import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  UnauthorizedException,
  BadRequestException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AgentMetadataService, isValidObjectId } from '../agents/agent-metadata.service';
import { AgentsService } from '../agents/agents.service';
import { WorkflowMetadataService } from '../workflows/workflow-metadata.service';
import { generateInvoiceNumber } from '../common/invoice-number.util';
import { PublishMarketplaceItemDto } from './dto/publish-marketplace-item.dto';

@Injectable()
export class MarketplaceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly agentMetadata: AgentMetadataService,
    private readonly agentsService: AgentsService,
    private readonly workflowMetadata: WorkflowMetadataService,
  ) {}

  private sanitizeLegacyMarketplaceItem(item: any, currentUserId?: string | null) {
    const uid = currentUserId ? String(currentUserId) : null;
    const ownerId = item?.userId ? String(item.userId) : null;
    const isOwner = Boolean(uid && ownerId && ownerId === uid);
    const { userEmail, ...rest } = item || {};
    return {
      ...rest,
      isOwner,
      ...(isOwner && userEmail ? { userEmail } : {}),
    };
  }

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
        ...(uid && ownerId && ownerId === uid ? { email: ownerEmail } : {}),
      },
      username: handle,
      displayName: ownerName,
      ...(uid && ownerId && ownerId === uid ? { userEmail: ownerEmail } : {}),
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
        ...(uid && ownerId && ownerId === uid ? { email: ownerEmail } : {}),
      },
      username: handle,
      displayName: ownerName,
      ...(uid && ownerId && ownerId === uid ? { userEmail: ownerEmail } : {}),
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

    let legacyItems = (legacyWorkflowItems as any[])
      .filter((item) => !seenWfIds.has(item.itemId))
      .map((item) => this.sanitizeLegacyMarketplaceItem(item, currentUserId));
    if (filters?.search) {
      const q = filters.search.toLowerCase();
      legacyItems = legacyItems.filter(
        (item: any) =>
          item.name?.toLowerCase().includes(q) ||
          item.description?.toLowerCase().includes(q) ||
          item.username?.toLowerCase().includes(q),
      );
    }

    const combined = [...agentItems, ...workflowItems, ...legacyItems];
    return this.enrichMarketplaceItems(combined, currentUserId);
  }

  private parsePriceUsd(price?: string | null): number {
    if (!price) return 0;
    const lower = String(price).trim().toLowerCase();
    if (!lower || lower === 'free' || lower === '0' || lower === '$0') return 0;
    const match = lower.match(/(\d+(?:\.\d+)?)/);
    return match ? Number(match[1]) : 0;
  }

  private async enrichMarketplaceItems(items: any[], currentUserId?: string | null) {
    if (!items.length) return items;
    const itemIds = items.map((i) => i.itemId || i.id).filter(Boolean);

    const [reviews, purchases] = await Promise.all([
      this.prisma.marketplaceReview.findMany({
        where: { itemId: { in: itemIds } },
      }),
      currentUserId
        ? this.prisma.marketplacePurchase.findMany({
            where: { userId: String(currentUserId), itemId: { in: itemIds } },
          })
        : Promise.resolve([]),
    ]);

    const reviewMap = new Map<string, { sum: number; count: number; userRating: number | null }>();
    for (const r of reviews) {
      const entry = reviewMap.get(r.itemId) || { sum: 0, count: 0, userRating: null };
      entry.sum += r.rating;
      entry.count += 1;
      if (currentUserId && String(r.userId) === String(currentUserId)) {
        entry.userRating = r.rating;
      }
      reviewMap.set(r.itemId, entry);
    }

    const purchasedSet = new Set(purchases.map((p) => p.itemId));

    return items.map((item) => {
      const key = item.itemId || item.id;
      const rev = reviewMap.get(key);
      const priceUsd = this.parsePriceUsd(item.price);
      const isPurchased =
        priceUsd === 0 || Boolean(item.isOwner) || purchasedSet.has(key);
      return {
        ...item,
        priceUsd,
        creditsCost: Math.ceil(priceUsd * 100),
        isPurchased,
        rating: rev && rev.count > 0 ? (rev.sum / rev.count).toFixed(1) : null,
        reviewCount: rev?.count ?? 0,
        userRating: rev?.userRating ?? null,
      };
    });
  }

  private async ensurePaidItemUnlocked(
    itemId: string,
    price: string | null | undefined,
    ownerId: string | null | undefined,
    userId: string,
  ) {
    const priceUsd = this.parsePriceUsd(price);
    if (priceUsd <= 0) return;
    if (ownerId && String(ownerId) === String(userId)) return;

    const existingPurchase = await this.prisma.marketplacePurchase.findUnique({
      where: { userId_itemId: { userId: String(userId), itemId } },
    });
    if (!existingPurchase) {
      throw new HttpException(
        `Purchase required ($${priceUsd.toFixed(2)}) before installing this item.`,
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
  }

  async purchaseItem(
    itemId: string,
    authUser: any,
    paymentMethod: 'credits' | 'card' = 'credits',
  ) {
    if (!authUser?.id) {
      throw new UnauthorizedException('Authentication required to purchase marketplace items.');
    }
    const userId = String(authUser.id);

    const agent = await this.agentMetadata.findByMastraIdOrId(itemId);
    const wf = !agent ? await this.workflowMetadata.findByWorkflowIdOrMastraId(itemId) : null;
    const legacyItem =
      !agent && !wf
        ? await this.prisma.marketplaceItem.findFirst({
            where: isValidObjectId(itemId) ? { OR: [{ itemId }, { id: itemId }] } : { itemId },
          })
        : null;

    if (!agent && !wf && !legacyItem) {
      throw new NotFoundException(`Published marketplace item "${itemId}" not found.`);
    }
    const isPublished = agent
      ? Boolean(agent.isPublished)
      : wf
        ? Boolean(wf.isPublished)
        : Boolean(legacyItem!.isPublished);
    const itemOwner = agent
      ? agent.ownerId
      : wf
        ? wf.ownerId || wf.userId
        : legacyItem!.userId;
    if (!isPublished && (!itemOwner || String(itemOwner) !== userId)) {
      throw new ForbiddenException('This item is not published in the Marketplace.');
    }

    const canonicalId = agent
      ? agent.mastraAgentId
      : wf
        ? wf.workflowId
        : legacyItem!.itemId;
    const itemType = agent
      ? 'agent'
      : wf
        ? 'workflow'
        : legacyItem!.type === 'agent'
          ? 'agent'
          : 'workflow';
    const itemName = agent ? agent.name : wf ? wf.name : legacyItem!.name;
    const priceStr = agent ? agent.price : wf ? wf.price : legacyItem!.price;
    const ownerId = itemOwner;
    const priceUsd = this.parsePriceUsd(priceStr);

    if (priceUsd <= 0 || (ownerId && String(ownerId) === userId)) {
      return this.installItem(canonicalId, authUser);
    }

    const existingPurchase = await this.prisma.marketplacePurchase.findUnique({
      where: { userId_itemId: { userId, itemId: canonicalId } },
    });
    if (existingPurchase) {
      return this.installItem(canonicalId, authUser);
    }

    const creditsCost = Math.ceil(priceUsd * 100);
    let creditsCharged = 0;

    if (paymentMethod === 'credits') {
      // Atomic conditional decrement to prevent negative-balance TOCTOU races
      const deducted = await this.prisma.user.updateMany({
        where: { id: userId, tokenBalance: { gte: creditsCost } },
        data: { tokenBalance: { decrement: creditsCost } },
      });
      if (deducted.count === 0) {
        const user = await this.prisma.user.findUnique({
          where: { id: userId },
          select: { tokenBalance: true },
        });
        const currentBalance = user?.tokenBalance ?? 0;
        throw new BadRequestException(
          `Insufficient workspace credits: requires ${creditsCost.toLocaleString()} credits, available ${currentBalance.toLocaleString()}. Top up credits in Billing or pay with a saved card.`,
        );
      }
      const updatedUser = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { tokenBalance: true },
      });
      creditsCharged = creditsCost;
      await this.prisma.creditTransaction.create({
        data: {
          userId,
          type: 'purchase',
          amount: -creditsCost,
          balanceAfter: updatedUser?.tokenBalance ?? 0,
          description: `Marketplace purchase: ${itemName}`,
          referenceId: canonicalId,
        },
      });
    } else if (paymentMethod === 'card') {
      const savedCard = await this.prisma.paymentMethod.findFirst({
        where: { userId },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
      });
      if (!savedCard) {
        throw new BadRequestException(
          'No saved payment method on file. Please add a card in Billing or pay using workspace credits.',
        );
      }
    } else {
      throw new BadRequestException('Invalid payment method');
    }

    const now = new Date();
    const invoiceNumber = generateInvoiceNumber();
    const invoice = await this.prisma.invoice.create({
      data: {
        invoiceNumber,
        userId,
        description: `Marketplace Purchase: ${itemName}`,
        periodLabel: now.toLocaleString('en-US', { month: 'long', year: 'numeric' }),
        amountUsd: priceUsd,
        status: 'Paid',
        lineItems: [
          {
            description: `${itemName} (${itemType}) — ${paymentMethod === 'credits' ? `${creditsCost.toLocaleString()} credits` : 'Saved Card'}`,
            quantity: 1,
            unitPriceUsd: priceUsd,
            totalUsd: priceUsd,
          },
        ],
      },
    });

    let purchase;
    try {
      purchase = await this.prisma.marketplacePurchase.create({
        data: {
          userId,
          itemId: canonicalId,
          itemType,
          itemName,
          amountUsd: priceUsd,
          creditsCharged,
          paymentMethod,
          invoiceId: invoice.id,
        },
      });
    } catch (err: any) {
      // Concurrent duplicate purchase race: refund credits and clean up duplicate invoice
      if (creditsCharged > 0) {
        const refundedUser = await this.prisma.user
          .update({
            where: { id: userId },
            data: { tokenBalance: { increment: creditsCharged } },
            select: { tokenBalance: true },
          })
          .catch(() => null);
        await this.prisma.creditTransaction
          .create({
            data: {
              userId,
              type: 'refund',
              amount: creditsCharged,
              balanceAfter: refundedUser?.tokenBalance ?? 0,
              description: `Refund duplicate marketplace purchase: ${itemName}`,
              referenceId: canonicalId,
            },
          })
          .catch(() => {});
      }
      await this.prisma.invoice.delete({ where: { id: invoice.id } }).catch(() => {});
      if (err?.code === 'P2002') {
        return this.installItem(canonicalId, authUser);
      }
      throw err;
    }

    const installResult = await this.installItem(canonicalId, authUser);
    return {
      ...installResult,
      purchased: true,
      purchase,
      invoiceNumber: invoice.invoiceNumber,
    };
  }

  async submitReview(
    itemId: string,
    authUser: any,
    body: { rating: number; comment?: string },
  ) {
    if (!authUser?.id) {
      throw new UnauthorizedException('Authentication required to review items.');
    }
    const ratingNum = Math.round(Number(body?.rating));
    if (!Number.isFinite(ratingNum) || ratingNum < 1 || ratingNum > 5) {
      throw new BadRequestException('Rating must be an integer between 1 and 5.');
    }

    const agent = await this.agentMetadata.findByMastraIdOrId(itemId);
    const wf = !agent ? await this.workflowMetadata.findByWorkflowIdOrMastraId(itemId) : null;
    if (!agent && !wf) {
      throw new NotFoundException(`Marketplace item "${itemId}" not found.`);
    }
    const reviewItemPublished = agent ? Boolean(agent.isPublished) : Boolean(wf!.isPublished);
    if (!reviewItemPublished) {
      throw new ForbiddenException('Reviews are only allowed on published Marketplace items.');
    }

    const canonicalId = agent ? agent.mastraAgentId : wf!.workflowId;
    const itemType = agent ? 'agent' : 'workflow';

    const review = await this.prisma.marketplaceReview.upsert({
      where: { userId_itemId: { userId: String(authUser.id), itemId: canonicalId } },
      update: { rating: ratingNum, comment: body?.comment?.trim() || null },
      create: {
        userId: String(authUser.id),
        itemId: canonicalId,
        itemType,
        rating: ratingNum,
        comment: body?.comment?.trim() || null,
      },
    });

    const allReviews = await this.prisma.marketplaceReview.findMany({
      where: { itemId: canonicalId },
      select: { rating: true },
    });
    const avg =
      allReviews.length > 0
        ? (
            allReviews.reduce((acc, r) => acc + r.rating, 0) / allReviews.length
          ).toFixed(1)
        : null;

    if (avg) {
      if (agent) {
        await this.prisma.agent.update({
          where: { id: agent.id },
          data: { rating: avg },
        });
      } else if (wf) {
        await this.prisma.workflow.update({
          where: { id: wf.id },
          data: { rating: avg },
        });
      }
    }

    return {
      success: true,
      rating: avg,
      reviewCount: allReviews.length,
      review,
    };
  }

  async listReviews(itemId: string) {
    let canonicalId = itemId;
    const agent = await this.agentMetadata.findByMastraIdOrId(itemId);
    if (agent) {
      canonicalId = agent.mastraAgentId;
    } else {
      const wf = await this.workflowMetadata.findByWorkflowIdOrMastraId(itemId);
      if (wf) canonicalId = wf.workflowId;
    }
    const candidateIds = Array.from(new Set([canonicalId, itemId]));
    const reviews = await this.prisma.marketplaceReview.findMany({
      where: { itemId: candidateIds.length > 1 ? { in: candidateIds } : canonicalId },
      include: { user: { select: { name: true, email: true } } },
      orderBy: { updatedAt: 'desc' },
    });
    return reviews.map((r) => ({
      id: r.id,
      rating: r.rating,
      comment: r.comment || '',
      authorName: r.user?.name || r.user?.email?.split('@')[0] || 'User',
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  }

  async findOne(itemId: string, currentUserId?: string | null) {
    const agent = await this.agentMetadata.findByMastraIdOrId(itemId);
    if (agent && agent.isPublished) {
      const [enriched] = await this.enrichMarketplaceItems(
        [this.formatPublishedAgentAsMarketplaceItem(agent, currentUserId)],
        currentUserId,
      );
      return enriched;
    }

    const wf = await this.workflowMetadata.findByWorkflowIdOrMastraId(itemId);
    if (wf && wf.isPublished) {
      const [enriched] = await this.enrichMarketplaceItems(
        [this.formatPublishedWorkflowAsMarketplaceItem(wf, currentUserId)],
        currentUserId,
      );
      return enriched;
    }

    const wfItem = await this.prisma.marketplaceItem.findFirst({
      where: {
        ...(isValidObjectId(itemId) ? { OR: [{ itemId }, { id: itemId }] } : { itemId }),
        isPublished: true,
      },
    });
    if (wfItem) {
      const [enriched] = await this.enrichMarketplaceItems(
        [this.sanitizeLegacyMarketplaceItem(wfItem, currentUserId)],
        currentUserId,
      );
      return enriched;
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
    if (!existing.userId || String(existing.userId) !== String(authUser.id)) {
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
      await this.ensurePaidItemUnlocked(
        agent.mastraAgentId,
        agent.price,
        agent.ownerId,
        String(authUser.id),
      );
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
      await this.ensurePaidItemUnlocked(
        wf.workflowId,
        wf.price,
        wf.ownerId || wf.userId,
        String(authUser.id),
      );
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

    await this.ensurePaidItemUnlocked(
      mpItem.itemId,
      mpItem.price,
      ownerUserId,
      String(authUser.id),
    );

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
      const isOwner = Boolean(agent.ownerId && String(agent.ownerId) === String(authUser.id));
      const isInstalled = Array.isArray(agent.installedBy) &&
        agent.installedBy.some((e: any) => String(e.userId) === String(authUser.id));
      if (!agent.isPublished && !isOwner && !isInstalled) {
        throw new ForbiddenException('You do not have permission to request updates for this agent.');
      }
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
      const wfOwner = wf.ownerId || wf.userId;
      const isOwner = Boolean(wfOwner && String(wfOwner) === String(authUser.id));
      const isInstalled = Array.isArray(wf.installedBy) &&
        wf.installedBy.some((e: any) => String(e.userId) === String(authUser.id));
      if (!wf.isPublished && !isOwner && !isInstalled) {
        throw new ForbiddenException('You do not have permission to request updates for this workflow.');
      }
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
