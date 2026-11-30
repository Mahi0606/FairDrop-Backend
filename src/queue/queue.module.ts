import { Module } from '@nestjs/common';
import { QueueController } from './queue.controller';
import { QueueService } from './queue.service';
import { QueueAdmissionGuard } from './guards/queue-admission.guard';

@Module({
  controllers: [QueueController],
  providers: [QueueService, QueueAdmissionGuard],
  exports: [QueueService, QueueAdmissionGuard],
})
export class QueueModule {}
