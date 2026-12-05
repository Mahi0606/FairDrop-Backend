import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { QueueService } from './queue.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

describe('QueueService', () => {
  let service: QueueService;

  const prismaMock = {
    $transaction: jest.fn(),
  };

  const configServiceMock = {
    get: jest.fn(),
  };

  const redisClientMock = {
    get: jest.fn(),
    set: jest.fn(),
  };

  const redisServiceMock = {
    getClient: jest.fn().mockReturnValue(redisClientMock),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        QueueService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: ConfigService, useValue: configServiceMock },
        { provide: RedisService, useValue: redisServiceMock },
      ],
    }).compile();

    service = module.get<QueueService>(QueueService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});