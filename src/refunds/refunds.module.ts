import { Module } from '@nestjs/common';

import { RefundQueue } from './refund.queue';
import { RefundProcessor } from './refund.processor';

@Module({
  providers: [RefundQueue, RefundProcessor],
  exports: [RefundQueue],
})
export class RefundsModule {}