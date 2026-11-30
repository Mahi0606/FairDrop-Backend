import { Module } from '@nestjs/common';

import { QueueModule } from '../queue/queue.module';
import { HoldsController } from './holds.controller';
import { HoldsService } from './holds.service';

@Module({
  imports: [QueueModule],
  controllers: [HoldsController],
  providers: [HoldsService],
})
export class HoldsModule {}