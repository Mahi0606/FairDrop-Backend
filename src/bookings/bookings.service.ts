import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class BookingsService {
  constructor(private readonly prisma: PrismaService) {}

  async createBooking(holdId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      /*
       * 1. Lock the hold row.
       *
       * The expiry worker and booking request must not
       * successfully process the same hold simultaneously.
       */
      const lockedHolds = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id"
        FROM "TicketHold"
        WHERE "id" = ${holdId}::uuid
          AND "userId" = ${userId}::uuid
        FOR UPDATE
      `;

      if (lockedHolds.length === 0) {
        throw new NotFoundException('Ticket hold not found');
      }

      /*
       * 2. Fetch the latest hold state after acquiring the lock.
       */
      const hold = await tx.ticketHold.findUnique({
        where: { id: holdId },
        select: {
          id: true,
          userId: true,
          ticketTypeId: true,
          quantity: true,
          unitPrice: true,
          expiresAt: true,
          status: true,
        },
      });

      if (!hold) {
        throw new NotFoundException('Ticket hold not found');
      }

      /*
       * 3. Handle retries.
       *
       * If this hold was already converted, return its
       * existing booking instead of creating another one.
       */
      if (hold.status === 'CONVERTED') {
        const existingBooking = await tx.booking.findUnique({
          where: { holdId },
        });

        if (existingBooking) {
          return existingBooking;
        }

        throw new ConflictException(
          'This hold has already been converted',
        );
      }

      /*
       * 4. Verify that the hold is active and hasn't expired.
       */
      if (hold.status !== 'ACTIVE') {
        throw new ConflictException(
          'This ticket hold is no longer active',
        );
      }

      const now = new Date();

      if (hold.expiresAt <= now) {
        throw new ConflictException(
          'Your ticket hold has expired. Please join the queue again.',
        );
      }

      /*
       * 5. Convert the hold.
       *
       * The conditional update is an additional safety check.
       * Inventory remains reserved; we do not increment it again.
       */
      const conversion = await tx.ticketHold.updateMany({
        where: {
          id: holdId,
          userId,
          status: 'ACTIVE',
          expiresAt: {
            gt: now,
          },
        },
        data: {
          status: 'CONVERTED',
        },
      });

      if (conversion.count !== 1) {
        throw new ConflictException(
          'Unable to convert this hold. It may have expired.',
        );
      }

      /*
       * 6. Create a pending booking using the saved price snapshot.
       *
       * Prices are stored in paise.
       */
      const totalAmount = hold.unitPrice * hold.quantity;

      const booking = await tx.booking.create({
        data: {
          userId: hold.userId,
          ticketTypeId: hold.ticketTypeId,
          holdId: hold.id,
          quantity: hold.quantity,
          totalAmount,
          status: 'PENDING',
        },
        select: {
          id: true,
          userId: true,
          ticketTypeId: true,
          holdId: true,
          quantity: true,
          totalAmount: true,
          status: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      return booking;
    });
  }
}