import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';

import { RedisService } from '../redis/redis.service';
import { REFUND_JOB, REFUND_QUEUE } from './refund.constants';

interface RefundJobData {
  refundId: string;
}

@Injectable()
export class RefundQueue implements OnModuleDestroy {
  private readonly queue: Queue<RefundJobData>;

  constructor(private readonly redisService: RedisService) {
    this.queue = new Queue<RefundJobData>(REFUND_QUEUE, {
      connection: this.redisService.getClient(),
    });
  }

  async scheduleRefund(refundId: string): Promise<void> {
    await this.queue.add(
      REFUND_JOB,
      { refundId },
      {
        jobId: `refund-${refundId}`,
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
        removeOnComplete: 1000,
        removeOnFail: 5000,
      },
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}