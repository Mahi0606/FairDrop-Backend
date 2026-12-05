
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

      // Return the existing booking on retries.
      const existingBooking = await tx.booking.findUnique({
        where: { holdId },
        include: { payments: true },
      });

      if (existingBooking) {
        if (hold.status !== 'ACTIVE') {
          throw new ConflictException(
            'This hold is no longer available for payment',
          );
        }

        return existingBooking;
      }

      if (hold.status !== 'ACTIVE') {
        throw new ConflictException(
          'This ticket hold is no longer active',
        );
      }

      if (hold.expiresAt <= new Date()) {
        throw new ConflictException(
          'Your ticket hold has expired. Please join the queue again.',
        );
      }

      const totalAmount = hold.unitPrice * hold.quantity;

      // The hold remains ACTIVE until verified payment success.
      return tx.booking.create({
        data: {
          userId: hold.userId,
          ticketTypeId: hold.ticketTypeId,
          holdId: hold.id,
          quantity: hold.quantity,
          totalAmount,
          status: 'PENDING',
        },
        include: {
          payments: true,
        },
      });
    });
  }
}
