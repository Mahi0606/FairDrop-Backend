import {
  Body,
  Controller,
  Headers,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CreatePaymentOrderDto } from './dto/create-payment-order.dto';
import { PaymentsService } from './payments.service';

interface AuthenticatedRequest extends Request {
  user: {
    id: string;
    email: string;
    role: string;
  };
}

@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post('order')
  @UseGuards(JwtAuthGuard)
  createPaymentOrder(
    @Body() dto: CreatePaymentOrderDto,
    @Headers('idempotency-key') idempotencyKey: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.paymentsService.createPaymentOrder(
      dto.holdId,
      request.user.id,
      idempotencyKey,
    );
  }

  @Post('webhook')
  async handleWebhook(
    @Headers('x-razorpay-signature') signature: string,
    @Headers('x-razorpay-event-id') eventId: string,
    @Body() payload: Record<string, unknown>,
    @Req() request: RawBodyRequest<Request>,
  ) {
    if (!request.rawBody || !signature) {
      throw new UnauthorizedException('Invalid webhook request');
    }

    if (!eventId || typeof payload?.event !== 'string') {
      throw new BadRequestException('Missing webhook event details');
    }

    // Always verify the signature before trusting or storing the payload.
    this.paymentsService.verifyWebhookSignature(request.rawBody, signature);

    return this.paymentsService.registerWebhookEvent(
      eventId,
      payload.event,
      payload,
    );
  }
}
