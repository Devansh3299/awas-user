import { Controller, Get, Query, Request, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { UsageService } from './usage.service';

@Controller('usage')
@UseGuards(JwtAuthGuard)
export class UsageController {
  constructor(private readonly usageService: UsageService) {}

  @Get('summary')
  getSummary(@Request() req: any, @Query('period') period?: string) {
    return this.usageService.getSummary(req.user.id, period || '30d');
  }
}
