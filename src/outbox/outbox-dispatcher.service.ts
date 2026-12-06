import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';
import { RefundQueue } from '../refunds/refund.queue';
class PermanentOutboxEventError extends Error {}

interface OutboxPayload {
  refundId: string;
}

interface ClaimedOutboxEvent {
  id: string;
  eventType: string;
  payload: unknown;
  attempts: number;
}

@Injectable()
export class OutboxDispatcherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxDispatcherService.name);

  private readonly pollIntervalMs = 2000;
  private readonly batchSize = 50;
  private readonly leaseDurationMs = 60_000;

  private timer: ReturnType<typeof setInterval> | undefined;
  private isPolling = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly refundQueue: RefundQueue,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.dispatchPendingEvents();
    }, this.pollIntervalMs);

    this.logger.log('Outbox dispatcher started');
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
    }

    // Allow an active polling cycle to finish before shutdown.
    while (this.isPolling) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private async dispatchPendingEvents(): Promise<void> {
    if (this.isPolling) return;

    this.isPolling = true;

    try {
      const events = await this.claimEvents();

      for (const event of events) {
        await this.dispatchEvent(event);
      }
    } catch (error) {
      this.logger.error(
        'Failed to dispatch outbox events',
        error instanceof Error ? error.stack : String(error),
      );
    } finally {
      this.isPolling = false;
    }
  }

  private async claimEvents(): Promise<ClaimedOutboxEvent[]> {
    return this.prisma.$transaction(async (tx) => {
      const staleLockTime = new Date(Date.now() - this.leaseDurationMs);

      const events = await tx.$queryRaw<ClaimedOutboxEvent[]>`
        WITH candidates AS (
          SELECT id
          FROM "OutboxEvent"
          WHERE
            (
              status = 'PENDING'
              AND "nextAttemptAt" <= NOW()
            )
            OR
            (
              status = 'PROCESSING'
              AND "lockedAt" < ${staleLockTime}
            )
          ORDER BY "createdAt" ASC
          LIMIT ${this.batchSize}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE "OutboxEvent" AS event
        SET
          status = 'PROCESSING',
          attempts = event.attempts + 1,
          "lockedAt" = NOW()
        FROM candidates
        WHERE event.id = candidates.id
        RETURNING
          event.id,
          event."eventType",
          event.payload,
          event.attempts
      `;

      return events;
    });
  }

  private async dispatchEvent(event: ClaimedOutboxEvent): Promise<void> {
    try {
      if (event.eventType !== 'refund.process') {
        throw new PermanentOutboxEventError(
          `Unsupported outbox event: ${event.eventType}`,
        );
      }

      const payload = event.payload as Partial<OutboxPayload>;

      if (
        !payload ||
        typeof payload.refundId !== 'string' ||
        !payload.refundId
      ) {
        throw new PermanentOutboxEventError(
          `Invalid refund payload for event: ${event.id}`,
        );
      }

      await this.refundQueue.scheduleRefund(payload.refundId);

      await this.prisma.outboxEvent.update({
        where: { id: event.id },
        data: {
          status: 'PROCESSED',
          processedAt: new Date(),
          lockedAt: null,
          lastError: null,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      const isPermanent = error instanceof PermanentOutboxEventError;
      const maxAttemptsReached = event.attempts >= 10;

      if (isPermanent || maxAttemptsReached) {
        await this.prisma.outboxEvent.update({
          where: { id: event.id },
          data: {
            status: 'FAILED',
            lockedAt: null,
            lastError: message.slice(0, 2000),
          },
        });

        this.logger.error(
          `Outbox event ${event.id} permanently failed: ${message}`,
        );

        return;
      }

      const delayMs = Math.min(
        1000 * 2 ** Math.min(event.attempts, 10),
        15 * 60 * 1000,
      );

      await this.prisma.outboxEvent.update({
        where: { id: event.id },
        data: {
          status: 'PENDING',
          lockedAt: null,
          nextAttemptAt: new Date(Date.now() + delayMs),
          lastError: message.slice(0, 2000),
        },
      });

      this.logger.error(
        `Outbox event ${event.id} failed; retrying in ${delayMs}ms`,
      );
    }
  }
}
