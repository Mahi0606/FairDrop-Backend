/*
  Warnings:

  - A unique constraint covering the columns `[eventId,cohortOrder]` on the table `QueueEntry` will be added. If there are existing duplicate values, this will fail.

*/
-- DropIndex
DROP INDEX "QueueEntry_eventId_status_isPreSale_sequence_idx";

-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "queueCohortFinalizedAt" TIMESTAMP(3),
ADD COLUMN     "queueSequenceCounter" BIGINT NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "QueueEntry" ADD COLUMN     "cohortOrder" BIGINT;

-- CreateIndex
CREATE INDEX "QueueEntry_eventId_status_isPreSale_cohortOrder_sequence_idx" ON "QueueEntry"("eventId", "status", "isPreSale", "cohortOrder", "sequence");

-- CreateIndex
CREATE UNIQUE INDEX "QueueEntry_eventId_cohortOrder_key" ON "QueueEntry"("eventId", "cohortOrder");
