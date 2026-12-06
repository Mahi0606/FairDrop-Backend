import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';

import { Job, Worker } from 'bullmq';

import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

import { REFUND_JOB, REFUND_QUEUE } from './refund.constants';

interface RefundJobData {
  refundId: string;
}

interface RazorpayRefundResponse {
  id: string;
  payment_id: string;
  amount: number;
  status: 'pending' | 'processed' | 'failed';
}

@Injectable()
export class RefundProcessor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RefundProcessor.name);
  private worker: Worker<RefundJobData>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly configService: ConfigService,
  ) {}

  onModuleInit() {
    this.worker = new Worker<RefundJobData>(
      REFUND_QUEUE,
      async (job: Job<RefundJobData>) => {
        if (job.name !== REFUND_JOB) {
          return;
        }

        await this.processRefund(job.data.refundId);
      },
      {
        connection: this.redisService.getClient(),
        concurrency: 5,
      },
    );

    this.worker.on('completed', (job) => {
      this.logger.log(`Refund job completed: ${job.id}`);
    });

    this.worker.on('failed', (job, error) => {
      this.logger.error(
        `Refund job failed: ${job?.id}`,
        error.stack,
      );
    });

    this.worker.on('error', (error) => {
      this.logger.error('Refund worker error', error.stack);
    });

    this.logger.log('Refund worker started');
  }

  private async processRefund(refundId: string): Promise<void> {
    const refund = await this.prisma.refund.findUnique({
      where: { id: refundId },
      include: {
        payment: true,
      },
    });

    if (!refund) {
      throw new Error(`Refund not found: ${refundId}`);
    }

    // A completed refund must never be submitted again.
    if (refund.status === 'SUCCESS') {
      return;
    }

    if (!refund.payment.providerPaymentId) {
      throw new Error(
        `Razorpay payment ID missing for refund: ${refundId}`,
      );
    }

    if (
      refund.payment.status !== 'SUCCESS' &&
      refund.payment.status !== 'PARTIALLY_REFUNDED'
    ) {
      throw new Error(
        `Payment is not eligible for refund: ${refund.payment.id}`,
      );
    }

    const keyId = this.configService.get<string>('RAZORPAY_KEY_ID');
    const keySecret = this.configService.get<string>(
      'RAZORPAY_KEY_SECRET',
    );

    if (!keyId || !keySecret) {
      throw new Error('Razorpay credentials are not configured');
    }

    // Persist PROCESSING before making the external API request.
    await this.prisma.refund.updateMany({
      where: {
        id: refund.id,
        status: { in: ['PENDING', 'PROCESSING'] },
      },
      data: {
        status: 'PROCESSING',
        failureReason: null,
      },
    });

    const credentials = Buffer.from(
      `${keyId}:${keySecret}`,
    ).toString('base64');

    const response = await fetch(
      `https://api.razorpay.com/v1/payments/${refund.payment.providerPaymentId}/refund`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${credentials}`,
          'Content-Type': 'application/json',
          'X-Refund-Idempotency': refund.idempotencyKey,
        },
        body: JSON.stringify({
          amount: refund.amount,
          receipt: refund.id,
        }),
        signal: AbortSignal.timeout(15000),
      },
    );

    if (!response.ok) {
      const errorBody = await response.text();

      throw new Error(
        `Razorpay refund request failed (${response.status}): ${errorBody}`,
      );
    }

    const result =
      (await response.json()) as RazorpayRefundResponse;

    if (
      !result.id ||
      result.payment_id !== refund.payment.providerPaymentId ||
      result.amount !== refund.amount
    ) {
      throw new Error('Invalid Razorpay refund response');
    }

    if (result.status === 'failed') {
      await this.prisma.refund.update({
        where: { id: refund.id },
        data: {
          status: 'FAILED',
          providerRefundId: result.id,
          failureReason: 'Razorpay reported that the refund failed',
        },
      });

      return;
    }

    // Razorpay accepted the refund. Keep it PROCESSING until
    // a verified refund webhook confirms its final status.
    await this.prisma.refund.update({
      where: { id: refund.id },
      data: {
        status: 'PROCESSING',
        providerRefundId: result.id,
        failureReason: null,
      },
    });

    this.logger.log(
      `Razorpay refund submitted: ${refund.id} -> ${result.id}`,
    );
  }

  async onModuleDestroy() {
    if (this.worker) {
      await this.worker.close();
    }
  }
}