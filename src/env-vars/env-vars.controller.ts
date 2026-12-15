import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { EnvVarsService } from './env-vars.service';
import { CreateEnvVarDto, UpdateEnvVarDto } from './dto/env-var.dto';

@Controller('env-vars')
@UseGuards(JwtAuthGuard)
export class EnvVarsController {
  constructor(private readonly envVarsService: EnvVarsService) {}

  @Get()
  findAll(@Request() req: any, @Query('scope') scope?: string) {
    return this.envVarsService.findAll(req.user.id, scope);
  }

  @Get(':id/reveal')
  reveal(@Request() req: any, @Param('id') id: string) {
    return this.envVarsService.revealOne(req.user.id, id);
  }

  @Post()
  create(@Request() req: any, @Body() dto: CreateEnvVarDto) {
    return this.envVarsService.create(req.user.id, dto);
  }

  @Patch(':id')
  update(
    @Request() req: any,
    @Param('id') id: string,
    @Body() dto: UpdateEnvVarDto,
  ) {
    return this.envVarsService.update(req.user.id, id, dto);
  }

  @Delete(':id')
  remove(@Request() req: any, @Param('id') id: string) {
    return this.envVarsService.remove(req.user.id, id);
  }
}
