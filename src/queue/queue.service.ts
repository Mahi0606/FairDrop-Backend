import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';

import { createHmac, createHash, timingSafeEqual } from 'crypto';

import { ConfigService } from '@nestjs/config';

import { Prisma } from '../../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class QueueService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  // --------------------------------------------------
  // ADMISSION TOKEN HELPERS
  // --------------------------------------------------

  private createAdmissionToken(
    entryId: string,
    userId: string,
    eventId: string,
    expiresAt: Date,
  ): string {
    const payload = Buffer.from(
      JSON.stringify({
        sub: userId,
        eventId,
        entryId,
        exp: Math.floor(expiresAt.getTime() / 1000),
      }),
    ).toString('base64url');

    const secret = this.configService.getOrThrow<string>(
      'QUEUE_ADMISSION_SECRET',
    );

    const signature = createHmac('sha256', secret)
      .update(payload)
      .digest('base64url');

    return `${payload}.${signature}`;
  }

  private hashAdmissionToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  // --------------------------------------------------
  // ADMISSION TOKEN VERIFICATION
  // --------------------------------------------------

  async verifyAdmissionToken(token: string, userId: string, eventId: string) {
    if (!token || !userId || !eventId) {
      throw new UnauthorizedException('Invalid admission credentials');
    }

    // 1. Split token into payload and signature.
    const parts = token.split('.');

    if (parts.length !== 2) {
      throw new UnauthorizedException('Malformed admission token');
    }

    const [payload, receivedSignature] = parts;

    // 2. Recalculate the expected signature.
    const secret = this.configService.getOrThrow<string>(
      'QUEUE_ADMISSION_SECRET',
    );

    const expectedSignature = createHmac('sha256', secret)
      .update(payload)
      .digest();

    let actualSignature: Buffer;

    if (!/^[A-Za-z0-9_-]+$/.test(receivedSignature)) {
      throw new UnauthorizedException('Invalid token signature');
    }

    actualSignature = Buffer.from(receivedSignature, 'base64url');

    // 3. Compare signatures safely.
    if (
      actualSignature.length !== expectedSignature.length ||
      !timingSafeEqual(actualSignature, expectedSignature)
    ) {
      throw new UnauthorizedException('Invalid token signature');
    }

    // 4. Decode and validate payload.
    let decoded: {
      sub: string;
      eventId: string;
      entryId: string;
      exp: number;
    };

    try {
      decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      throw new UnauthorizedException('Invalid token payload');
    }

    if (
      typeof decoded.sub !== 'string' ||
      typeof decoded.eventId !== 'string' ||
      typeof decoded.entryId !== 'string' ||
      typeof decoded.exp !== 'number' ||
      !Number.isInteger(decoded.exp)
    ) {
      throw new UnauthorizedException('Invalid token payload');
    }

    // 5. Validate token ownership.
    if (decoded.sub !== userId || decoded.eventId !== eventId) {
      throw new UnauthorizedException(
        'Admission token does not belong to this user or event',
      );
    }

    // 6. Validate token expiration.
    const now = Math.floor(Date.now() / 1000);

    if (decoded.exp <= now) {
      throw new UnauthorizedException('Admission token has expired');
    }

    // 7. Verify the queue entry in PostgreSQL.
    const entry = await this.prisma.queueEntry.findUnique({
      where: {
        id: decoded.entryId,
      },
    });

    if (
      !entry ||
      entry.userId !== userId ||
      entry.eventId !== eventId ||
      entry.status !== 'ADMITTED' ||
      !entry.expiresAt ||
      entry.expiresAt.getTime() <= Date.now() ||
      Math.floor(entry.expiresAt.getTime() / 1000) !== decoded.exp
    ) {
      throw new UnauthorizedException('Queue admission is no longer valid');
    }

    // 8. Verify that this exact token was issued for this entry.
    const receivedHash = Buffer.from(this.hashAdmissionToken(token), 'hex');

    if (!entry.admissionTokenHash) {
      throw new UnauthorizedException('Admission token is invalid');
    }

    const storedHash = Buffer.from(entry.admissionTokenHash, 'hex');

    if (
      receivedHash.length !== storedHash.length ||
      !timingSafeEqual(receivedHash, storedHash)
    ) {
      throw new UnauthorizedException('Admission token is invalid');
    }

    return entry;
  }

  // --------------------------------------------------
  // PRE-SALE COHORT FINALIZATION
  // --------------------------------------------------

  private async finalizePreSaleCohort(
    tx: Prisma.TransactionClient,
    eventId: string,
    finalizedAt: Date | null,
    now: Date,
  ): Promise<Date> {
    // Already finalized: never randomize again.
    if (finalizedAt) {
      return finalizedAt;
    }

    const preSaleEntries = await tx.queueEntry.findMany({
      where: {
        eventId,
        status: 'WAITING',
        isPreSale: true,
        cohortOrder: null,
      },
      select: { id: true },
    });

    // Fisher-Yates shuffle.
    const shuffled = [...preSaleEntries];

    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }

    // Persist randomized positions.
    for (let i = 0; i < shuffled.length; i++) {
      await tx.queueEntry.update({
        where: { id: shuffled[i].id },
        data: {
          cohortOrder: BigInt(i + 1),
        },
      });
    }

    await tx.event.update({
      where: { id: eventId },
      data: {
        queueCohortFinalizedAt: now,
      },
    });

    return now;
  }

  // --------------------------------------------------
  // JOIN QUEUE
  // --------------------------------------------------

  async joinQueue(eventId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      // Lock event to serialize queue operations.
      const events = await tx.$queryRaw<
        {
          id: string;
          status: string;
          salesStartAt: Date;
          salesEndAt: Date;
          queueCohortFinalizedAt: Date | null;
        }[]
      >(Prisma.sql`
        SELECT
          "id",
          "status",
          "salesStartAt",
          "salesEndAt",
          "queueCohortFinalizedAt"
        FROM "Event"
        WHERE "id" = ${eventId}::uuid
        FOR UPDATE
      `);

      const event = events[0];

      if (!event) {
        throw new NotFoundException('Event not found');
      }

      if (event.status !== 'PUBLISHED') {
        throw new ForbiddenException('This event is not available');
      }

      const now = new Date();

      if (now > event.salesEndAt) {
        throw new ForbiddenException('Ticket sales have ended');
      }

      // Preserve an existing active queue position.
      const existingEntry = await tx.queueEntry.findFirst({
        where: {
          eventId,
          userId,
          status: {
            in: ['WAITING', 'ADMITTED'],
          },
        },
      });

      if (existingEntry) {
        return existingEntry;
      }

      let finalizedAt = event.queueCohortFinalizedAt;

      // Finalize pre-sale cohort when sales begin.
      if (now >= event.salesStartAt && !finalizedAt) {
        finalizedAt = await this.finalizePreSaleCohort(
          tx,
          eventId,
          finalizedAt,
          now,
        );
      }

      // Allocate an event-specific sequence number.
      const updatedEvents = await tx.$queryRaw<
        { queueSequenceCounter: bigint }[]
      >(Prisma.sql`
        UPDATE "Event"
        SET "queueSequenceCounter" = "queueSequenceCounter" + 1
        WHERE "id" = ${eventId}::uuid
        RETURNING "queueSequenceCounter"
      `);

      const sequence = updatedEvents[0].queueSequenceCounter;

      // Only users joining before sales start enter the pre-sale cohort.
      const isPreSale = now < event.salesStartAt && finalizedAt === null;

      return tx.queueEntry.create({
        data: {
          eventId,
          userId,
          sequence,
          isPreSale,
          status: 'WAITING',
        },
      });
    });
  }

  // --------------------------------------------------
  // GET QUEUE STATUS
  // --------------------------------------------------

  async getQueueStatus(eventId: string, userId: string) {
    const entry = await this.prisma.queueEntry.findFirst({
      where: {
        eventId,
        userId,
        status: {
          in: ['WAITING', 'ADMITTED'],
        },
      },
    });

    if (!entry) {
      throw new NotFoundException('No active queue entry found');
    }

    if (entry.status === 'ADMITTED') {
      return {
        entryId: entry.id,
        status: entry.status,
        position: 0,
        message: 'You are admitted. You can proceed to booking.',
        expiresAt: entry.expiresAt,
      };
    }

    const waitingEntries = await this.prisma.queueEntry.findMany({
      where: {
        eventId,
        status: 'WAITING',
      },
      orderBy: [
        { isPreSale: 'desc' },
        { cohortOrder: 'asc' },
        { sequence: 'asc' },
      ],
      select: {
        id: true,
      },
    });

    const position =
      waitingEntries.findIndex((item) => item.id === entry.id) + 1;

    return {
      entryId: entry.id,
      status: entry.status,
      position,
      message: 'You are waiting for admission.',
      expiresAt: null,
    };
  }

  // --------------------------------------------------
  // LEAVE QUEUE
  // --------------------------------------------------

  async leaveQueue(eventId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const entry = await tx.queueEntry.findFirst({
        where: {
          eventId,
          userId,
          status: 'WAITING',
        },
      });

      if (!entry) {
        throw new NotFoundException('No waiting queue entry found');
      }

      // Conditional update prevents changing an entry
      // that another operation has already admitted.
      const result = await tx.queueEntry.updateMany({
        where: {
          id: entry.id,
          status: 'WAITING',
        },
        data: {
          status: 'LEFT',
        },
      });

      if (result.count === 0) {
        throw new BadRequestException('Queue entry is no longer waiting');
      }

      return {
        message: 'Successfully left the queue.',
      };
    });
  }

  // --------------------------------------------------
  // ADMIT NEXT USERS
  // --------------------------------------------------

  async admitNext(eventId: string, batchSize = 50) {
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) {
      throw new BadRequestException('Batch size must be between 1 and 100');
    }

    return this.prisma.$transaction(async (tx) => {
      // Lock event to coordinate admission and cohort finalization.
      const events = await tx.$queryRaw<
        {
          id: string;
          status: string;
          salesStartAt: Date;
          salesEndAt: Date;
          queueCohortFinalizedAt: Date | null;
        }[]
      >(Prisma.sql`
        SELECT
          "id",
          "status",
          "salesStartAt",
          "salesEndAt",
          "queueCohortFinalizedAt"
        FROM "Event"
        WHERE "id" = ${eventId}::uuid
        FOR UPDATE
      `);

      const event = events[0];

      if (!event) {
        throw new NotFoundException('Event not found');
      }

      const now = new Date();

      if (
        event.status !== 'PUBLISHED' ||
        now < event.salesStartAt ||
        now > event.salesEndAt
      ) {
        throw new ForbiddenException(
          'Event is not currently accepting admissions',
        );
      }

      // Ensure the pre-sale cohort is randomized before admission.
      if (!event.queueCohortFinalizedAt) {
        await this.finalizePreSaleCohort(tx, eventId, null, now);
      }

      // Select the next users in fair queue order.
      const entries = await tx.$queryRaw<
        {
          id: string;
          userId: string;
        }[]
      >(Prisma.sql`
        SELECT
          "id",
          "userId"
        FROM "QueueEntry"
        WHERE "eventId" = ${eventId}::uuid
          AND "status" = 'WAITING'
        ORDER BY
          "isPreSale" DESC,
          "cohortOrder" ASC NULLS LAST,
          "sequence" ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      `);

      const expiresAt = new Date(now.getTime() + 5 * 60 * 1000);

      const admitted: {
        entryId: string;
        userId: string;
        token: string;
        expiresAt: Date;
      }[] = [];

      for (const entry of entries) {
        const token = this.createAdmissionToken(
          entry.id,
          entry.userId,
          eventId,
          expiresAt,
        );

        await tx.queueEntry.update({
          where: {
            id: entry.id,
          },
          data: {
            status: 'ADMITTED',
            admittedAt: now,
            expiresAt,
            admissionTokenHash: this.hashAdmissionToken(token),
          },
        });

        admitted.push({
          entryId: entry.id,
          userId: entry.userId,
          token,
          expiresAt,
        });
      }

      return {
        eventId,
        admittedCount: admitted.length,
        admitted,
      };
    });
  }
}
