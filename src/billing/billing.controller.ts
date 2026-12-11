import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { BillingService } from './billing.service';
import {
  ChangePlanDto,
  SavePaymentMethodDto,
  ToggleRenewalDto,
  TopUpCreditsDto,
} from './dto/billing.dto';

@Controller('billing')
@UseGuards(JwtAuthGuard)
export class BillingController {
  constructor(private readonly billingService: BillingService) {}

  @Get('overview')
  getOverview(@Request() req: any) {
    return this.billingService.getOverview(req.user.id);
  }

  @UseGuards(RateLimitGuard)
  @RateLimit({ windowMs: 60_000, max: 10, keyPrefix: 'billing:subscription' })
  @Post('subscription')
  changePlan(@Request() req: any, @Body() dto: ChangePlanDto) {
    return this.billingService.changePlan(req.user.id, dto);
  }

  @Post('subscription/renewal')
  toggleRenewal(@Request() req: any, @Body() dto: ToggleRenewalDto) {
    return this.billingService.toggleRenewal(req.user.id, dto);
  }

  @UseGuards(RateLimitGuard)
  @RateLimit({ windowMs: 60_000, max: 10, keyPrefix: 'billing:topup' })
  @Post('credits/topup')
  topUpCredits(@Request() req: any, @Body() dto: TopUpCreditsDto) {
    return this.billingService.topUpCredits(req.user.id, dto);
  }

  @Post('payment-method')
  savePaymentMethod(@Request() req: any, @Body() dto: SavePaymentMethodDto) {
    return this.billingService.savePaymentMethod(req.user.id, dto);
  }

  @Delete('payment-method/:id')
  deletePaymentMethod(@Request() req: any, @Param('id') id: string) {
    return this.billingService.deletePaymentMethod(req.user.id, id);
  }

  @Get('invoices')
  getInvoices(@Request() req: any) {
    return this.billingService.getInvoices(req.user.id);
  }

  @Get('invoices/:id/download')
  downloadInvoice(@Request() req: any, @Param('id') id: string) {
    return this.billingService.getInvoiceHtml(req.user.id, id);
  }
}
