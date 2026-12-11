import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ResourcesService } from './resources.service';

describe('ResourcesService', () => {
  let service: ResourcesService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      resource: {
        count: jest.fn().mockResolvedValue(5),
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    service = new ResourcesService(prisma);
  });

  it('checks system seeding only once per service lifecycle (avoids count() per GET)', async () => {
    await service.findAll('507f1f77bcf86cd799439011');
    await service.findAll('507f1f77bcf86cd799439011');
    expect(prisma.resource.count).toHaveBeenCalledTimes(1);
    expect(prisma.resource.findMany).toHaveBeenCalledTimes(2);
  });

  it('rejects malformed ObjectIds cleanly with NotFoundException', async () => {
    await expect(service.toggleBookmark('u-1', 'bad-id')).rejects.toThrow(NotFoundException);
    await expect(service.remove('u-1', 'bad-id')).rejects.toThrow(NotFoundException);
    expect(prisma.resource.findUnique).not.toHaveBeenCalled();
  });

  it('blocks bookmarking or deleting another user private resource with ForbiddenException', async () => {
    const validId = '507f1f77bcf86cd799439011';
    prisma.resource.findUnique.mockResolvedValue({
      id: validId,
      isSystem: false,
      userId: 'owner-user',
      bookmarkedBy: [],
    });

    await expect(service.toggleBookmark('other-user', validId)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(service.remove('other-user', validId)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('blocks deleting system resources even by authenticated users', async () => {
    const validId = '507f1f77bcf86cd799439012';
    prisma.resource.findUnique.mockResolvedValue({
      id: validId,
      isSystem: true,
      userId: null,
      bookmarkedBy: [],
    });

    await expect(service.remove('user-a', validId)).rejects.toThrow(ForbiddenException);
  });
});
