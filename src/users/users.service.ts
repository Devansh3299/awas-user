import { Injectable, ConflictException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class UsersService {
  constructor(private prisma: PrismaService) {}

  private normalizeEmail(email: string): string {
    return String(email || '').trim().toLowerCase();
  }

  async create(email: string, passwordHash: string, role: string = 'user', name?: string) {
    const normalizedEmail = this.normalizeEmail(email);
    const existing = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException('Email already registered');
    }
    return this.prisma.user.create({
      data: {
        email: normalizedEmail,
        passwordHash,
        role,
        ...(name?.trim() ? { name: name.trim() } : {}),
      },
    });
  }

  async findByEmail(email: string) {
    const normalizedEmail = this.normalizeEmail(email);
    return (
      (await this.prisma.user.findUnique({ where: { email: normalizedEmail } })) ||
      (normalizedEmail !== email
        ? await this.prisma.user.findUnique({ where: { email } })
        : null)
    );
  }

  async findById(id: string) {
    return this.prisma.user.findUnique({
      where: { id },
    });
  }
}
