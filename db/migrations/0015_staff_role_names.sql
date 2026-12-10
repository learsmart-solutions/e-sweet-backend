ALTER TABLE "staff_invites" DROP CONSTRAINT "staff_invites_role_check";--> statement-breakpoint
ALTER TABLE "staff_users" DROP CONSTRAINT "staff_users_role_check";--> statement-breakpoint
-- Added by hand: rename roles already stored (staging) before the new checks are added.
UPDATE "staff_users" SET "role" = CASE "role" WHEN 'kitchen' THEN 'chef' WHEN 'counter' THEN 'attendant' WHEN 'dispatcher' THEN 'driver' ELSE "role" END WHERE "role" IN ('kitchen', 'counter', 'dispatcher');--> statement-breakpoint
UPDATE "staff_invites" SET "role" = CASE "role" WHEN 'kitchen' THEN 'chef' WHEN 'counter' THEN 'attendant' WHEN 'dispatcher' THEN 'driver' ELSE "role" END WHERE "role" IN ('kitchen', 'counter', 'dispatcher');--> statement-breakpoint
ALTER TABLE "staff_invites" ADD CONSTRAINT "staff_invites_role_check" CHECK ("staff_invites"."role" in ('chef', 'attendant', 'driver'));--> statement-breakpoint
ALTER TABLE "staff_users" ADD CONSTRAINT "staff_users_role_check" CHECK ("staff_users"."role" in ('admin', 'chef', 'attendant', 'driver'));