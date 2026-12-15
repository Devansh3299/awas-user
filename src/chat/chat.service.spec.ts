import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ChatService } from './chat.service';

describe('ChatService', () => {
  let service: ChatService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      chatThread: {
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        findMany: jest.fn(),
      },
      chatMessage: {
        findMany: jest.fn(),
        createMany: jest.fn(),
        update: jest.fn(),
      },
    };
    service = new ChatService(prisma);
  });

  it('rejects access when creating/opening a thread owned by another user', async () => {
    prisma.chatThread.findFirst.mockResolvedValue({
      id: 'db-t1',
      threadId: 'thread-foreign',
      userId: 'user-b',
      title: 'Private Thread',
    });

    await expect(
      service.createOrGetThread('user-a', { threadId: 'thread-foreign' } as any),
    ).rejects.toThrow(ForbiddenException);
  });

  it('throws NotFoundException when fetching a thread not owned by caller', async () => {
    prisma.chatThread.findFirst.mockResolvedValue(null);
    await expect(service.getThread('user-a', 'missing-thread')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('deduplicates duplicate messageIds inside a single syncThread payload', async () => {
    prisma.chatThread.findFirst
      .mockResolvedValueOnce({
        id: 'db-t1',
        threadId: 'thread-1',
        userId: 'user-a',
        title: 'Test Thread',
      })
      .mockResolvedValueOnce({
        id: 'db-t1',
        threadId: 'thread-1',
        userId: 'user-a',
        title: 'Test Thread',
        messages: [],
      });
    prisma.chatMessage.findMany.mockResolvedValue([]);
    prisma.chatMessage.createMany.mockResolvedValue({ count: 1 });
    prisma.chatThread.update.mockResolvedValue({});

    await service.syncThread('user-a', {
      threadId: 'thread-1',
      messages: [
        { messageId: 'dup-1', role: 'user', content: 'first draft' },
        { messageId: 'dup-1', role: 'user', content: 'final draft' },
      ],
    } as any);

    expect(prisma.chatMessage.createMany).toHaveBeenCalledTimes(1);
    const inserted = prisma.chatMessage.createMany.mock.calls[0][0].data;
    expect(inserted).toHaveLength(1);
    expect(inserted[0].messageId).toBe('dup-1');
    expect(inserted[0].content).toBe('final draft');
  });
});
