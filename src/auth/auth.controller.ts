import {
  Controller, Post, Body, Get, UseGuards,
  Request, Response, UnauthorizedException, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { SignupDto } from './dto/signup.dto';
import { LoginDto } from './dto/login.dto';
import { JwtAuthGuard } from './jwt-auth.guard';
import { OptionalJwtAuthGuard } from './optional-jwt-auth.guard';

const REFRESH_COOKIE = 'refresh_token';
const BASE_COOKIE_OPTS = {
  httpOnly: true,
  sameSite: (process.env.NODE_ENV === 'production' ? 'none' : 'lax') as 'none' | 'lax',
  secure: process.env.NODE_ENV === 'production',
  path: '/',
};
const COOKIE_OPTS = {
  ...BASE_COOKIE_OPTS,
  maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
};

@Controller('auth')
export class AuthController {
  constructor(private authService: AuthService) {}

  @Post('signup')
  async signup(@Body() dto: SignupDto) {
    return this.authService.signup(dto.email, dto.password, dto.role, dto.name);
  }

  @Post('login')
  async login(@Body() dto: LoginDto, @Response({ passthrough: true }) res: any) {
    const user = await this.authService.validateUser(dto.email, dto.password);
    if (!user) throw new UnauthorizedException('Invalid credentials');

    const result = await this.authService.login(user);
    res.cookie(REFRESH_COOKIE, result.refresh_token, COOKIE_OPTS);

    return { access_token: result.access_token, user: result.user };
  }

  @Post('refresh')
  async refresh(@Request() req: any) {
    const rawToken = req.cookies?.[REFRESH_COOKIE];
    if (!rawToken) throw new UnauthorizedException('No refresh token cookie');

    // Cookie stores "userId:rawHex"
    const [uid, ...rest] = rawToken.split(':');
    const hex = rest.join(':');
    if (!uid || !hex) throw new UnauthorizedException('Malformed refresh token');

    return this.authService.refreshAccessToken(uid, hex);
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @UseGuards(OptionalJwtAuthGuard)
  async logout(@Request() req: any, @Response({ passthrough: true }) res: any) {
    if (req.user?.id) {
      await this.authService.logout(req.user.id);
    } else {
      const rawToken = req.cookies?.[REFRESH_COOKIE];
      if (typeof rawToken === 'string' && rawToken.includes(':')) {
        const [uid, ...rest] = rawToken.split(':');
        const hex = rest.join(':');
        if (uid && hex) {
          await this.authService.logoutByRefreshToken(uid, hex);
        }
      }
    }

    res.clearCookie(REFRESH_COOKIE, BASE_COOKIE_OPTS);
    return { ok: true };
  }

  @UseGuards(JwtAuthGuard)
  @Get('profile')
  getProfile(@Request() req: any) {
    return req.user;
  }
}

