import {
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';

import { createHmac, timingSafeEqual } from 'crypto';

import { ConfigService } from '@nestjs/config';
import Razorpay from 'razorpay';

import { PrismaService } from '../prisma/prisma.service';
import { BookingsService } from '../bookings/bookings.service';
import { Prisma } from '../../generated/prisma';

@Injectable()
export class PaymentsService {
  private razorpay: Razorpay;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly bookingsService: BookingsService,
  ) {
    const keyId = this.configService.get<string>('RAZORPAY_KEY_ID');
    const keySecret = this.configService.get<string>('RAZORPAY_KEY_SECRET');

    if (!keyId || !keySecret) {
      throw new Error('Razorpay credentials are not configured');
    }

    this.razorpay = new Razorpay({
      key_id: keyId,
      key_secret: keySecret,
    });
  }

  async createPaymentOrder(
    holdId: string,
    userId: string,
    idempotencyKey: string,
  ) {
    if (
      !idempotencyKey ||
      idempotencyKey.length < 8 ||
      idempotencyKey.length > 100
    ) {
      throw new ConflictException('A valid Idempotency-Key is required');
    }

    // Create or retrieve the booking. The hold remains ACTIVE.
    const booking = await this.bookingsService.createBooking(holdId, userId);

    // Ensure the booking belongs to the requesting user.
    if (booking.userId !== userId) {
      throw new NotFoundException('Booking not found');
    }

    // Reuse the existing payment record on retries.
    let payment = await this.prisma.payment.findUnique({
      where: { bookingId: booking.id },
    });

    if (payment) {
      if (payment.idempotencyKey !== idempotencyKey) {
        throw new ConflictException(
          'This booking already has a payment request with a different idempotency key',
        );
      }

      if (payment.providerOrderId) {
        return this.buildCheckoutResponse(payment, booking.id);
      }
    } else {
      payment = await this.prisma.payment.create({
        data: {
          bookingId: booking.id,
          amount: booking.totalAmount,
          idempotencyKey,
          status: 'CREATED',
        },
      });
    }

    // Create an order only when one doesn't already exist.
    try {
      const order = await this.razorpay.orders.create({
        amount: booking.totalAmount,
        currency: 'INR',
        receipt: booking.id,
        notes: {
          bookingId: booking.id,
          paymentId: payment.id,
        },
      });

      payment = await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          providerOrderId: order.id,
        },
      });

      return this.buildCheckoutResponse(payment, booking.id);
    } catch {
      throw new InternalServerErrorException(
        'Unable to create payment order. Please retry.',
      );
    }
  }

  private buildCheckoutResponse(
    payment: {
      id: string;
      providerOrderId: string | null;
      amount: number;
    },
    bookingId: string,
  ) {
    if (!payment.providerOrderId) {
      throw new InternalServerErrorException('Payment order is not available');
    }

    return {
      bookingId,
      paymentId: payment.id,
      keyId: this.configService.get<string>('RAZORPAY_KEY_ID'),
      orderId: payment.providerOrderId,
      amount: payment.amount,
      currency: 'INR',
    };
  }

  verifyWebhookSignature(rawBody: Buffer, signature: string): void {
    const webhookSecret = this.configService.get<string>(
      'RAZORPAY_WEBHOOK_SECRET',
    );

    if (!webhookSecret) {
      throw new InternalServerErrorException(
        'Webhook secret is not configured',
      );
    }

    // Razorpay signatures are hexadecimal SHA-256 digests.
    if (!/^[a-fA-F0-9]{64}$/.test(signature)) {
      throw new UnauthorizedException('Invalid webhook signature');
    }

    const expectedSignature = createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest();

    const receivedSignature = Buffer.from(signature, 'hex');

    if (!timingSafeEqual(expectedSignature, receivedSignature)) {
      throw new UnauthorizedException('Invalid webhook signature');
    }
  }

  async registerWebhookEvent(
    providerEventId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ) {
    let event;
    let isDuplicate = false;

    try {
      event = await this.prisma.webhookEvent.create({
        data: {
          providerEventId,
          eventType,
          payload: payload as Prisma.InputJsonValue,
          status: 'RECEIVED',
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        event = await this.prisma.webhookEvent.findUnique({
          where: { providerEventId },
        });

        if (!event) throw error;

        isDuplicate = true;
      } else {
        throw error;
      }
    }

    if (!event) {
      throw new InternalServerErrorException(
        'Unable to register webhook event',
      );
    }

    if (event.status === 'PROCESSED') {
      return {
        received: true,
        duplicate: true,
        status: event.status,
      };
    }

    try {
      if (eventType === 'payment.captured') {
        await this.processCapturedPayment(event.id, payload);
      } else {
        // Other event types are intentionally ignored for now.
        await this.prisma.webhookEvent.update({
          where: { id: event.id },
          data: { status: 'PROCESSED', processedAt: new Date() },
        });
      }

      return {
        received: true,
        duplicate: isDuplicate,
        status: 'PROCESSED',
      };
    } catch (error) {
      await this.prisma.webhookEvent.update({
        where: { id: event.id },
        data: { status: 'FAILED_RETRYABLE' },
      });

      throw error;
    }
  }

  private async processCapturedPayment(
    webhookEventId: string,
    payload: Record<string, unknown>,
  ) {
    const paymentPayload = payload.payment as
      { entity?: Record<string, unknown> } | undefined;

    const razorpayPayment = paymentPayload?.entity;

    const orderId = razorpayPayment?.order_id;
    const razorpayPaymentId = razorpayPayment?.id;
    const amount = razorpayPayment?.amount;
    const currency = razorpayPayment?.currency;
    const status = razorpayPayment?.status;

    if (
      typeof orderId !== 'string' ||
      typeof razorpayPaymentId !== 'string' ||
      typeof amount !== 'number' ||
      typeof currency !== 'string' ||
      status !== 'captured'
    ) {
      throw new ConflictException('Invalid captured payment payload');
    }

    await this.prisma.$transaction(async (tx) => {
      // Serialize concurrent deliveries of this webhook event.
      await tx.$queryRaw`
        SELECT id FROM "WebhookEvent"
        WHERE id = ${webhookEventId}::uuid
        FOR UPDATE
      `;

      const webhookEvent = await tx.webhookEvent.findUnique({
        where: { id: webhookEventId },
      });

      if (!webhookEvent || webhookEvent.status === 'PROCESSED') {
        return;
      }

      // Lock the payment before reading or changing its state.
      await tx.$queryRaw`
        SELECT id FROM "Payment"
        WHERE "providerOrderId" = ${orderId}
        FOR UPDATE
      `;

      const payment = await tx.payment.findUnique({
        where: { providerOrderId: orderId },
        include: {
          booking: true,
        },
      });

      if (!payment) {
        throw new NotFoundException('Payment order not found');
      }

      if (
        payment.amount !== amount ||
        payment.booking.totalAmount !== amount ||
        currency !== 'INR'
      ) {
        throw new ConflictException('Payment details do not match the order');
      }

      if (
        payment.providerPaymentId &&
        payment.providerPaymentId !== razorpayPaymentId
      ) {
        throw new ConflictException('Payment ID does not match');
      }

      // The same payment may arrive through a different webhook event ID.
      // Do not process its inventory or booking transitions again.
      if (payment.status === 'SUCCESS') {
        if (payment.providerPaymentId !== razorpayPaymentId) {
          throw new ConflictException(
            'Payment already succeeded with a different payment ID',
          );
        }

        await tx.webhookEvent.update({
          where: { id: webhookEventId },
          data: {
            paymentId: payment.id,
            status: 'PROCESSED',
            processedAt: new Date(),
          },
        });

        return;
      }

      // Lock the hold. The expiry worker also updates this row,
      // so the two operations cannot release/convert inventory together.
      await tx.$queryRaw`
        SELECT id FROM "TicketHold"
        WHERE id = ${payment.booking.holdId}::uuid
        FOR UPDATE
      `;

      const hold = await tx.ticketHold.findUnique({
        where: { id: payment.booking.holdId },
      });

      if (!hold) {
        throw new NotFoundException('Ticket hold not found');
      }

      const now = new Date();
      let shouldRefund = false;

      if (hold.status === 'ACTIVE' && hold.expiresAt > now) {
        // Convert the reservation into a sale.
        const converted = await tx.ticketHold.updateMany({
          where: {
            id: hold.id,
            status: 'ACTIVE',
            expiresAt: { gt: now },
          },
          data: { status: 'CONVERTED' },
        });

        if (converted.count !== 1) {
          throw new ConflictException('Unable to convert ticket hold');
        }

        const inventoryUpdate = await tx.ticketType.updateMany({
          where: {
            id: hold.ticketTypeId,
            reservedQuantity: { gte: hold.quantity },
          },
          data: {
            reservedQuantity: { decrement: hold.quantity },
            soldQuantity: { increment: hold.quantity },
          },
        });

        if (inventoryUpdate.count !== 1) {
          throw new InternalServerErrorException(
            'Unable to update ticket inventory',
          );
        }

        const bookingUpdate = await tx.booking.updateMany({
          where: { id: payment.bookingId, status: 'PENDING' },
          data: { status: 'CONFIRMED' },
        });

        if (bookingUpdate.count !== 1) {
          throw new ConflictException(
            'Unable to confirm booking after payment capture',
          );
        }
      } else if (hold.status === 'ACTIVE') {
        // The hold expired, but the expiry worker has not released
        // its inventory yet. Release it here exactly once.
        const expired = await tx.ticketHold.updateMany({
          where: {
            id: hold.id,
            status: 'ACTIVE',
            expiresAt: { lte: now },
          },
          data: { status: 'EXPIRED' },
        });

        shouldRefund = true;

        if (expired.count === 1) {
          const released = await tx.ticketType.updateMany({
            where: {
              id: hold.ticketTypeId,
              reservedQuantity: { gte: hold.quantity },
            },
            data: {
              reservedQuantity: { decrement: hold.quantity },
            },
          });

          if (released.count !== 1) {
            throw new InternalServerErrorException(
              'Unable to release expired ticket inventory',
            );
          }
        }

        await tx.booking.updateMany({
          where: { id: payment.bookingId, status: 'PENDING' },
          data: { status: 'EXPIRED' },
        });
      } else {
        // The hold was already expired or otherwise unavailable.
        await tx.booking.updateMany({
          where: { id: payment.bookingId, status: 'PENDING' },
          data: { status: 'EXPIRED' },
        });

        shouldRefund = true;
      }

      if (shouldRefund) {
        await tx.refund.upsert({
          where: {
            idempotencyKey: `late-payment-refund:${payment.id}`,
          },
          create: {
            paymentId: payment.id,
            amount: payment.amount,
            idempotencyKey: `late-payment-refund:${payment.id}`,
            reason: 'Payment captured after ticket hold expired',
            status: 'PENDING',
          },
          update: {},
        });
      }

      // Record the actual capture even if the hold expired.
      // Do not mark REFUNDED until Razorpay confirms a refund.
      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: 'SUCCESS',
          providerPaymentId: razorpayPaymentId,
        },
      });

      await tx.webhookEvent.update({
        where: { id: webhookEventId },
        data: {
          paymentId: payment.id,
          status: 'PROCESSED',
          processedAt: new Date(),
        },
      });
    });
  }
}
