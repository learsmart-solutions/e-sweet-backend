CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"reference" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"amount_kobo" bigint NOT NULL,
	"currency" text DEFAULT 'NGN' NOT NULL,
	"channel" text,
	"fees_kobo" bigint,
	"checkout_url" text,
	"gateway_response" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_provider_reference_key" UNIQUE("provider","reference"),
	CONSTRAINT "payments_provider_chk" CHECK ("payments"."provider" in ('paystack','manual')),
	CONSTRAINT "payments_reference_chars_chk" CHECK ("payments"."provider" <> 'paystack' or "payments"."reference" ~ '^[A-Za-z0-9.=-]{1,100}$'),
	CONSTRAINT "payments_status_chk" CHECK ("payments"."status" in ('pending','succeeded','failed','abandoned')),
	CONSTRAINT "payments_amount_chk" CHECK ("payments"."amount_kobo" > 0 and ("payments"."fees_kobo" is null or "payments"."fees_kobo" >= 0)),
	CONSTRAINT "payments_currency_chk" CHECK ("payments"."currency" = 'NGN'),
	CONSTRAINT "payments_paid_at_chk" CHECK (("payments"."status" = 'succeeded') = ("payments"."paid_at" is not null)),
	CONSTRAINT "payments_succeeded_channel_chk" CHECK ("payments"."status" <> 'succeeded' or "payments"."channel" is not null)
);
--> statement-breakpoint
CREATE TABLE "webhook_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "webhook_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"provider" text NOT NULL,
	"event_type" text NOT NULL,
	"resource_ref" text NOT NULL,
	"amount_kobo" bigint,
	"currency" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error_code" text,
	CONSTRAINT "webhook_events_key" UNIQUE("provider","event_type","resource_ref"),
	CONSTRAINT "webhook_events_provider_chk" CHECK ("webhook_events"."provider" = 'paystack'),
	CONSTRAINT "webhook_events_attempts_chk" CHECK ("webhook_events"."attempts" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "payments_one_pending_per_order_key" ON "payments" USING btree ("order_id") WHERE "payments"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "payments_order_idx" ON "payments" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "payments_pending_idx" ON "payments" USING btree ("created_at") WHERE "payments"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "webhook_events_unprocessed_idx" ON "webhook_events" USING btree ("received_at") WHERE "webhook_events"."processed_at" is null;