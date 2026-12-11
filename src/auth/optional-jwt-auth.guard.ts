import { ExecutionContext, Injectable, Optional } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { PrismaService } from '../prisma/prisma.service';
import { authenticatePatToken } from './pat-auth.util';

@Injectable()
export class OptionalJwtAuthGuard extends AuthGuard('jwt') {
  constructor(@Optional() private readonly prisma?: PrismaService) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const authHeader: string | undefined = req?.headers?.authorization;

    if (
      typeof authHeader === 'string' &&
      authHeader.startsWith('Bearer awas_pat_') &&
      this.prisma
    ) {
      try {
        const rawToken = authHeader.slice('Bearer '.length).trim();
        const user = await authenticatePatToken(this.prisma, rawToken, {
          throwOnInvalid: false,
        });
        req.user = user;
        return true;
      } catch {
        // Fall through as anonymous
      }
      req.user = null;
      return true;
    }

    return (await super.canActivate(context)) as boolean;
  }

  handleRequest(err: any, user: any) {
    if (err || !user) {
      return null;
    }
    return user;
  }
}
