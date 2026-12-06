/*
  Warnings:

  - A unique constraint covering the columns `[dedupeKey]` on the table `OutboxEvent` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `dedupeKey` to the `OutboxEvent` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "OutboxEvent" ADD COLUMN     "dedupeKey" TEXT NOT NULL,
ADD COLUMN     "lockedAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "OutboxEvent_dedupeKey_key" ON "OutboxEvent"("dedupeKey");
