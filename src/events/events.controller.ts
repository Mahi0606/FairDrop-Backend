import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';

import { EventsService } from './events.service';
import { CreateEventDto } from './dto/create-event.dto';
import { UpdateEventDto } from './dto/update-event.dto';
import { CreateTicketTypeDto } from './dto/create-ticket-type.dto';

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';

@Controller('events')
export class EventsController {
  constructor(private readonly eventsService: EventsService) {}

  @Get()
  findAll() {
    return this.eventsService.findAll();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.eventsService.findOne(id);
  }

  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ORGANIZER', 'ADMIN')
  create(
    @Body() dto: CreateEventDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.eventsService.create(dto, user.id);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ORGANIZER', 'ADMIN')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateEventDto,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return this.eventsService.update(id, dto, user.id, user.role);
  }

  @Post(':id/publish')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ORGANIZER', 'ADMIN')
  publish(
    @Param('id') id: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return this.eventsService.publish(id, user.id, user.role);
  }

  @Post(':id/close-sales')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ORGANIZER', 'ADMIN')
  closeSales(
    @Param('id') id: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return this.eventsService.closeSales(id, user.id, user.role);
  }

  @Post(':id/ticket-types')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ORGANIZER', 'ADMIN')
  createTicketType(
    @Param('id') id: string,
    @Body() dto: CreateTicketTypeDto,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return this.eventsService.createTicketType(
      id,
      dto,
      user.id,
      user.role,
    );
  }
}
