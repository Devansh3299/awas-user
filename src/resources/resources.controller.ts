import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ResourcesService } from './resources.service';
import { CreateResourceDto } from './dto/resource.dto';

@Controller('resources')
@UseGuards(JwtAuthGuard)
export class ResourcesController {
  constructor(private readonly resourcesService: ResourcesService) {}

  @Get()
  findAll(
    @Request() req: any,
    @Query('category') category?: string,
    @Query('q') query?: string,
  ) {
    return this.resourcesService.findAll(req.user.id, category, query);
  }

  @Post()
  create(@Request() req: any, @Body() dto: CreateResourceDto) {
    return this.resourcesService.create(req.user.id, dto);
  }

  @Post(':id/bookmark')
  toggleBookmark(@Request() req: any, @Param('id') id: string) {
    return this.resourcesService.toggleBookmark(req.user.id, id);
  }

  @Delete(':id')
  remove(@Request() req: any, @Param('id') id: string) {
    return this.resourcesService.remove(req.user.id, id);
  }
}
