/*
  Warnings:

  - Added the required column `unitPrice` to the `TicketHold` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "TicketHold" ADD COLUMN     "unitPrice" INTEGER NOT NULL;
