import { jest } from '@jest/globals';
import { createHmac } from 'crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';

import { PaymentsService } from './payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { BookingsService } from '../bookings/bookings.service';
import { Prisma } from '../../generated/prisma/index.js';
import { RedisService } from '../redis/redis.service';

describe('PaymentsService', () => {
  let service: PaymentsService;

  // Mock PrismaService
  const mockPrismaService = {
    payment: {
      findUnique: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
      create: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
      update: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
    },
    webhookEvent: {
      create: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
      findUnique: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
      update: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
    },
    $transaction: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  };

  // Mock ConfigService
  const mockConfigService = {
    get: jest.fn((key: string) => {
      const config: Record<string, string> = {
        RAZORPAY_KEY_ID: 'rzp_test_dummy_key',
        RAZORPAY_KEY_SECRET: 'dummy_secret',
        RAZORPAY_WEBHOOK_SECRET: 'test-webhook-secret',
      };

      return config[key];
    }),
  };

  // Mock BookingsService
  const mockBookingsService = {
    createBooking: jest.fn(),
  };

  // Shared transaction mock.
  // The same object is injected into every transaction callback
  // and inspected by our test assertions.
  const mockTransaction = {
    $queryRaw: jest.fn<(...args: unknown[]) => Promise<unknown>>(),

    webhookEvent: {
      findUnique: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
      update: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
    },

    payment: {
      findUnique: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
      update: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
    },

    ticketHold: {
      findUnique: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
      updateMany: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
    },

    ticketType: {
      updateMany: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
    },

    booking: {
      updateMany: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
    },

    refund: {
      findUnique: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
      findFirst: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
      update: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
      aggregate: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
      upsert: jest
        .fn<() => Promise<{ id: string; status: string }>>()
        .mockResolvedValue({
          id: 'refund-123',
          status: 'PENDING',
        }),
    },

    outboxEvent: {
      upsert: jest.fn(),
    },
  };

  const mockRedisClient = {
    set: jest.fn<(...args: unknown[]) => Promise<string | null>>(),

    eval: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  };

  const mockRedisService = {
    getClient: jest.fn(() => mockRedisClient),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockRedisClient.set.mockReset();
    mockRedisClient.eval.mockReset();

    // Simulate Prisma interactive transactions.
    // The callback receives our shared transaction mock.
    mockPrismaService.$transaction.mockImplementation(
      async (...args: unknown[]) => {
        const callback = args[0] as (
          tx: typeof mockTransaction,
        ) => Promise<unknown>;

        return callback(mockTransaction);
      },
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        {
          provide: PrismaService,
          useValue: mockPrismaService,
        },
        {
          provide: ConfigService,
          useValue: mockConfigService,
        },
        {
          provide: BookingsService,
          useValue: mockBookingsService,
        },
        {
          provide: RedisService,
          useValue: mockRedisService,
        },
      ],
    }).compile();

    service = module.get<PaymentsService>(PaymentsService);
  });

  // -----------------------------------------
  // Webhook signature verification tests
  // -----------------------------------------

  describe('verifyWebhookSignature', () => {
    const webhookSecret = 'test-webhook-secret';

    const rawBody = Buffer.from(JSON.stringify({ event: 'payment.captured' }));

    it('should accept a valid webhook signature', () => {
      const signature = createHmac('sha256', webhookSecret)
        .update(rawBody)
        .digest('hex');

      expect(() =>
        service.verifyWebhookSignature(rawBody, signature),
      ).not.toThrow();
    });

    it('should reject an invalid webhook signature', () => {
      expect(() =>
        service.verifyWebhookSignature(rawBody, 'a'.repeat(64)),
      ).toThrow();
    });
  });

  // -----------------------------------------
  // Service initialization test
  // -----------------------------------------

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('payment distributed lock', () => {
    const bookingId = 'booking-lock-123';
    const lockToken = 'test-lock-token';

    it('should acquire the lock successfully', async () => {
      mockRedisClient.set.mockResolvedValue('OK');

      const result = await (service as any).acquirePaymentLock(
        bookingId,
        lockToken,
      );

      expect(result).toBe(true);

      expect(mockRedisClient.set).toHaveBeenCalledWith(
        `payment:order-lock:${bookingId}`,
        lockToken,
        'PX',
        60000,
        'NX',
      );
    });

    it('should reject lock acquisition when another request holds it', async () => {
      mockRedisClient.set.mockResolvedValue(null);

      const result = await (service as any).acquirePaymentLock(
        bookingId,
        lockToken,
      );

      expect(result).toBe(false);
    });

    it('should release the lock using its ownership token', async () => {
      mockRedisClient.eval.mockResolvedValue(1);

      await (service as any).releasePaymentLock(bookingId, lockToken);

      expect(mockRedisClient.eval).toHaveBeenCalledWith(
        expect.stringContaining("redis.call('GET', KEYS[1])"),
        1,
        `payment:order-lock:${bookingId}`,
        lockToken,
      );
    });

    it('should not delete a lock owned by another request', async () => {
      mockRedisClient.eval.mockResolvedValue(0);

      await (service as any).releasePaymentLock(bookingId, lockToken);

      expect(mockRedisClient.eval).toHaveBeenCalledTimes(1);
    });
  });

  // -----------------------------------------
  // Webhook event registration tests
  // -----------------------------------------

  describe('registerWebhookEvent', () => {
    const webhookPayload = {
      event: 'payment.authorized',
    };

    it('should register a new webhook event', async () => {
      mockPrismaService.webhookEvent.create.mockResolvedValue({
        id: 'webhook-123',
        providerEventId: 'event-123',
        eventType: 'payment.authorized',
        status: 'RECEIVED',
      });

      mockPrismaService.webhookEvent.update.mockResolvedValue({
        status: 'PROCESSED',
      });

      const result = await service.registerWebhookEvent(
        'event-123',
        'payment.authorized',
        webhookPayload,
      );

      expect(result).toEqual({
        received: true,
        duplicate: false,
        status: 'PROCESSED',
      });

      expect(mockPrismaService.webhookEvent.create).toHaveBeenCalledTimes(1);
    });

    it('should skip an already processed duplicate event', async () => {
      mockPrismaService.webhookEvent.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: '6.19.3',
        }),
      );

      mockPrismaService.webhookEvent.findUnique.mockResolvedValue({
        id: 'webhook-123',
        providerEventId: 'event-123',
        eventType: 'payment.authorized',
        status: 'PROCESSED',
      });

      const result = await service.registerWebhookEvent(
        'event-123',
        'payment.authorized',
        webhookPayload,
      );

      expect(result).toEqual({
        received: true,
        duplicate: true,
        status: 'PROCESSED',
      });

      expect(mockPrismaService.$transaction).not.toHaveBeenCalled();
    });

    // -----------------------------------------
    // Successful payment capture test
    // -----------------------------------------

    it('should confirm booking and convert inventory after successful payment capture', async () => {
      const webhookEventId = 'webhook-123';
      const paymentId = 'payment-123';
      const bookingId = 'booking-123';
      const holdId = 'hold-123';

      const payload = {
        event: 'payment.captured',
        payment: {
          entity: {
            id: 'pay_razorpay_123',
            order_id: 'order_123',
            amount: 2000,
            currency: 'INR',
            status: 'captured',
          },
        },
      };

      // 1. Register the incoming webhook event.
      mockPrismaService.webhookEvent.create.mockResolvedValue({
        id: webhookEventId,
        providerEventId: 'event-capture-123',
        eventType: 'payment.captured',
        status: 'RECEIVED',
      });

      // 2. Find the webhook event inside the transaction.
      mockTransaction.webhookEvent.findUnique.mockResolvedValue({
        id: webhookEventId,
        status: 'RECEIVED',
      });

      // 3. Find the payment and its associated booking.
      mockTransaction.payment.findUnique.mockResolvedValue({
        id: paymentId,
        bookingId,
        providerOrderId: 'order_123',
        providerPaymentId: null,
        amount: 2000,
        booking: {
          id: bookingId,
          totalAmount: 2000,
          holdId,
        },
      });

      // 4. Return an active, unexpired ticket hold.
      mockTransaction.ticketHold.findUnique.mockResolvedValue({
        id: holdId,
        ticketTypeId: 'ticket-type-123',
        quantity: 2,
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() + 60_000),
      });

      // 5. Simulate successful database updates.
      mockTransaction.ticketHold.updateMany.mockResolvedValue({
        count: 1,
      });

      mockTransaction.ticketType.updateMany.mockResolvedValue({
        count: 1,
      });

      mockTransaction.booking.updateMany.mockResolvedValue({
        count: 1,
      });

      mockTransaction.payment.update.mockResolvedValue({
        id: paymentId,
        status: 'SUCCESS',
      });

      mockTransaction.webhookEvent.update.mockResolvedValue({
        id: webhookEventId,
        status: 'PROCESSED',
      });

      // 6. Execute the actual service method.
      const result = await service.registerWebhookEvent(
        'event-capture-123',
        'payment.captured',
        payload,
      );

      // 7. Verify that the hold was converted.
      expect(mockTransaction.ticketHold.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: holdId,
            status: 'ACTIVE',
          }),
          data: {
            status: 'CONVERTED',
          },
        }),
      );

      // 8. Verify reserved inventory decreases
      // and sold inventory increases.
      expect(mockTransaction.ticketType.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'ticket-type-123',
          }),
          data: {
            reservedQuantity: { decrement: 2 },
            soldQuantity: { increment: 2 },
          },
        }),
      );

      // 9. Verify that the booking is confirmed.
      expect(mockTransaction.booking.updateMany).toHaveBeenCalledWith({
        where: {
          id: bookingId,
          status: 'PENDING',
        },
        data: {
          status: 'CONFIRMED',
        },
      });

      // 10. Verify that the payment is marked successful.
      expect(mockTransaction.payment.update).toHaveBeenCalledWith({
        where: {
          id: paymentId,
        },
        data: {
          status: 'SUCCESS',
          providerPaymentId: 'pay_razorpay_123',
        },
      });

      // 11. Verify that the webhook event is processed.
      expect(mockTransaction.webhookEvent.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: webhookEventId,
          },
          data: expect.objectContaining({
            paymentId,
            status: 'PROCESSED',
          }),
        }),
      );

      expect(result.status).toBe('PROCESSED');
      expect(mockTransaction.outboxEvent.upsert).not.toHaveBeenCalled();
    });

    it('should expire the booking and release inventory when payment is captured after hold expiry', async () => {
      const webhookEventId = 'webhook-expired-123';
      const paymentId = 'payment-expired-123';
      const bookingId = 'booking-expired-123';
      const holdId = 'hold-expired-123';

      const payload = {
        event: 'payment.captured',
        payment: {
          entity: {
            id: 'pay_expired_123',
            order_id: 'order_expired_123',
            amount: 2000,
            currency: 'INR',
            status: 'captured',
          },
        },
      };

      // 1. Register the webhook event.
      mockPrismaService.webhookEvent.create.mockResolvedValue({
        id: webhookEventId,
        providerEventId: 'event-expired-123',
        eventType: 'payment.captured',
        status: 'RECEIVED',
      });

      // 2. Find the webhook event.
      mockTransaction.webhookEvent.findUnique.mockResolvedValue({
        id: webhookEventId,
        status: 'RECEIVED',
      });

      // 3. Find the payment and booking.
      mockTransaction.payment.findUnique.mockResolvedValue({
        id: paymentId,
        bookingId,
        providerOrderId: 'order_expired_123',
        providerPaymentId: null,
        amount: 2000,
        booking: {
          id: bookingId,
          totalAmount: 2000,
          holdId,
        },
      });

      // 4. Return an already expired hold.
      mockTransaction.ticketHold.findUnique.mockResolvedValue({
        id: holdId,
        ticketTypeId: 'ticket-type-123',
        quantity: 2,
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() - 60_000),
      });

      // 5. Simulate successful conditional updates.
      mockTransaction.ticketHold.updateMany.mockResolvedValue({
        count: 1,
      });

      mockTransaction.ticketType.updateMany.mockResolvedValue({
        count: 1,
      });

      mockTransaction.booking.updateMany.mockResolvedValue({
        count: 1,
      });

      mockTransaction.payment.update.mockResolvedValue({
        id: paymentId,
        status: 'SUCCESS',
      });

      mockTransaction.webhookEvent.update.mockResolvedValue({
        id: webhookEventId,
        status: 'PROCESSED',
      });

      // 6. Process the captured payment.
      const result = await service.registerWebhookEvent(
        'event-expired-123',
        'payment.captured',
        payload,
      );

      // 7. Verify that the hold is expired.
      expect(mockTransaction.ticketHold.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: holdId,
            status: 'ACTIVE',
            expiresAt: { lte: expect.any(Date) },
          }),
          data: { status: 'EXPIRED' },
        }),
      );

      // 8. Verify that reserved inventory is released.
      // Sold inventory must NOT increase.
      expect(mockTransaction.ticketType.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'ticket-type-123',
            reservedQuantity: { gte: 2 },
          }),
          data: {
            reservedQuantity: { decrement: 2 },
          },
        }),
      );

      // 9. Verify that the booking expires.
      expect(mockTransaction.booking.updateMany).toHaveBeenCalledWith({
        where: {
          id: bookingId,
          status: 'PENDING',
        },
        data: {
          status: 'EXPIRED',
        },
      });

      // 10. Payment must still be recorded as SUCCESS.
      expect(mockTransaction.payment.update).toHaveBeenCalledWith({
        where: { id: paymentId },
        data: {
          status: 'SUCCESS',
          providerPaymentId: 'pay_expired_123',
        },
      });

      // 11. Verify webhook processing completed.
      expect(mockTransaction.webhookEvent.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: webhookEventId },
          data: expect.objectContaining({
            paymentId,
            status: 'PROCESSED',
          }),
        }),
      );

      expect(result.status).toBe('PROCESSED');
      // Verify that the late payment refund was scheduled.
      expect(mockTransaction.outboxEvent.upsert).toHaveBeenCalledTimes(1);

      expect(mockTransaction.outboxEvent.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            dedupeKey: 'refund.process:refund-123',
          },
          create: expect.objectContaining({
            eventType: 'refund.process',
            aggregateId: 'refund-123',
            dedupeKey: 'refund.process:refund-123',
            payload: {
              refundId: 'refund-123',
            },
          }),
          update: {},
        }),
      );
    });

    it('should reject a captured payment when the amount does not match the booking', async () => {
      const webhookEventId = 'webhook-invalid-amount';
      const bookingId = 'booking-invalid-amount';

      const payload = {
        event: 'payment.captured',
        payment: {
          entity: {
            id: 'pay_invalid_amount',
            order_id: 'order_invalid_amount',
            amount: 1000, // Razorpay reports ₹10
            currency: 'INR',
            status: 'captured',
          },
        },
      };

      mockPrismaService.webhookEvent.create.mockResolvedValue({
        id: webhookEventId,
        providerEventId: 'event-invalid-amount',
        eventType: 'payment.captured',
        status: 'RECEIVED',
      });

      mockTransaction.webhookEvent.findUnique.mockResolvedValue({
        id: webhookEventId,
        status: 'RECEIVED',
      });

      mockTransaction.payment.findUnique.mockResolvedValue({
        id: 'payment-invalid-amount',
        bookingId,
        providerOrderId: 'order_invalid_amount',
        providerPaymentId: null,
        amount: 2000, // Expected ₹20
        booking: {
          id: bookingId,
          totalAmount: 2000,
          holdId: 'hold-invalid-amount',
        },
      });

      await expect(
        service.registerWebhookEvent(
          'event-invalid-amount',
          'payment.captured',
          payload,
        ),
      ).rejects.toThrow();

      // The payment must not be marked successful.
      expect(mockTransaction.payment.update).not.toHaveBeenCalled();

      // Inventory must not be modified.
      expect(mockTransaction.ticketHold.updateMany).not.toHaveBeenCalled();
      expect(mockTransaction.ticketType.updateMany).not.toHaveBeenCalled();

      // The booking must not be confirmed.
      expect(mockTransaction.booking.updateMany).not.toHaveBeenCalled();
    });

    it('should reject a captured payment webhook with a missing order ID', async () => {
      const webhookEventId = 'webhook-missing-order';

      const payload = {
        event: 'payment.captured',
        payment: {
          entity: {
            id: 'pay_missing_order',
            // order_id intentionally missing
            amount: 2000,
            currency: 'INR',
            status: 'captured',
          },
        },
      };

      mockPrismaService.webhookEvent.create.mockResolvedValue({
        id: webhookEventId,
        providerEventId: 'event-missing-order',
        eventType: 'payment.captured',
        status: 'RECEIVED',
      });

      await expect(
        service.registerWebhookEvent(
          'event-missing-order',
          'payment.captured',
          payload,
        ),
      ).rejects.toThrow();

      // Invalid payload must not reach payment processing.
      expect(mockTransaction.payment.findUnique).not.toHaveBeenCalled();

      // No inventory or booking changes should occur.
      expect(mockTransaction.ticketHold.updateMany).not.toHaveBeenCalled();
      expect(mockTransaction.ticketType.updateMany).not.toHaveBeenCalled();
      expect(mockTransaction.booking.updateMany).not.toHaveBeenCalled();
    });

    it('should not process inventory again when the same successful payment arrives with a different webhook event ID', async () => {
      const webhookEventId = 'webhook-duplicate-payment-456';
      const paymentId = 'payment-123';

      const payload = {
        event: 'payment.captured',
        payment: {
          entity: {
            id: 'pay_123',
            order_id: 'order_123',
            amount: 2000,
            currency: 'INR',
            status: 'captured',
          },
        },
      };

      mockPrismaService.webhookEvent.create.mockResolvedValue({
        id: webhookEventId,
        providerEventId: 'event-456',
        eventType: 'payment.captured',
        status: 'RECEIVED',
      });

      mockTransaction.webhookEvent.findUnique.mockResolvedValue({
        id: webhookEventId,
        status: 'RECEIVED',
      });

      // Payment was already successfully processed by another webhook event.
      mockTransaction.payment.findUnique.mockResolvedValue({
        id: paymentId,
        bookingId: 'booking-123',
        providerOrderId: 'order_123',
        providerPaymentId: 'pay_123',
        amount: 2000,
        status: 'SUCCESS',
        booking: {
          id: 'booking-123',
          totalAmount: 2000,
          holdId: 'hold-123',
        },
      });

      mockTransaction.payment.update.mockResolvedValue({
        id: paymentId,
        status: 'SUCCESS',
      });

      mockTransaction.webhookEvent.update.mockResolvedValue({
        id: webhookEventId,
        status: 'PROCESSED',
      });

      const result = await service.registerWebhookEvent(
        'event-456',
        'payment.captured',
        payload,
      );

      expect(result).toEqual({
        received: true,
        duplicate: false,
        status: 'PROCESSED',
      });

      // The existing payment must not be updated again.
      expect(mockTransaction.payment.update).not.toHaveBeenCalled();

      // No hold, inventory, or booking transitions should occur.
      expect(mockTransaction.ticketHold.findUnique).not.toHaveBeenCalled();
      expect(mockTransaction.ticketHold.updateMany).not.toHaveBeenCalled();
      expect(mockTransaction.ticketType.updateMany).not.toHaveBeenCalled();
      expect(mockTransaction.booking.updateMany).not.toHaveBeenCalled();

      // The new webhook event should still be marked processed.
      expect(mockTransaction.webhookEvent.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: webhookEventId },
          data: expect.objectContaining({
            paymentId,
            status: 'PROCESSED',
          }),
        }),
      );
    });

    describe('refund webhook processing', () => {
      const webhookEventId = 'webhook-refund-123';
      const refundId = 'refund-123';
      const paymentId = 'payment-refund-123';
      const providerRefundId = 'rfnd_123';
      const providerPaymentId = 'pay_123';

      const createRefundPayload = (
        event: 'refund.processed' | 'refund.failed',
      ) => ({
        event,
        refund: {
          entity: {
            id: providerRefundId,
            payment_id: providerPaymentId,
            amount: 2000,
            status: event === 'refund.processed' ? 'processed' : 'failed',
            receipt: refundId,
          },
        },
      });

      const setupRefundWebhook = async (
        event: 'refund.processed' | 'refund.failed',
        currentStatus = 'PROCESSING',
      ) => {
        mockPrismaService.webhookEvent.create.mockResolvedValue({
          id: webhookEventId,
          providerEventId: 'event-refund-123',
          eventType: event,
          status: 'RECEIVED',
        });

        mockTransaction.webhookEvent.findUnique.mockResolvedValue({
          id: webhookEventId,
          status: 'RECEIVED',
        });

        mockTransaction.refund.findFirst.mockResolvedValue({
          id: refundId,
          paymentId,
        });

        mockTransaction.refund.findUnique.mockResolvedValue({
          id: refundId,
          paymentId,
          amount: 2000,
          status: currentStatus,
          payment: {
            id: paymentId,
            amount: 2000,
            providerPaymentId,
            status: 'SUCCESS',
          },
        });

        mockTransaction.refund.update.mockResolvedValue({
          id: refundId,
          status: event === 'refund.processed' ? 'SUCCESS' : 'FAILED',
        });

        mockTransaction.refund.aggregate.mockResolvedValue({
          _sum: { amount: 2000 },
        });

        mockTransaction.payment.update.mockResolvedValue({
          id: paymentId,
          status: 'REFUNDED',
        });

        mockTransaction.webhookEvent.update.mockResolvedValue({
          id: webhookEventId,
          status: 'PROCESSED',
        });

        return service.registerWebhookEvent(
          'event-refund-123',
          event,
          createRefundPayload(event),
        );
      };

      it('should mark the refund and payment as fully refunded', async () => {
        await setupRefundWebhook('refund.processed');

        expect(mockTransaction.refund.update).toHaveBeenCalledWith({
          where: { id: refundId },
          data: {
            status: 'SUCCESS',
            processedAt: expect.any(Date),
            failureReason: null,
            providerRefundId,
            processingLeaseUntil: null,
          },
        });

        expect(mockTransaction.refund.aggregate).toHaveBeenCalledWith({
          where: {
            paymentId,
            status: 'SUCCESS',
          },
          _sum: { amount: true },
        });

        expect(mockTransaction.payment.update).toHaveBeenCalledWith({
          where: { id: paymentId },
          data: { status: 'REFUNDED' },
        });

        expect(mockTransaction.webhookEvent.update).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: webhookEventId },
            data: expect.objectContaining({
              paymentId,
              refundId,
              status: 'PROCESSED',
            }),
          }),
        );
      });

      it('should mark the payment as partially refunded', async () => {
        mockPrismaService.webhookEvent.create.mockResolvedValue({
          id: webhookEventId,
          status: 'RECEIVED',
        });

        mockTransaction.webhookEvent.findUnique.mockResolvedValue({
          id: webhookEventId,
          status: 'RECEIVED',
        });

        mockTransaction.refund.findFirst.mockResolvedValue({
          id: refundId,
          paymentId,
        });

        mockTransaction.refund.findUnique.mockResolvedValue({
          id: refundId,
          paymentId,
          amount: 1000,
          status: 'PROCESSING',
          payment: {
            id: paymentId,
            amount: 2000,
            providerPaymentId,
            status: 'SUCCESS',
          },
        });

        mockTransaction.refund.update.mockResolvedValue({ id: refundId });
        mockTransaction.refund.aggregate.mockResolvedValue({
          _sum: { amount: 1000 },
        });

        await service.registerWebhookEvent(
          'event-partial-refund',
          'refund.processed',
          {
            event: 'refund.processed',
            refund: {
              entity: {
                id: providerRefundId,
                payment_id: providerPaymentId,
                amount: 1000,
                status: 'processed',
                receipt: refundId,
              },
            },
          },
        );

        expect(mockTransaction.payment.update).toHaveBeenCalledWith({
          where: { id: paymentId },
          data: { status: 'PARTIALLY_REFUNDED' },
        });
      });

      it('should mark the refund as failed without changing payment status', async () => {
        await setupRefundWebhook('refund.failed');

        expect(mockTransaction.refund.update).toHaveBeenCalledWith({
          where: { id: refundId },
          data: {
            status: 'FAILED',
            failureReason: 'Razorpay reported that the refund failed',
            providerRefundId,
            processingLeaseUntil: null,
          },
        });

        expect(mockTransaction.payment.update).not.toHaveBeenCalled();
        expect(mockTransaction.refund.aggregate).not.toHaveBeenCalled();
      });

      it('should reject a refund with a mismatched amount', async () => {
        mockPrismaService.webhookEvent.create.mockResolvedValue({
          id: webhookEventId,
          status: 'RECEIVED',
        });

        mockTransaction.webhookEvent.findUnique.mockResolvedValue({
          id: webhookEventId,
          status: 'RECEIVED',
        });

        mockTransaction.refund.findFirst.mockResolvedValue({
          id: refundId,
          paymentId,
        });

        mockTransaction.refund.findUnique.mockResolvedValue({
          id: refundId,
          paymentId,
          amount: 2000,
          status: 'PROCESSING',
          payment: {
            id: paymentId,
            amount: 2000,
            providerPaymentId,
            status: 'SUCCESS',
          },
        });

        const payload = createRefundPayload('refund.processed');

        payload.refund.entity.amount = 1000;

        await expect(
          service.registerWebhookEvent(
            'event-refund-invalid',
            'refund.processed',
            payload,
          ),
        ).rejects.toThrow();

        expect(mockTransaction.payment.update).not.toHaveBeenCalled();
      });
    });
  });
});
