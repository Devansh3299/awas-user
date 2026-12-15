import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
  Request,
  Response,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { AdminAnalyticsService } from './admin-analytics.service';
import { AdminCatalogService } from './admin-catalog.service';
import { AdminOverviewService } from './admin-overview.service';
import { AdminStaffService } from './admin-staff.service';
import { AdminSupportService } from './admin-support.service';
import { AdminUsersService } from './admin-users.service';
import { CreateAdminNoteDto, UpdateStaffRoleDto } from './admin.dto';
import { AuditInterceptor, Audited } from './audit.service';
import { CrmOriginGuard, RequirePermission, StaffGuard } from './staff.guard';

@Controller('admin')
@UseGuards(CrmOriginGuard, StaffGuard)
@UseInterceptors(AuditInterceptor)
export class AdminController {
  constructor(
    private readonly overviewService: AdminOverviewService,
    private readonly usersService: AdminUsersService,
    private readonly catalogService: AdminCatalogService,
    private readonly analyticsService: AdminAnalyticsService,
    private readonly supportService: AdminSupportService,
    private readonly staffService: AdminStaffService,
  ) {}

  // ── Session ────────────────────────────────────────────────────────────────
  @Get('me')
  getMe(@Request() req: any) {
    return {
      user: req.staffUser,
      permissions: req.staffPermissions,
    };
  }

  // ── Overview ───────────────────────────────────────────────────────────────
  @Get('overview')
  @RequirePermission('overview')
  getOverview(@Query('days') days?: string, @Query('tz') tz?: string) {
    return this.overviewService.getOverview(days, tz);
  }

  // ── Users ──────────────────────────────────────────────────────────────────
  @Get('users')
  @RequirePermission('users')
  listUsers(@Query() query: Record<string, any>) {
    return this.usersService.listUsers(query);
  }

  @Get('users/export')
  @RequirePermission('users.export')
  @Audited({
    action: 'users.export',
    targetType: 'users',
    buildMeta: (req) => ({
      status: req.query?.status ?? null,
      staffRole: req.query?.staffRole ?? null,
      organizationId: req.query?.organizationId ?? null,
      hasSearch: Boolean(req.query?.search),
    }),
  })
  async exportUsers(
    @Query() query: Record<string, any>,
    @Response({ passthrough: true }) res: any,
  ) {
    const csv = await this.usersService.exportUsersCsv(query);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="awas-users.csv"');
    return csv;
  }

  @Get('users/:id')
  @RequirePermission('users')
  @Audited({ action: 'user.view', targetType: 'user', targetIdParam: 'id' })
  getUser(@Param('id') id: string) {
    return this.usersService.getUser(id);
  }

  @Get('users/:id/logins')
  @RequirePermission('users')
  getUserLogins(
    @Param('id') id: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.usersService.getUserLogins(id, page, pageSize);
  }

  @Get('users/:id/activity')
  @RequirePermission('users')
  getUserActivity(
    @Param('id') id: string,
    @Query('before') before?: string,
    @Query('limit') limit?: string,
  ) {
    return this.usersService.getUserActivity(id, before, limit);
  }

  @Get('users/:id/installs')
  @RequirePermission('users')
  getUserInstalls(@Param('id') id: string) {
    return this.usersService.getUserInstalls(id);
  }

  @Get('users/:id/items')
  @RequirePermission('users')
  getUserItems(@Param('id') id: string) {
    return this.usersService.getUserItems(id);
  }

  @Get('users/:id/runs')
  @RequirePermission('users')
  getUserRuns(
    @Param('id') id: string,
    @Query('kind') kind?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.usersService.getUserRuns(id, kind, page, pageSize);
  }

  @Get('users/:id/automations')
  @RequirePermission('users')
  getUserAutomations(@Param('id') id: string) {
    return this.usersService.getUserAutomations(id);
  }

  @Get('users/:id/connections')
  @RequirePermission('users')
  getUserConnections(@Param('id') id: string) {
    return this.usersService.getUserConnections(id);
  }

  @Get('users/:id/chats')
  @RequirePermission('users')
  getUserChats(@Param('id') id: string) {
    return this.usersService.getUserChats(id);
  }

  @Get('users/:id/notes')
  @RequirePermission('users.notes')
  getUserNotes(@Param('id') id: string) {
    return this.usersService.getUserNotes(id);
  }

  @Post('users/:id/notes')
  @RequirePermission('users.notes')
  @Audited({
    action: 'note.create',
    targetType: 'user',
    targetIdParam: 'id',
    buildMeta: (_, result) => ({ noteId: result?.id ?? null }),
  })
  createUserNote(
    @Param('id') id: string,
    @Body() dto: CreateAdminNoteDto,
    @Request() req: any,
  ) {
    return this.usersService.createUserNote(id, dto.body, req.staffUser);
  }

  @Delete('users/:id/notes/:noteId')
  @RequirePermission('users.notes')
  @Audited({
    action: 'note.delete',
    targetType: 'user',
    targetIdParam: 'id',
    buildMeta: (req) => ({ noteId: req.params?.noteId ?? null }),
  })
  deleteUserNote(
    @Param('id') id: string,
    @Param('noteId') noteId: string,
    @Request() req: any,
  ) {
    return this.usersService.deleteUserNote(id, noteId, req.staffUser);
  }

  // ── Organisations ──────────────────────────────────────────────────────────
  @Get('organizations')
  @RequirePermission('organizations')
  listOrganizations(@Query() query: Record<string, any>) {
    return this.usersService.listOrganizations(query);
  }

  @Get('organizations/:id')
  @RequirePermission('organizations')
  getOrganization(@Param('id') id: string) {
    return this.usersService.getOrganization(id);
  }

  // ── Catalogue ──────────────────────────────────────────────────────────────
  @Get('catalog/agents')
  @RequirePermission('catalog')
  listCatalogAgents(@Query() query: Record<string, any>) {
    return this.catalogService.listCatalogAgents(query);
  }

  @Get('catalog/workflows')
  @RequirePermission('catalog')
  listCatalogWorkflows(@Query() query: Record<string, any>) {
    return this.catalogService.listCatalogWorkflows(query);
  }

  @Get('marketplace/performance')
  @RequirePermission('catalog')
  getMarketplacePerformance(@Query('days') days?: string, @Query('tz') tz?: string) {
    return this.catalogService.getMarketplacePerformance(days, tz);
  }

  // ── Marketing ──────────────────────────────────────────────────────────────
  @Get('analytics/funnel')
  @RequirePermission('marketing')
  getFunnel(@Query('days') days?: string, @Query('tz') tz?: string) {
    return this.analyticsService.getFunnel(days, tz);
  }

  @Get('analytics/retention')
  @RequirePermission('marketing')
  getRetention(@Query('weeks') weeks?: string, @Query('tz') tz?: string) {
    return this.analyticsService.getRetention(weeks, tz);
  }

  // ── Support ────────────────────────────────────────────────────────────────
  @Get('runs/failed')
  @RequirePermission('support')
  listFailedRuns(@Query() query: Record<string, any>) {
    return this.supportService.listFailedRuns(query);
  }

  @Get('requests')
  @RequirePermission('support')
  listRequests(@Query() query: Record<string, any>) {
    return this.supportService.listRequests(query);
  }

  // ── Product ────────────────────────────────────────────────────────────────
  @Get('analytics/adoption')
  @RequirePermission('product')
  getAdoption() {
    return this.analyticsService.getAdoption();
  }

  @Get('analytics/quality')
  @RequirePermission('product')
  getQuality(@Query('days') days?: string, @Query('tz') tz?: string) {
    return this.analyticsService.getQuality(days, tz);
  }

  // ── Admin ──────────────────────────────────────────────────────────────────
  @Get('staff')
  @RequirePermission('staff')
  listStaff() {
    return this.staffService.listStaff();
  }

  @Put('staff')
  @RequirePermission('staff')
  @Audited({
    action: 'staff.update',
    targetType: 'user',
    buildMeta: (req, result) => ({
      email: result?.email ?? req.body?.email ?? null,
      staffRole: result?.staffRole ?? null,
    }),
  })
  updateStaffRole(@Body() dto: UpdateStaffRoleDto) {
    return this.staffService.updateStaffRole(dto.email, dto.staffRole);
  }

  @Get('audit')
  @RequirePermission('audit')
  listAudit(@Query() query: Record<string, any>) {
    return this.staffService.listAudit(query);
  }
}
