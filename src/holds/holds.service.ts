
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateHoldDto } from './dto/create-hold.dto';
import { HoldExpiryQueue } from './hold-expiry.queue';

const HOLD_DURATION_MS = 5 * 60 * 1000;
const MAX_TICKETS_PER_HOLD = 5;

@Injectable()
export class HoldsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly holdExpiryQueue: HoldExpiryQueue,
  ) {}

  async createHold(
    eventId: string,
    userId: string,
    queueEntryId: string,
    idempotencyKey: string,
    dto: CreateHoldDto,
  ) {
    // Basic request validation
    if (!idempotencyKey || !idempotencyKey.trim()) {
      throw new BadRequestException(
        'Idempotency key is required',
      );
    }

    if (idempotencyKey.length > 255) {
      throw new BadRequestException(
        'Idempotency key cannot exceed 255 characters',
      );
    }

    if (
      dto.quantity < 1 ||
      dto.quantity > MAX_TICKETS_PER_HOLD
    ) {
      throw new BadRequestException(
        `You can hold between 1 and ${MAX_TICKETS_PER_HOLD} tickets`,
      );
    }

    const hold = await this.prisma.$transaction(async (tx) => {
      /*
       * 1. Lock the queue entry.
       *
       * This prevents concurrent requests from using the same
       * admission to create multiple holds.
       */
      const queueEntries = await tx.$queryRaw<
        { id: string }[]
      >`
        SELECT "id"
        FROM "QueueEntry"
        WHERE "id" = ${queueEntryId}::uuid
          AND "eventId" = ${eventId}::uuid
          AND "userId" = ${userId}::uuid
        FOR UPDATE
      `;

      if (queueEntries.length === 0) {
        throw new ConflictException(
          'Invalid queue admission',
        );
      }

      const queueEntry = await tx.queueEntry.findUnique({
        where: {
          id: queueEntryId,
        },
        select: {
          id: true,
          status: true,
          expiresAt: true,
        },
      });

      if (
        !queueEntry ||
        queueEntry.status !== 'ADMITTED' ||
        !queueEntry.expiresAt ||
        queueEntry.expiresAt <= new Date()
      ) {
        throw new ConflictException(
          'Your queue admission has expired or is invalid',
        );
      }

      /*
       * 2. Check idempotency.
       *
       * A retry with the same key and same request returns
       * the original hold instead of reserving inventory again.
       */
      const existingHold = await tx.ticketHold.findUnique({
        where: {
          idempotencyKey,
        },
      });

      if (existingHold) {
        const isSameRequest =
          existingHold.userId === userId &&
          existingHold.ticketTypeId === dto.ticketTypeId &&
          existingHold.queueEntryId === queueEntryId &&
          existingHold.quantity === dto.quantity;

        if (!isSameRequest) {
          throw new ConflictException(
            'Idempotency key has already been used for a different request',
          );
        }

        return existingHold;
      }

      /*
       * 3. Prevent reuse of an admission that has already
       * been converted into a booking.
       */
      const convertedHold = await tx.ticketHold.findFirst({
        where: {
          queueEntryId,
          status: 'CONVERTED',
        },
        select: {
          id: true,
        },
      });

      if (convertedHold) {
        throw new ConflictException(
          'This queue admission has already been used',
        );
      }

      /*
       * 4. Expire any previous hold that has passed its expiry.
       *
       * The conditional update ensures inventory is released
       * only once.
       */
      const now = new Date();

      const expiredHold = await tx.ticketHold.findFirst({
        where: {
          queueEntryId,
          status: 'ACTIVE',
          expiresAt: {
            lte: now,
          },
        },
        select: {
          id: true,
          ticketTypeId: true,
          quantity: true,
        },
      });

      if (expiredHold) {
        const expiryResult = await tx.ticketHold.updateMany({
          where: {
            id: expiredHold.id,
            status: 'ACTIVE',
            expiresAt: {
              lte: now,
            },
          },
          data: {
            status: 'EXPIRED',
          },
        });

        if (expiryResult.count === 1) {
          const releaseResult = await tx.ticketType.updateMany({
            where: {
              id: expiredHold.ticketTypeId,
              reservedQuantity: {
                gte: expiredHold.quantity,
              },
            },
            data: {
              reservedQuantity: {
                decrement: expiredHold.quantity,
              },
            },
          });

          if (releaseResult.count !== 1) {
            throw new Error(
              `Failed to release inventory for expired hold ${expiredHold.id}`,
            );
          }
        }
      }

      /*
       * 5. Ensure there is no other active hold for this
       * queue admission.
       */
      const activeHold = await tx.ticketHold.findFirst({
        where: {
          queueEntryId,
          status: 'ACTIVE',
        },
        select: {
          id: true,
        },
      });

      if (activeHold) {
        throw new ConflictException(
          'An active hold already exists for this queue admission',
        );
      }

      /*
       * 6. Atomically reserve inventory.
       *
       * PostgreSQL performs the availability check and increment
       * in one statement. This prevents overselling when multiple
       * users try to reserve tickets simultaneously.
       *
       * Price is read from the database and saved as a snapshot
       * in the hold.
       */
      const reservedTickets = await tx.$queryRaw<
        { id: string; price: number }[]
      >`
        UPDATE "TicketType"
        SET
          "reservedQuantity" = "reservedQuantity" + ${dto.quantity},
          "updatedAt" = NOW()
        WHERE
          "id" = ${dto.ticketTypeId}::uuid
          AND "eventId" = ${eventId}::uuid
          AND (
            "totalQuantity" - "reservedQuantity" - "soldQuantity"
          ) >= ${dto.quantity}
        RETURNING "id", "price"
      `;

      if (reservedTickets.length === 0) {
        const ticketType = await tx.ticketType.findFirst({
          where: {
            id: dto.ticketTypeId,
            eventId,
          },
          select: {
            id: true,
          },
        });

        if (!ticketType) {
          throw new NotFoundException(
            'Ticket category not found for this event',
          );
        }

        throw new ConflictException(
          'Not enough tickets available',
        );
      }

      const ticketPrice = reservedTickets[0].price;

      /*
       * 7. Create the hold with a five-minute expiry.
       */
      const expiresAt = new Date(
        Date.now() + HOLD_DURATION_MS,
      );

      const createdHold = await tx.ticketHold.create({
        data: {
          userId,
          ticketTypeId: dto.ticketTypeId,
          queueEntryId,
          quantity: dto.quantity,
          unitPrice: ticketPrice,
          idempotencyKey,
          expiresAt,
          status: 'ACTIVE',
        },
        select: {
          id: true,
          userId: true,
          ticketTypeId: true,
          queueEntryId: true,
          quantity: true,
          unitPrice: true,
          idempotencyKey: true,
          expiresAt: true,
          status: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      return createdHold;
    });

    /*
     * 8. Schedule automatic expiry AFTER the database transaction
     * commits.
     *
     * This also safely handles retries for an existing active hold.
     */
    if (hold.status === 'ACTIVE') {
      await this.holdExpiryQueue.scheduleExpiry(
        hold.id,
        hold.expiresAt,
      );
    }

    return hold;
  }
}
