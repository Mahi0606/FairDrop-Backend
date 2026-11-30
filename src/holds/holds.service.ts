
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { Prisma } from '../../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import { CreateHoldDto } from './dto/create-hold.dto';

@Injectable()
export class HoldsService {
  private readonly HOLD_DURATION_MS = 5 * 60 * 1000;
  private readonly MAX_TICKETS_PER_HOLD = 5;

  constructor(private readonly prisma: PrismaService) {}

  async createHold(
    eventId: string,
    userId: string,
    queueEntryId: string,
    idempotencyKey: string,
    dto: CreateHoldDto,
  ) {
    // 1. Validate request.
    if (
      !idempotencyKey ||
      idempotencyKey.trim().length === 0 ||
      idempotencyKey.length > 255
    ) {
      throw new BadRequestException(
        'A valid Idempotency-Key header is required',
      );
    }

    if (
      !Number.isInteger(dto.quantity) ||
      dto.quantity < 1 ||
      dto.quantity > this.MAX_TICKETS_PER_HOLD
    ) {
      throw new BadRequestException(
        'Ticket quantity must be between 1 and 5',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      // 2. Lock the queue entry.
      // This serializes hold creation for the same admission.
      const entries = await tx.$queryRaw<
        {
          id: string;
          userId: string;
          eventId: string;
          status: string;
          expiresAt: Date | null;
        }[]
      >(Prisma.sql`
        SELECT
          "id",
          "userId",
          "eventId",
          "status",
          "expiresAt"
        FROM "QueueEntry"
        WHERE "id" = ${queueEntryId}::uuid
        FOR UPDATE
      `);

      const entry = entries[0];

      if (
        !entry ||
        entry.userId !== userId ||
        entry.eventId !== eventId ||
        entry.status !== 'ADMITTED' ||
        !entry.expiresAt ||
        entry.expiresAt.getTime() <= Date.now()
      ) {
        throw new ConflictException(
          'Queue admission is no longer valid',
        );
      }

      // 3. Check idempotency.
      const existingByKey = await tx.ticketHold.findUnique({
        where: { idempotencyKey },
      });

      if (existingByKey) {
        const sameRequest =
          existingByKey.userId === userId &&
          existingByKey.queueEntryId === queueEntryId &&
          existingByKey.ticketTypeId === dto.ticketTypeId &&
          existingByKey.quantity === dto.quantity;

        if (!sameRequest) {
          throw new ConflictException(
            'Idempotency key was already used for a different request',
          );
        }

        return existingByKey;
      }

      // 4. Prevent reuse after a hold has been converted.
      const convertedHold = await tx.ticketHold.findFirst({
        where: {
          queueEntryId,
          status: 'CONVERTED',
        },
        select: { id: true },
      });

      if (convertedHold) {
        throw new ConflictException(
          'This queue admission has already been used',
        );
      }

      // 5. Release an expired active hold, if one exists.
      const now = new Date();

      const expiredHold = await tx.ticketHold.findFirst({
        where: {
          queueEntryId,
          status: 'ACTIVE',
          expiresAt: { lte: now },
        },
      });

      if (expiredHold) {
        const expiryResult = await tx.ticketHold.updateMany({
          where: {
            id: expiredHold.id,
            status: 'ACTIVE',
            expiresAt: { lte: now },
          },
          data: {
            status: 'EXPIRED',
          },
        });

        // Release reserved inventory only if the hold
        // was successfully transitioned to EXPIRED.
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
              'Inventory reservation could not be released',
            );
          }
        }
      }

      // 6. Ensure there is no other active hold.
      const activeHold = await tx.ticketHold.findFirst({
        where: {
          queueEntryId,
          status: 'ACTIVE',
        },
      });

      if (activeHold) {
        throw new ConflictException(
          'An active ticket hold already exists for this admission',
        );
      }

      // 7. Atomically reserve inventory.
      const inventory = await tx.$queryRaw<
        { id: string; price: number }[]
      >(Prisma.sql`
        UPDATE "TicketType"
        SET
          "reservedQuantity" = "reservedQuantity" + ${dto.quantity},
          "updatedAt" = NOW()
        WHERE "id" = ${dto.ticketTypeId}::uuid
          AND "eventId" = ${eventId}::uuid
          AND "totalQuantity" - "reservedQuantity" - "soldQuantity"
              >= ${dto.quantity}
        RETURNING "id", "price"
      `);

      if (inventory.length === 0) {
        const ticketType = await tx.ticketType.findFirst({
          where: {
            id: dto.ticketTypeId,
            eventId,
          },
          select: { id: true },
        });

        if (!ticketType) {
          throw new NotFoundException(
            'Ticket category not found for this event',
          );
        }

        throw new ConflictException(
          'Not enough tickets are currently available',
        );
      }

      // 8. Calculate hold expiry.
      const expiresAt = new Date(
        now.getTime() + this.HOLD_DURATION_MS,
      );

      // 9. Create hold and save the ticket price snapshot.
      // If this fails, the inventory update rolls back too.
      return tx.ticketHold.create({
        data: {
          userId,
          ticketTypeId: dto.ticketTypeId,
          queueEntryId,
          quantity: dto.quantity,
          unitPrice: inventory[0].price,
          idempotencyKey,
          expiresAt,
          status: 'ACTIVE',
        },
        select: {
          id: true,
          ticketTypeId: true,
          queueEntryId: true,
          quantity: true,
          unitPrice: true,
          expiresAt: true,
          status: true,
          createdAt: true,
        },
      });
    });
  }
}
