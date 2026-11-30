import { Module } from '@nestjs/common';

import { QueueModule } from '../queue/queue.module';
import { HoldsController } from './holds.controller';
import { HoldsService } from './holds.service';
import { HoldExpiryQueue } from './hold-expiry.queue';
import { HoldExpiryProcessor } from './hold-expiry.processor';

@Module({
  imports: [QueueModule],
  controllers: [HoldsController],
  providers: [HoldsService, HoldExpiryQueue, HoldExpiryProcessor],
})
export class HoldsModule {}