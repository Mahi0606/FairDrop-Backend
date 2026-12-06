import { Module } from '@nestjs/common';

import { RefundQueue } from './refund.queue';
import { RefundProcessor } from './refund.processor';
import { OutboxDispatcherService } from '../outbox/outbox-dispatcher.service';

@Module({
  providers: [
    RefundQueue,
    RefundProcessor,
    OutboxDispatcherService,
  ],
  exports: [RefundQueue],
})
export class RefundsModule {}