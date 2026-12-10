CREATE TABLE "notification_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"user_id" uuid,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_until" timestamp with time zone,
	"last_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	CONSTRAINT "notification_outbox_dedupe_key" UNIQUE("dedupe_key"),
	CONSTRAINT "notification_outbox_kind_chk" CHECK ("notification_outbox"."kind" in ('order_confirmed','order_ready_for_pickup','order_out_for_delivery','payment_needs_attention')),
	CONSTRAINT "notification_outbox_status_chk" CHECK ("notification_outbox"."status" in ('pending','sending','sent','skipped','failed')),
	CONSTRAINT "notification_outbox_attempts_chk" CHECK ("notification_outbox"."attempts" >= 0),
	CONSTRAINT "notification_outbox_recipient_chk" CHECK (("notification_outbox"."kind" = 'payment_needs_attention') = ("notification_outbox"."user_id" is null))
);
--> statement-breakpoint
CREATE INDEX "notification_outbox_due_idx" ON "notification_outbox" USING btree ("next_attempt_at") WHERE "notification_outbox"."status" in ('pending','sending');