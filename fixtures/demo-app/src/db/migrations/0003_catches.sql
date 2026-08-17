CREATE TABLE "sighting" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"cat_id" text,
	"photo_key" text NOT NULL,
	"latitude" double precision NOT NULL,
	"longitude" double precision NOT NULL,
	"place_name" text,
	"note" text,
	"taken_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "spotted_cat" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"visibility" text DEFAULT 'public' NOT NULL,
	"about" text,
	"latitude" double precision NOT NULL,
	"longitude" double precision NOT NULL,
	"place_name" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sighting" ADD CONSTRAINT "sighting_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sighting" ADD CONSTRAINT "sighting_cat_id_spotted_cat_id_fk" FOREIGN KEY ("cat_id") REFERENCES "public"."spotted_cat"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spotted_cat" ADD CONSTRAINT "spotted_cat_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sighting_user_id_idx" ON "sighting" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sighting_cat_id_idx" ON "sighting" USING btree ("cat_id");--> statement-breakpoint
CREATE INDEX "spotted_cat_user_id_idx" ON "spotted_cat" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "spotted_cat_lat_idx" ON "spotted_cat" USING btree ("latitude");--> statement-breakpoint
CREATE INDEX "spotted_cat_lng_idx" ON "spotted_cat" USING btree ("longitude");