import { Module } from '@nestjs/common';
import { AdminAnalyticsService } from './admin-analytics.service';
import { AdminAuthController } from './admin-auth.controller';
import { AdminAuthService } from './admin-auth.service';
import { AdminCatalogService } from './admin-catalog.service';
import { AdminOverviewService } from './admin-overview.service';
import { AdminStaffService } from './admin-staff.service';
import { AdminSupportService } from './admin-support.service';
import { AdminUsersService } from './admin-users.service';
import { AdminController } from './admin.controller';
import { AuditInterceptor, AuditService } from './audit.service';
import { CrmOriginGuard, StaffGuard } from './staff.guard';

@Module({
  controllers: [AdminAuthController, AdminController],
  providers: [
    AdminAuthService,
    AdminOverviewService,
    AdminUsersService,
    AdminCatalogService,
    AdminAnalyticsService,
    AdminSupportService,
    AdminStaffService,
    AuditService,
    AuditInterceptor,
    CrmOriginGuard,
    StaffGuard,
  ],
})
export class AdminModule {}
