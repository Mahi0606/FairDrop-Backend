import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';

import { OutboxDispatcherService } from './outbox-dispatcher.service';
import { PrismaService } from '../prisma/prisma.service';
import { RefundQueue } from '../refunds/refund.queue';

interface ClaimedOutboxEvent {
  id: string;
  eventType: string;
  payload: unknown;
  attempts: number;
}

interface TransactionMock {
  $queryRaw: jest.Mock<(...args: any[]) => Promise<ClaimedOutboxEvent[]>>;
}

interface PrismaMock {
  $transaction: jest.Mock<
    (callback: (tx: TransactionMock) => Promise<unknown>) => Promise<unknown>
  >;
  outboxEvent: {
    update: jest.Mock<
      (args: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => Promise<Record<string, unknown>>
    >;
  };
}

describe('OutboxDispatcherService', () => {
  let service: OutboxDispatcherService;

  const refundQueueMock = {
    scheduleRefund: jest.fn<() => Promise<void>>(),
  };

  const transactionMock: TransactionMock = {
    $queryRaw: jest.fn<(...args: any[]) => Promise<ClaimedOutboxEvent[]>>(),
  };

  const prismaMock: PrismaMock = {
    $transaction:
      jest.fn<
        (
          callback: (tx: TransactionMock) => Promise<unknown>,
        ) => Promise<unknown>
      >(),
    outboxEvent: {
      update:
        jest.fn<
          (args: {
            where: { id: string };
            data: Record<string, unknown>;
          }) => Promise<Record<string, unknown>>
        >(),
    },
  };

  const pendingEvent = {
    id: 'outbox-123',
    eventType: 'refund.process',
    payload: {
      refundId: 'refund-123',
    },
    attempts: 1,
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OutboxDispatcherService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: RefundQueue, useValue: refundQueueMock },
      ],
    }).compile();

    service = module.get<OutboxDispatcherService>(OutboxDispatcherService);

    prismaMock.$transaction.mockImplementation(
      async (callback: (tx: typeof transactionMock) => Promise<unknown>) =>
        callback(transactionMock),
    );

    transactionMock.$queryRaw.mockResolvedValue([pendingEvent]);
    refundQueueMock.scheduleRefund.mockResolvedValue(undefined);
    prismaMock.outboxEvent.update.mockResolvedValue({});
  });

  afterEach(async () => {
    await service.onModuleDestroy();
  });

  const dispatch = async () => {
    await (
      service as unknown as {
        dispatchPendingEvents: () => Promise<void>;
      }
    ).dispatchPendingEvents();
  };

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should enqueue a refund and mark the event as processed', async () => {
    await dispatch();

    expect(refundQueueMock.scheduleRefund).toHaveBeenCalledWith('refund-123');

    expect(prismaMock.outboxEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox-123' },
        data: expect.objectContaining({
          status: 'PROCESSED',
          lockedAt: null,
          lastError: null,
        }),
      }),
    );
  });

  it('should return the event to pending when Redis enqueue fails', async () => {
    refundQueueMock.scheduleRefund.mockRejectedValue(
      new Error('Redis unavailable'),
    );

    await dispatch();

    expect(prismaMock.outboxEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'outbox-123' },
        data: expect.objectContaining({
          status: 'PENDING',
          lockedAt: null,
          lastError: 'Redis unavailable',
          nextAttemptAt: expect.any(Date),
        }),
      }),
    );
  });

  it('should not enqueue an unsupported event type', async () => {
    transactionMock.$queryRaw.mockResolvedValue([
      {
        ...pendingEvent,
        eventType: 'unknown.event',
      },
    ]);

    await dispatch();

    expect(refundQueueMock.scheduleRefund).not.toHaveBeenCalled();

    expect(prismaMock.outboxEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: pendingEvent.id },
        data: expect.objectContaining({
          status: 'FAILED',
          lockedAt: null,
          lastError: expect.stringContaining('Unsupported outbox event'),
        }),
      }),
    );
  });

  it('should prevent overlapping polling cycles', async () => {
    let resolveEnqueue!: () => void;

    refundQueueMock.scheduleRefund.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveEnqueue = resolve;
        }),
    );

    const firstDispatch = dispatch();

    // Allow the first polling cycle to claim its event.
    await Promise.resolve();
    await Promise.resolve();

    const secondDispatch = dispatch();

    await secondDispatch;

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);

    resolveEnqueue();
    await firstDispatch;
  });

  it('should permanently fail an event with an invalid payload', async () => {
    transactionMock.$queryRaw.mockResolvedValue([
      {
        ...pendingEvent,
        payload: {},
      },
    ]);

    await dispatch();

    expect(refundQueueMock.scheduleRefund).not.toHaveBeenCalled();

    expect(prismaMock.outboxEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: pendingEvent.id },
        data: expect.objectContaining({
          status: 'FAILED',
          lastError: expect.stringContaining('Invalid refund payload'),
        }),
      }),
    );
  });

  it('should permanently fail an event after maximum attempts', async () => {
    transactionMock.$queryRaw.mockResolvedValue([
      {
        ...pendingEvent,
        attempts: 10,
      },
    ]);

    refundQueueMock.scheduleRefund.mockRejectedValue(
      new Error('Redis unavailable'),
    );

    await dispatch();

    expect(prismaMock.outboxEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: pendingEvent.id },
        data: expect.objectContaining({
          status: 'FAILED',
          lastError: 'Redis unavailable',
        }),
      }),
    );
  });
});
