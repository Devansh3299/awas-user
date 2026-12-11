import { Module } from '@nestjs/common';
import { AutomationsController } from './automations.controller';
import { AutomationsService } from './automations.service';
import { PrismaModule } from '../prisma/prisma.module';
import { AiProxyModule } from '../ai-proxy/ai-proxy.module';
import { EnvVarsModule } from '../env-vars/env-vars.module';
import { UsageModule } from '../usage/usage.module';

@Module({
  imports: [PrismaModule, AiProxyModule, EnvVarsModule, UsageModule],
  controllers: [AutomationsController],
  providers: [AutomationsService],
  exports: [AutomationsService],
})
export class AutomationsModule {}
