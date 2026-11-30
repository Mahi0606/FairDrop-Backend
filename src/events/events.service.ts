import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';
import { CreateEventDto } from './dto/create-event.dto';
import { UpdateEventDto } from './dto/update-event.dto';
import { CreateTicketTypeDto } from './dto/create-ticket-type.dto';

@Injectable()
export class EventsService {
  constructor(private readonly prisma: PrismaService) {}

  private validateEventDates(data: {
    startsAt: string | Date;
    endsAt: string | Date;
    salesStartAt: string | Date;
    salesEndAt: string | Date;
  }) {
    const startsAt = new Date(data.startsAt);
    const endsAt = new Date(data.endsAt);
    const salesStartAt = new Date(data.salesStartAt);
    const salesEndAt = new Date(data.salesEndAt);

    if (
      [startsAt, endsAt, salesStartAt, salesEndAt].some(
        (date) => Number.isNaN(date.getTime()),
      )
    ) {
      throw new BadRequestException('Invalid event date');
    }

    if (endsAt <= startsAt) {
      throw new BadRequestException('Event end must be after event start');
    }

    if (salesEndAt <= salesStartAt) {
      throw new BadRequestException('Sales end must be after sales start');
    }

    if (salesEndAt > startsAt) {
      throw new BadRequestException('Sales must close before the event starts');
    }
  }

  private async getManagedEvent(
    eventId: string,
    userId: string,
    role: string,
  ) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
    });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (role !== 'ADMIN' && event.organizerId !== userId) {
      throw new ForbiddenException('You cannot manage this event');
    }

    return event;
  }

  async create(dto: CreateEventDto, userId: string) {
    this.validateEventDates(dto);

    const slug = `${dto.title
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')}-${Date.now()}`;

    return this.prisma.event.create({
      data: {
        ...dto,
        slug,
        organizerId: userId,
        startsAt: new Date(dto.startsAt),
        endsAt: new Date(dto.endsAt),
        salesStartAt: new Date(dto.salesStartAt),
        salesEndAt: new Date(dto.salesEndAt),
      },
      include: {
        ticketTypes: true,
      },
    });
  }

  async findAll() {
    return this.prisma.event.findMany({
      where: { status: 'PUBLISHED' },
      include: {
        ticketTypes: true,
      },
      orderBy: { startsAt: 'asc' },
    });
  }

  async findOne(eventId: string) {
    const event = await this.prisma.event.findFirst({
      where: {
        id: eventId,
        status: 'PUBLISHED',
      },
      include: {
        ticketTypes: true,
      },
    });

    if (!event) {
      throw new NotFoundException('Published event not found');
    }

    return event;
  }

  async update(
    eventId: string,
    dto: UpdateEventDto,
    userId: string,
    role: string,
  ) {
    const event = await this.getManagedEvent(eventId, userId, role);

    if (event.status !== 'DRAFT') {
      throw new BadRequestException('Only draft events can be edited');
    }

    const merged = {
      startsAt: dto.startsAt ?? event.startsAt,
      endsAt: dto.endsAt ?? event.endsAt,
      salesStartAt: dto.salesStartAt ?? event.salesStartAt,
      salesEndAt: dto.salesEndAt ?? event.salesEndAt,
    };

    this.validateEventDates(merged);

    return this.prisma.event.update({
      where: { id: eventId },
      data: {
        ...dto,
        ...(dto.startsAt && { startsAt: new Date(dto.startsAt) }),
        ...(dto.endsAt && { endsAt: new Date(dto.endsAt) }),
        ...(dto.salesStartAt && {
          salesStartAt: new Date(dto.salesStartAt),
        }),
        ...(dto.salesEndAt && {
          salesEndAt: new Date(dto.salesEndAt),
        }),
      },
    });
  }

  async publish(eventId: string, userId: string, role: string) {
    const event = await this.getManagedEvent(eventId, userId, role);

    if (event.status !== 'DRAFT') {
      throw new BadRequestException('Only draft events can be published');
    }

    const ticketCount = await this.prisma.ticketType.count({
      where: { eventId },
    });

    if (ticketCount === 0) {
      throw new BadRequestException(
        'Add at least one ticket category before publishing',
      );
    }

    return this.prisma.event.update({
      where: { id: eventId },
      data: { status: 'PUBLISHED' },
    });
  }

  async closeSales(eventId: string, userId: string, role: string) {
    const event = await this.getManagedEvent(eventId, userId, role);

    if (event.status !== 'PUBLISHED') {
      throw new BadRequestException('Only published events can close sales');
    }

    return this.prisma.event.update({
      where: { id: eventId },
      data: { status: 'SALES_CLOSED' },
    });
  }

  async createTicketType(
    eventId: string,
    dto: CreateTicketTypeDto,
    userId: string,
    role: string,
  ) {
    const event = await this.getManagedEvent(eventId, userId, role);

    if (event.status !== 'DRAFT') {
      throw new BadRequestException(
        'Ticket categories can only be added to draft events',
      );
    }

    return this.prisma.ticketType.create({
      data: {
        ...dto,
        eventId,
      },
    });
  }
}
