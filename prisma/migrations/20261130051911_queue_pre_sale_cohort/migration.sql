-- DropIndex
DROP INDEX "QueueEntry_eventId_status_sequence_idx";

-- AlterTable
ALTER TABLE "QueueEntry" ADD COLUMN     "isPreSale" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "QueueEntry_eventId_status_isPreSale_sequence_idx" ON "QueueEntry"("eventId", "status", "isPreSale", "sequence");
