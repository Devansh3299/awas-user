import { Injectable, NotFoundException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateThreadDto } from './dto/create-thread.dto';
import { CreateMessageDto } from './dto/create-message.dto';
import { SyncThreadDto } from './dto/sync-chat.dto';
import { randomUUID } from 'crypto';
import { touchUserLastActive } from '../admin/admin-activity.util';

@Injectable()
export class ChatService {
  constructor(private prisma: PrismaService) {}

  private get chatThreadModel(): any {
    return (this.prisma as any).chatThread;
  }

  private get chatMessageModel(): any {
    return (this.prisma as any).chatMessage;
  }

  /**
   * List threads for a specific user, with optional filters for type, agentId, or workflowId.
   */
  async getThreads(userId: string, filters?: { type?: string; agentId?: string; workflowId?: string }) {
    const where: any = { userId };

    if (filters?.workflowId) {
      where.workflowId = filters.workflowId;
    } else {
      if (filters?.type) {
        where.type = filters.type;
      }
      if (filters?.agentId) {
        where.agentId = filters.agentId;
      }
    }

    const threads = await this.chatThreadModel.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      include: {
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });

    return threads.map((t: any) => ({
      id: t.id,
      threadId: t.threadId,
      title: t.title,
      type: t.type,
      agentId: t.agentId,
      workflowId: t.workflowId,
      metadata: t.metadata,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      lastMessage: t.messages?.[0] || null,
    }));
  }

  /**
   * Retrieve a single thread with all its messages ordered chronologically.
   */
  async getThread(userId: string, threadId: string) {
    const thread = await this.chatThreadModel.findFirst({
      where: {
        threadId,
        userId,
      },
      include: {
        messages: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!thread) {
      throw new NotFoundException(`Chat thread '${threadId}' not found.`);
    }

    return thread;
  }

  /**
   * Create or fetch a thread for the given user, agent, or workflow.
   */
  async createOrGetThread(userId: string, dto: CreateThreadDto) {
    const targetThreadId = dto.threadId || `thread-${randomUUID()}`;

    const existing = await this.chatThreadModel.findFirst({
      where: { threadId: targetThreadId },
    });

    if (existing) {
      if (existing.userId !== userId) {
        throw new ForbiddenException('Access denied to this chat thread.');
      }
      const dataToUpdate: any = {};
      if (dto.workflowId && existing.workflowId !== dto.workflowId) {
        dataToUpdate.workflowId = dto.workflowId;
        dataToUpdate.type = 'workflow';
      }
      if (dto.agentId && !existing.agentId) {
        dataToUpdate.agentId = dto.agentId;
      }
      if (dto.title && (!existing.title || existing.title === 'New Chat')) {
        dataToUpdate.title = dto.title;
      }
      if (Object.keys(dataToUpdate).length > 0) {
        return this.chatThreadModel.update({
          where: { id: existing.id },
          data: dataToUpdate,
        });
      }
      return existing;
    }

    let defaultTitle = dto.title || 'New Chat';
    if (!dto.title) {
      if (dto.workflowId) {
        defaultTitle = `Workflow Chat (${dto.workflowId})`;
      } else if (dto.agentId && dto.agentId !== 'studio-chat-agent') {
        defaultTitle = `Chat with ${dto.agentId}`;
      }
    }

    return this.chatThreadModel.create({
      data: {
        threadId: targetThreadId,
        title: defaultTitle,
        type: dto.type || (dto.workflowId ? 'workflow' : dto.agentId ? 'agent' : 'studio'),
        userId,
        agentId: dto.agentId || null,
        workflowId: dto.workflowId || null,
        metadata: dto.metadata || {},
      },
    });
  }

  /**
   * Update thread metadata or title.
   */
  async updateThread(userId: string, threadId: string, dto: Partial<CreateThreadDto>) {
    const thread = await this.chatThreadModel.findFirst({
      where: { threadId, userId },
    });

    if (!thread) {
      throw new NotFoundException(`Chat thread '${threadId}' not found.`);
    }

    const dataToUpdate: any = {};
    if (dto.title !== undefined) dataToUpdate.title = dto.title;
    if (dto.metadata !== undefined) dataToUpdate.metadata = dto.metadata;

    return this.chatThreadModel.update({
      where: { id: thread.id },
      data: dataToUpdate,
    });
  }

  /**
   * Delete a thread and all associated messages.
   */
  async deleteThread(userId: string, threadId: string) {
    const thread = await this.chatThreadModel.findFirst({
      where: { threadId, userId },
    });

    if (!thread) {
      throw new NotFoundException(`Chat thread '${threadId}' not found.`);
    }

    // Cascade delete messages then thread
    await this.chatMessageModel.deleteMany({
      where: { chatThreadId: thread.id },
    });

    await this.chatThreadModel.delete({
      where: { id: thread.id },
    });

    return { success: true, deletedThreadId: threadId };
  }

  /**
   * Save or update a message in a thread.
   * If messageId matches an existing message in this thread, it updates it (handles streaming chunks & token usage).
   */
  async saveMessage(userId: string, threadId: string, dto: CreateMessageDto) {
    let thread = await this.chatThreadModel.findFirst({
      where: { threadId, userId },
    });

    // Auto-create thread if it doesn't exist yet
    if (!thread) {
      thread = await this.createOrGetThread(userId, {
        threadId,
        title: dto.role === 'user' && dto.content ? dto.content.slice(0, 40) : 'New Chat',
        workflowId: dto.workflowId,
        agentId: dto.agentId,
        type: dto.workflowId ? 'workflow' : (dto.agentId && dto.agentId !== 'studio-chat-agent' ? 'agent' : 'studio'),
      });
    } else if (dto.workflowId && !thread.workflowId) {
      thread = await this.chatThreadModel.update({
        where: { id: thread.id },
        data: {
          workflowId: dto.workflowId,
          type: 'workflow',
        },
      });
    }

    const clientMsgId = dto.messageId || `msg-${randomUUID()}`;

    // Check if message with this messageId already exists in this thread
    const existingMsg = await this.chatMessageModel.findFirst({
      where: {
        chatThreadId: thread.id,
        messageId: clientMsgId,
      },
    });

    let savedMsg;
    if (existingMsg) {
      savedMsg = await this.chatMessageModel.update({
        where: { id: existingMsg.id },
        data: {
          content: dto.content !== undefined ? dto.content : existingMsg.content,
          reasoning: dto.reasoning !== undefined ? dto.reasoning : existingMsg.reasoning,
          toolCalls: dto.toolCalls !== undefined ? dto.toolCalls : existingMsg.toolCalls,
          usage: dto.usage !== undefined ? dto.usage : existingMsg.usage,
          feedback: dto.feedback !== undefined ? dto.feedback : existingMsg.feedback,
          metadata: dto.metadata !== undefined ? dto.metadata : existingMsg.metadata,
        },
      });
    } else {
      savedMsg = await this.chatMessageModel.create({
        data: {
          messageId: clientMsgId,
          chatThreadId: thread.id,
          role: dto.role,
          content: dto.content || '',
          reasoning: dto.reasoning || null,
          toolCalls: dto.toolCalls || null,
          usage: dto.usage || null,
          feedback: dto.feedback || null,
          metadata: dto.metadata || null,
        },
      });

      const threadUpdateData: Record<string, any> = { updatedAt: new Date() };
      if (dto.role === 'user') {
        void touchUserLastActive(this.prisma, userId);
      }
      // If this is the first user message and the thread still has a generic name, give it a helpful title
      if (dto.role === 'user' && dto.content && (!thread.title || thread.title === 'New Chat')) {
        const smartTitle = dto.content.trim().slice(0, 48);
        if (smartTitle) {
          threadUpdateData.title = smartTitle;
        }
      }
      await this.chatThreadModel.update({
        where: { id: thread.id },
        data: threadUpdateData,
      });

      return savedMsg;
    }

    // Touch thread updatedAt
    await this.chatThreadModel.update({
      where: { id: thread.id },
      data: { updatedAt: new Date() },
    });

    return savedMsg;
  }

  /**
   * Update feedback ('positive' | 'negative' | null) on a persisted message.
   */
  async updateMessageFeedback(
    userId: string,
    threadId: string,
    messageId: string,
    feedback: string | null,
  ) {
    const thread = await this.chatThreadModel.findFirst({
      where: { threadId, userId },
    });

    if (!thread) {
      throw new NotFoundException(`Chat thread '${threadId}' not found.`);
    }

    const normalizedFeedback =
      feedback === 'positive' || feedback === 'negative' ? feedback : null;

    let existingMsg = await this.chatMessageModel.findFirst({
      where: {
        chatThreadId: thread.id,
        messageId,
      },
    });

    if (!existingMsg && /^[a-f0-9]{24}$/i.test(messageId)) {
      existingMsg = await this.chatMessageModel.findFirst({
        where: {
          chatThreadId: thread.id,
          id: messageId,
        },
      });
    }

    if (!existingMsg) {
      throw new NotFoundException(`Message '${messageId}' not found in thread '${threadId}'.`);
    }

    const updated = await this.chatMessageModel.update({
      where: { id: existingMsg.id },
      data: { feedback: normalizedFeedback },
    });

    return {
      ok: true,
      id: updated.id,
      messageId: updated.messageId,
      feedback: updated.feedback,
    };
  }

  /**
   * Clear all messages in a thread without deleting the thread itself.
   */
  async clearMessages(userId: string, threadId: string) {
    const thread = await this.chatThreadModel.findFirst({
      where: { threadId, userId },
    });

    if (!thread) {
      throw new NotFoundException(`Chat thread '${threadId}' not found.`);
    }

    await this.chatMessageModel.deleteMany({
      where: { chatThreadId: thread.id },
    });

    await this.chatThreadModel.update({
      where: { id: thread.id },
      data: { updatedAt: new Date() },
    });

    return { success: true, clearedThreadId: threadId };
  }

  /**
   * Sync a complete thread with an array of messages (bulk save / migration from local state).
   */
  async syncThread(userId: string, dto: SyncThreadDto) {
    let thread = await this.chatThreadModel.findFirst({
      where: { threadId: dto.threadId },
    });

    if (thread) {
      if (thread.userId !== userId) {
        throw new ForbiddenException('Access denied to this chat thread.');
      }
      const dataToUpdate: any = {};
      if (dto.title) dataToUpdate.title = dto.title;
      if (dto.metadata) dataToUpdate.metadata = dto.metadata;
      if (dto.workflowId && (!thread.workflowId || thread.workflowId !== dto.workflowId)) {
        dataToUpdate.workflowId = dto.workflowId;
        dataToUpdate.type = 'workflow';
      }
      if (dto.agentId && !thread.agentId) {
        dataToUpdate.agentId = dto.agentId;
      }
      if (Object.keys(dataToUpdate).length > 0) {
        dataToUpdate.updatedAt = new Date();
        thread = await this.chatThreadModel.update({
          where: { id: thread.id },
          data: dataToUpdate,
        });
      }
    } else {
      thread = await this.chatThreadModel.create({
        data: {
          threadId: dto.threadId,
          title: dto.title || 'Chat',
          type: dto.type || (dto.workflowId ? 'workflow' : dto.agentId ? 'agent' : 'studio'),
          userId,
          agentId: dto.agentId || null,
          workflowId: dto.workflowId || null,
          metadata: dto.metadata || {},
        },
      });
    }

    // Batch-upsert messages (1 read + 1 bulk createMany + chunked updates; dedupe duplicate messageIds in batch)
    const dedupedIncoming = new Map<string, any>();
    for (const msg of dto.messages || []) {
      const resolvedMsgId = msg.id || msg.messageId || `msg-${randomUUID()}`;
      dedupedIncoming.set(resolvedMsgId, { ...msg, resolvedMsgId });
    }
    const incomingMessages = Array.from(dedupedIncoming.values());

    if (incomingMessages.length > 0) {
      const incomingIds = incomingMessages.map((m) => m.resolvedMsgId);
      const existingList = await this.chatMessageModel.findMany({
        where: {
          chatThreadId: thread.id,
          messageId: { in: incomingIds },
        },
      });
      const existingByMsgId = new Map<string, any>(
        existingList.map((e: any) => [e.messageId, e]),
      );

      const toCreate: any[] = [];
      const toUpdate: Array<{ id: string; data: any }> = [];

      for (const msg of incomingMessages) {
        const existing = existingByMsgId.get(msg.resolvedMsgId);
        if (existing) {
          const nextContent = msg.content ?? existing.content;
          const nextReasoning = msg.reasoning ?? existing.reasoning;
          const nextToolCalls = msg.toolCalls ?? existing.toolCalls;
          const nextUsage = msg.usage ?? existing.usage;
          const nextFeedback = msg.feedback ?? existing.feedback;
          const nextMetadata = msg.metadata ?? existing.metadata;
          const changed =
            nextContent !== existing.content ||
            nextReasoning !== existing.reasoning ||
            nextFeedback !== existing.feedback ||
            JSON.stringify(nextToolCalls) !== JSON.stringify(existing.toolCalls) ||
            JSON.stringify(nextUsage) !== JSON.stringify(existing.usage) ||
            JSON.stringify(nextMetadata) !== JSON.stringify(existing.metadata);
          if (changed) {
            toUpdate.push({
              id: existing.id,
              data: {
                content: nextContent,
                reasoning: nextReasoning,
                toolCalls: nextToolCalls,
                usage: nextUsage,
                feedback: nextFeedback,
                metadata: nextMetadata,
              },
            });
          }
        } else {
          toCreate.push({
            messageId: msg.resolvedMsgId,
            chatThreadId: thread.id,
            role: msg.role || 'user',
            content: msg.content || '',
            reasoning: msg.reasoning || null,
            toolCalls: msg.toolCalls || null,
            usage: msg.usage || null,
            feedback: msg.feedback || null,
            metadata: msg.metadata || null,
            createdAt: msg.timestamp ? new Date(msg.timestamp) : new Date(),
          });
        }
      }

      if (toCreate.length > 0) {
        await this.chatMessageModel.createMany({ data: toCreate });
        if (toCreate.some((m) => m.role === 'user')) {
          void touchUserLastActive(this.prisma, userId);
        }
      }
      if (toUpdate.length > 0) {
        const CHUNK_SIZE = 10;
        for (let i = 0; i < toUpdate.length; i += CHUNK_SIZE) {
          await Promise.all(
            toUpdate
              .slice(i, i + CHUNK_SIZE)
              .map((u) => this.chatMessageModel.update({ where: { id: u.id }, data: u.data })),
          );
        }
      }
    }

    return this.getThread(userId, thread.threadId);
  }
}
