import {
  pgTable,
  text,
  doublePrecision,
  timestamp,
  index,
} from "drizzle-orm/pg-core";
import { user } from "../auth/auth.schema";

export const spottedCat = pgTable(
  "spotted_cat",
  {
    // Client-generated UUID. Creates are idempotent upserts keyed by this id.
    id: text("id").primaryKey(),
    // The original finder — the only user allowed to rename/edit/delete.
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // 'public': anyone's nearby capture can match it. 'private': only the
    // finder's own captures match it.
    visibility: text("visibility").notNull().default("public"),
    about: text("about"),
    // Anchor = the first sighting's location.
    latitude: doublePrecision("latitude").notNull(),
    longitude: doublePrecision("longitude").notNull(),
    placeName: text("place_name"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("spotted_cat_user_id_idx").on(table.userId),
    // Bounding-box prefilter for /nearby.
    index("spotted_cat_lat_idx").on(table.latitude),
    index("spotted_cat_lng_idx").on(table.longitude),
  ]
);

export const sighting = pgTable(
  "sighting",
  {
    // Client-generated UUID. Creates are idempotent upserts keyed by this id.
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Nullable so sightings survive their cat being deleted (detached, not lost).
    catId: text("cat_id").references(() => spottedCat.id, {
      onDelete: "set null",
    }),
    // Storage object key, never a URL. Resolved via storage.readUrl on read.
    photoKey: text("photo_key").notNull(),
    latitude: doublePrecision("latitude").notNull(),
    longitude: doublePrecision("longitude").notNull(),
    placeName: text("place_name"),
    note: text("note"),
    takenAt: timestamp("taken_at").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("sighting_user_id_idx").on(table.userId),
    index("sighting_cat_id_idx").on(table.catId),
  ]
);
