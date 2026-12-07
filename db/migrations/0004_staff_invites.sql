CREATE TABLE "staff_invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"token_hash" text NOT NULL,
	"invited_by" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"accepted_user_id" uuid,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "staff_invites_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "staff_invites_role_check" CHECK ("staff_invites"."role" in ('kitchen', 'counter', 'dispatcher')),
	CONSTRAINT "staff_invites_email_lower_check" CHECK ("staff_invites"."email" = lower("staff_invites"."email")),
	CONSTRAINT "staff_invites_expiry_check" CHECK ("staff_invites"."expires_at" > "staff_invites"."created_at"),
	CONSTRAINT "staff_invites_accepted_pair_check" CHECK (("staff_invites"."accepted_at" is null) = ("staff_invites"."accepted_user_id" is null)),
	CONSTRAINT "staff_invites_accept_or_revoke_check" CHECK ("staff_invites"."accepted_at" is null or "staff_invites"."revoked_at" is null)
);
--> statement-breakpoint
ALTER TABLE "staff_invites" ADD CONSTRAINT "staff_invites_invited_by_staff_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."staff_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_invites" ADD CONSTRAINT "staff_invites_accepted_user_id_staff_users_id_fk" FOREIGN KEY ("accepted_user_id") REFERENCES "public"."staff_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "staff_invites_open_email_key" ON "staff_invites" USING btree ("email") WHERE "staff_invites"."accepted_at" is null and "staff_invites"."revoked_at" is null;