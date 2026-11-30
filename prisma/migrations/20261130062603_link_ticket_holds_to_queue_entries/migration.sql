/*
  Warnings:

  - Added the required column `queueEntryId` to the `TicketHold` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "TicketHold" ADD COLUMN     "queueEntryId" UUID NOT NULL;

-- CreateIndex
CREATE INDEX "TicketHold_queueEntryId_idx" ON "TicketHold"("queueEntryId");

-- AddForeignKey
ALTER TABLE "TicketHold" ADD CONSTRAINT "TicketHold_queueEntryId_fkey" FOREIGN KEY ("queueEntryId") REFERENCES "QueueEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "TicketHold_one_active_per_queue_entry"
ON "TicketHold" ("queueEntryId")
WHERE "status" = 'ACTIVE';