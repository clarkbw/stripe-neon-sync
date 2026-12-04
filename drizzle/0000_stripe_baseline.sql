CREATE SCHEMA "stripe";
--> statement-breakpoint
CREATE TABLE "stripe"."customers" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text,
	"name" text,
	"metadata" jsonb NOT NULL,
	"created" timestamp with time zone NOT NULL,
	"raw" jsonb NOT NULL,
	"synced_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	"last_event_id" text
);
--> statement-breakpoint
CREATE TABLE "stripe"."prices" (
	"id" text PRIMARY KEY NOT NULL,
	"product" text NOT NULL,
	"active" boolean NOT NULL,
	"currency" text NOT NULL,
	"unit_amount" bigint,
	"type" text NOT NULL,
	"recurring_interval" text,
	"recurring_interval_count" integer,
	"lookup_key" text,
	"metadata" jsonb NOT NULL,
	"created" timestamp with time zone NOT NULL,
	"raw" jsonb NOT NULL,
	"synced_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	"last_event_id" text
);
--> statement-breakpoint
CREATE TABLE "stripe"."products" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"active" boolean NOT NULL,
	"metadata" jsonb NOT NULL,
	"created" timestamp with time zone NOT NULL,
	"raw" jsonb NOT NULL,
	"synced_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	"last_event_id" text
);
--> statement-breakpoint
CREATE TABLE "stripe"."subscription_items" (
	"id" text PRIMARY KEY NOT NULL,
	"subscription" text NOT NULL,
	"price" text NOT NULL,
	"quantity" integer,
	"current_period_start" timestamp with time zone NOT NULL,
	"current_period_end" timestamp with time zone NOT NULL,
	"raw" jsonb NOT NULL,
	"synced_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	"last_event_id" text
);
--> statement-breakpoint
CREATE TABLE "stripe"."subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"customer" text NOT NULL,
	"status" text NOT NULL,
	"cancel_at_period_end" boolean NOT NULL,
	"canceled_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"trial_end" timestamp with time zone,
	"metadata" jsonb NOT NULL,
	"created" timestamp with time zone NOT NULL,
	"raw" jsonb NOT NULL,
	"synced_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	"last_event_id" text
);
--> statement-breakpoint
CREATE TABLE "stripe"."sync_events" (
	"id" text PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"object_type" text NOT NULL,
	"object_id" text NOT NULL,
	"source" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"claimed_at" timestamp with time zone,
	"processed_at" timestamp with time zone,
	"last_error" text,
	"created" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stripe"."sync_state" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "customers_email_idx" ON "stripe"."customers" USING btree ("email");--> statement-breakpoint
CREATE INDEX "prices_product_idx" ON "stripe"."prices" USING btree ("product");--> statement-breakpoint
CREATE INDEX "prices_lookup_key_idx" ON "stripe"."prices" USING btree ("lookup_key");--> statement-breakpoint
CREATE INDEX "subscription_items_subscription_idx" ON "stripe"."subscription_items" USING btree ("subscription");--> statement-breakpoint
CREATE INDEX "subscription_items_price_idx" ON "stripe"."subscription_items" USING btree ("price");--> statement-breakpoint
CREATE INDEX "subscriptions_customer_idx" ON "stripe"."subscriptions" USING btree ("customer");--> statement-breakpoint
CREATE INDEX "subscriptions_status_idx" ON "stripe"."subscriptions" USING btree ("status");--> statement-breakpoint
CREATE INDEX "sync_events_due_idx" ON "stripe"."sync_events" USING btree ("status","next_attempt_at");