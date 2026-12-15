import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaModule } from './prisma/prisma.module';
import { UsersModule } from './users/users.module';
import { AuthModule } from './auth/auth.module';
import { AgentsModule } from './agents/agents.module';
import { AiProxyModule } from './ai-proxy/ai-proxy.module';
import { TokensModule } from './tokens/tokens.module';
import { LlmModelsModule } from './llm-models/llm-models.module';
import { LlmConnectionModule } from './llm-connection/llm-connection.module';
import { WorkflowsModule } from './workflows/workflows.module';
import { SettingsModule } from './settings/settings.module';
import { ToolsModule } from './tools/tools.module';
import { AutomationsModule } from './automations/automations.module';
import { MarketplaceModule } from './marketplace/marketplace.module';
import { ChatModule } from './chat/chat.module';
import { EnvVarsModule } from './env-vars/env-vars.module';
import { UsageModule } from './usage/usage.module';
import { BillingModule } from './billing/billing.module';
import { ResourcesModule } from './resources/resources.module';
import { AdminModule } from './admin/admin.module';

@Module({
  imports: [
    PrismaModule,
    UsersModule,
    AuthModule,
    AgentsModule,
    AiProxyModule,
    TokensModule,
    LlmModelsModule,
    LlmConnectionModule,
    WorkflowsModule,
    SettingsModule,
    ToolsModule,
    AutomationsModule,
    MarketplaceModule,
    ChatModule,
    EnvVarsModule,
    UsageModule,
    BillingModule,
    ResourcesModule,
    AdminModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule { }
