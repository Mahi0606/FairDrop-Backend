import { jest } from '@jest/globals';

import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

import { RefundProcessor } from './refund.processor';

describe('RefundProcessor', () => {
  let processor: RefundProcessor;

  const mockPrisma = {
    refund: {
      findUnique: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
      updateMany: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
    },
  };

  const mockRedis = {
    getClient: jest.fn(),
  };

  const mockConfig = {
    get: jest.fn((key: string) => {
      const values: Record<string, string> = {
        RAZORPAY_KEY_ID: 'test_key',
        RAZORPAY_KEY_SECRET: 'test_secret',
      };

      return values[key];
    }),
  };

  const refundFixture = {
    id: 'refund-123',
    amount: 2000,
    status: 'PENDING',
    providerRefundId: null,
    idempotencyKey: 'late-payment-refund-payment-123',
    processingLeaseUntil: null,
    payment: {
      id: 'payment-123',
      providerPaymentId: 'pay_razorpay_123',
      status: 'SUCCESS',
    },
  };

  const processRefund = (refundId: string) =>
    (
      processor as unknown as {
        processRefund: (id: string) => Promise<void>;
      }
    ).processRefund(refundId);

  beforeEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();

    mockPrisma.refund.findUnique.mockResolvedValue(refundFixture);
    mockPrisma.refund.updateMany.mockResolvedValue({ count: 1 });

    processor = new RefundProcessor(
      mockPrisma as unknown as PrismaService,
      mockRedis as unknown as RedisService,
      mockConfig as unknown as ConfigService,
    );
  });

  describe('processRefund', () => {
    it('should submit a refund and save the Razorpay refund ID', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            id: 'rfnd_123',
            payment_id: 'pay_razorpay_123',
            amount: 2000,
            status: 'pending',
          }),
          { status: 200 },
        ),
      );

      await processRefund('refund-123');

      expect(mockPrisma.refund.findUnique).toHaveBeenCalledWith({
        where: { id: 'refund-123' },
        include: { payment: true },
      });

      expect(mockPrisma.refund.updateMany).toHaveBeenCalledTimes(2);

      expect(mockPrisma.refund.updateMany).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'refund-123',
            providerRefundId: null,
          }),
          data: expect.objectContaining({
            status: 'PROCESSING',
            processingLeaseUntil: expect.any(Date),
          }),
        }),
      );

      expect(fetchSpy).toHaveBeenCalledWith(
        'https://api.razorpay.com/v1/payments/pay_razorpay_123/refund',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'X-Refund-Idempotency': 'late-payment-refund-payment-123',
          }),
          body: JSON.stringify({
            amount: 2000,
            receipt: 'refund-123',
          }),
        }),
      );

      expect(mockPrisma.refund.updateMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'refund-123',
            providerRefundId: null,
          }),
          data: expect.objectContaining({
            providerRefundId: 'rfnd_123',
            processingLeaseUntil: null,
          }),
        }),
      );
    });

    it('should not call Razorpay when another worker owns the refund', async () => {
      mockPrisma.refund.updateMany.mockResolvedValue({ count: 0 });

      const fetchSpy = jest.spyOn(globalThis, 'fetch');

      await processRefund('refund-123');

      expect(mockPrisma.refund.updateMany).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('should allow reclaiming a PROCESSING refund after its lease expires', async () => {
      mockPrisma.refund.findUnique.mockResolvedValue({
        ...refundFixture,
        status: 'PROCESSING',
        processingLeaseUntil: new Date(Date.now() - 60_000),
      });

      jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            id: 'rfnd_reclaimed',
            payment_id: 'pay_razorpay_123',
            amount: 2000,
            status: 'pending',
          }),
          { status: 200 },
        ),
      );

      await processRefund('refund-123');

      expect(mockPrisma.refund.updateMany).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([
              {
                status: 'PROCESSING',
                OR: [
                  { processingLeaseUntil: null },
                  {
                    processingLeaseUntil: {
                      lte: expect.any(Date),
                    },
                  },
                ],
              },
            ]),
          }),
        }),
      );
    });

    it('should skip a refund that already has a Razorpay refund ID', async () => {
      mockPrisma.refund.findUnique.mockResolvedValue({
        ...refundFixture,
        status: 'PROCESSING',
        providerRefundId: 'rfnd_existing',
      });

      const fetchSpy = jest.spyOn(globalThis, 'fetch');

      await processRefund('refund-123');

      expect(mockPrisma.refund.updateMany).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('should preserve the refund claim when the Razorpay request fails', async () => {
      jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('Network timeout'));

      await expect(processRefund('refund-123')).rejects.toThrow(
        'Network timeout',
      );

      // The claim remains PROCESSING with its lease.
      // BullMQ can retry after the lease expires.
      expect(mockPrisma.refund.updateMany).toHaveBeenCalledTimes(1);

      expect(mockPrisma.refund.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'PROCESSING',
            processingLeaseUntil: expect.any(Date),
          }),
        }),
      );
    });
  });
});
