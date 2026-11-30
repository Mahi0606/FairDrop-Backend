import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';

import { Job, Worker } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

import {
  HOLD_EXPIRY_JOB,
  HOLD_EXPIRY_QUEUE,
} from './hold-expiry.constants';

interface HoldExpiryJobData {
  holdId: string;
}

@Injectable()
export class HoldExpiryProcessor
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(HoldExpiryProcessor.name);

  private worker: Worker<HoldExpiryJobData>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
  ) {}

  onModuleInit() {
    this.worker = new Worker<HoldExpiryJobData>(
      HOLD_EXPIRY_QUEUE,
      async (job: Job<HoldExpiryJobData>) => {
        if (job.name !== HOLD_EXPIRY_JOB) {
          return;
        }

        await this.expireHold(job.data.holdId);
      },
      {
        connection: this.redisService.getClient(),
        concurrency: 10,
      },
    );

    this.worker.on('completed', (job) => {
      this.logger.log(`Hold expiry job completed: ${job.id}`);
    });

    this.worker.on('failed', (job, error) => {
      this.logger.error(
        `Hold expiry job failed: ${job?.id}`,
        error.stack,
      );
    });

    this.worker.on('error', (error) => {
      this.logger.error('Hold expiry worker error', error.stack);
    });

    this.logger.log('Hold expiry worker started');
  }

  private async expireHold(holdId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const now = new Date();

      // Only one worker can successfully transition this hold.
      const result = await tx.ticketHold.updateMany({
        where: {
          id: holdId,
          status: 'ACTIVE',
          expiresAt: {
            lte: now,
          },
        },
        data: {
          status: 'EXPIRED',
        },
      });

      // Already expired, converted, or not yet due.
      if (result.count === 0) {
        return;
      }

      // Release the reserved inventory exactly once.
      const hold = await tx.ticketHold.findUnique({
        where: { id: holdId },
        select: {
          ticketTypeId: true,
          quantity: true,
        },
      });

      if (!hold) {
        throw new Error(`Hold not found: ${holdId}`);
      }

      const releaseResult = await tx.ticketType.updateMany({
        where: {
          id: hold.ticketTypeId,
          reservedQuantity: {
            gte: hold.quantity,
          },
        },
        data: {
          reservedQuantity: {
            decrement: hold.quantity,
          },
        },
      });

      if (releaseResult.count !== 1) {
        throw new Error(
          `Could not release inventory for hold ${holdId}`,
        );
      }

      this.logger.log(`Expired hold and released inventory: ${holdId}`);
    });
  }

  async onModuleDestroy() {
    if (this.worker) {
      await this.worker.close();
    }
  }
}