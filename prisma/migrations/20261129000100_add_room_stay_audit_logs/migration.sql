CREATE TABLE "room_stay_audit_logs" (
    "id" TEXT NOT NULL,
    "hotel_id" TEXT NOT NULL,
    "stay_id" TEXT,
    "actor_user_id" TEXT,
    "actor_name" TEXT NOT NULL,
    "actor_role" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "details" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "room_stay_audit_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "room_stay_audit_logs_hotel_id_created_at_idx" ON "room_stay_audit_logs"("hotel_id", "created_at");
CREATE INDEX "room_stay_audit_logs_actor_user_id_created_at_idx" ON "room_stay_audit_logs"("actor_user_id", "created_at");
CREATE INDEX "room_stay_audit_logs_stay_id_created_at_idx" ON "room_stay_audit_logs"("stay_id", "created_at");

ALTER TABLE "room_stay_audit_logs" ADD CONSTRAINT "room_stay_audit_logs_hotel_id_fkey" FOREIGN KEY ("hotel_id") REFERENCES "Hotel"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "room_stay_audit_logs" ADD CONSTRAINT "room_stay_audit_logs_stay_id_fkey" FOREIGN KEY ("stay_id") REFERENCES "RoomStay"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "room_stay_audit_logs" ADD CONSTRAINT "room_stay_audit_logs_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
