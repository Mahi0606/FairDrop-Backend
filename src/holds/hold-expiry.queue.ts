import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';

import { RedisService } from '../redis/redis.service';
import {
  HOLD_EXPIRY_JOB,
  HOLD_EXPIRY_QUEUE,
} from './hold-expiry.constants';

interface HoldExpiryJobData {
  holdId: string;
}

@Injectable()
export class HoldExpiryQueue implements OnModuleDestroy {
  private readonly queue: Queue<HoldExpiryJobData>;

  constructor(private readonly redisService: RedisService) {
    this.queue = new Queue<HoldExpiryJobData>(HOLD_EXPIRY_QUEUE, {
      connection: this.redisService.getClient(),
    });
  }

  async scheduleExpiry(holdId: string, expiresAt: Date): Promise<void> {
    const delay = Math.max(
      0,
      expiresAt.getTime() - Date.now(),
    );

    await this.queue.add(
      HOLD_EXPIRY_JOB,
      { holdId },
      {
        jobId: `hold-expiry-${holdId}`,
        delay: delay + 1000,
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 1000,
        },
        removeOnComplete: 1000,
        removeOnFail: 5000,
      },
    );
  }

  async onModuleDestroy() {
    await this.queue.close();
  }
}