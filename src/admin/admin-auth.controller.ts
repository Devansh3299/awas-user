import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Request,
  Response,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { AdminAuthService } from './admin-auth.service';
import { CRM_REFRESH_COOKIE } from './admin.constants';
import { AdminLoginDto } from './admin.dto';
import {
  extractClientIp,
  extractUserAgent,
  getCrmRefreshCookieOptions,
} from './admin.helpers';
import { AuditInterceptor, Audited } from './audit.service';
import { CrmOriginGuard } from './staff.guard';

@Controller('admin/auth')
@UseGuards(CrmOriginGuard)
@UseInterceptors(AuditInterceptor)
export class AdminAuthController {
  constructor(private readonly adminAuthService: AdminAuthService) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RateLimitGuard)
  @RateLimit({ windowMs: 60_000, max: 15, keyPrefix: 'crm:login' })
  @Audited({
    action: 'auth.login',
    targetType: 'user',
    buildMeta: (_, result) =>
      result?.user?.staffRole ? { staffRole: result.user.staffRole } : null,
  })
  async login(
    @Body() dto: AdminLoginDto,
    @Request() req: any,
    @Response({ passthrough: true }) res: any,
  ) {
    const result = await this.adminAuthService.login(
      dto.email,
      dto.password,
      extractClientIp(req),
      extractUserAgent(req),
    );
    res.cookie(CRM_REFRESH_COOKIE, result.refresh_token, getCrmRefreshCookieOptions(true));
    return {
      access_token: result.access_token,
      user: result.user,
      permissions: result.permissions,
    };
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RateLimitGuard)
  @RateLimit({ windowMs: 60_000, max: 30, keyPrefix: 'crm:refresh' })
  async refresh(@Request() req: any, @Response({ passthrough: true }) res: any) {
    const rawCookie = req.cookies?.[CRM_REFRESH_COOKIE];
    const result = await this.adminAuthService.refresh(
      rawCookie,
      extractClientIp(req),
      extractUserAgent(req),
    );
    res.cookie(CRM_REFRESH_COOKIE, result.refresh_token, getCrmRefreshCookieOptions(true));
    return {
      access_token: result.access_token,
      user: result.user,
      permissions: result.permissions,
    };
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(@Request() req: any, @Response({ passthrough: true }) res: any) {
    const rawCookie = req.cookies?.[CRM_REFRESH_COOKIE];
    const result = await this.adminAuthService.logout(rawCookie);
    res.clearCookie(CRM_REFRESH_COOKIE, getCrmRefreshCookieOptions(false));
    return result;
  }
}
