CREATE TABLE "cat" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"breed" text DEFAULT '' NOT NULL,
	"age" integer DEFAULT 0 NOT NULL,
	"location" text DEFAULT '' NOT NULL,
	"avatar" text,
	"signature" text,
	"date_added" timestamp DEFAULT now() NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cat" ADD CONSTRAINT "cat_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cat_user_id_idx" ON "cat" USING btree ("user_id");