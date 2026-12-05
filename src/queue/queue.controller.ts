import {
  Controller,
  Param,
  Post,
  Get,
  UseGuards,
  Sse,
  MessageEvent,
} from '@nestjs/common';

import { Observable, interval, from, switchMap, map } from 'rxjs';
import { QueueService } from './queue.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';

@Controller('events/:eventId/queue')
@UseGuards(JwtAuthGuard)
export class QueueController {
  constructor(private readonly queueService: QueueService) {}

  @Post('join')
  joinQueue(
    @Param('eventId') eventId: string,
    @CurrentUser() user: { id: string },
  ) {
    return this.queueService.joinQueue(eventId, user.id);
  }

  @Get('status')
  getQueueStatus(
    @Param('eventId') eventId: string,
    @CurrentUser() user: { id: string },
  ) {
    return this.queueService.getQueueStatus(eventId, user.id);
  }

  @Sse('stream')
  streamQueue(
    @Param('eventId') eventId: string,
    @CurrentUser() user: { id: string },
  ): Observable<MessageEvent> {
    return interval(3000).pipe(
      switchMap(() => from(this.queueService.getQueueStatus(eventId, user.id))),
      map((status) => ({
        data: status,
      })),
    );
  }

  @Post('leave')
  leaveQueue(
    @Param('eventId') eventId: string,
    @CurrentUser() user: { id: string },
  ) {
    return this.queueService.leaveQueue(eventId, user.id);
  }

  @Post('admit')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ORGANIZER', 'ADMIN')
  admitNext(
    @Param('eventId') eventId: string,
    @CurrentUser() user: { id: string; role: string },
  ) {
    return this.queueService.admitNext(eventId, user.id, user.role);
  }
}
