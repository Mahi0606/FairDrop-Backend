import {
  Body,
  Controller,
  Headers,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { QueueAdmissionGuard } from '../queue/guards/queue-admission.guard';
import { CreateHoldDto } from './dto/create-hold.dto';
import { HoldsService } from './holds.service';

interface AuthenticatedRequest extends Request {
  user: {
    id: string;
    email: string;
    role: string;
  };
  queueAdmission: {
    id: string;
  };
}

@Controller('events/:eventId/ticket-holds')
@UseGuards(JwtAuthGuard, QueueAdmissionGuard)
export class HoldsController {
  constructor(private readonly holdsService: HoldsService) {}

  @Post()
  createHold(
    @Param('eventId') eventId: string,
    @Body() dto: CreateHoldDto,
    @Headers('idempotency-key') idempotencyKey: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.holdsService.createHold(
      eventId,
      request.user.id,
      request.queueAdmission.id,
      idempotencyKey,
      dto,
    );
  }
}