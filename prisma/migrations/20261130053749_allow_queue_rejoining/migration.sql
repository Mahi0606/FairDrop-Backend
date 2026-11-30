-- DropIndex
DROP INDEX "QueueEntry_eventId_userId_key";

CREATE UNIQUE INDEX "QueueEntry_one_active_per_user_event"
ON "QueueEntry" ("eventId", "userId")
WHERE "status" IN ('WAITING', 'ADMITTED');