import {
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Razorpay from 'razorpay';

import { PrismaService } from '../prisma/prisma.service';
import { BookingsService } from '../bookings/bookings.service';

@Injectable()
export class PaymentsService {
  private razorpay: Razorpay;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly bookingsService: BookingsService,
  ) {
    const keyId = this.configService.get<string>('RAZORPAY_KEY_ID');
    const keySecret = this.configService.get<string>(
      'RAZORPAY_KEY_SECRET',
    );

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
    const booking = await this.bookingsService.createBooking(
      holdId,
      userId,
    );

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
      throw new InternalServerErrorException(
        'Payment order is not available',
      );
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
}
