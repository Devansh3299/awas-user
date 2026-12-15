import {
  ExecutionContext,
  Injectable,
  Optional,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { PrismaService } from '../prisma/prisma.service';
import { authenticatePatToken } from './pat-auth.util';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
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
      const rawToken = authHeader.slice('Bearer '.length).trim();
      req.user = await authenticatePatToken(this.prisma, rawToken, {
        throwOnInvalid: true,
      });
      return true;
    }

    return (await super.canActivate(context)) as boolean;
  }
}
