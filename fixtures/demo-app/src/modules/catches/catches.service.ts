import { and, desc, eq, exists, inArray, lt, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { HttpError } from "../../middleware/error-handler";
import { storage } from "../../storage";
import { user } from "../auth/auth.schema";
import { spottedCat, sighting } from "./catches.schema";

export type Visibility = "public" | "private";

export interface CatDTO {
  id: string;
  name: string;
  visibility: Visibility;
  foundByUserId: string;
  foundByName: string;
  latitude: number;
  longitude: number;
  placeName: string | null;
  about: string | null;
  photoUrl: string | null;
  sightingCount: number;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  createdAt: string;
}

export interface SightingDTO {
  id: string;
  catId: string | null;
  userId: string;
  userName: string;
  photoUrl: string;
  latitude: number;
  longitude: number;
  placeName: string | null;
  note: string | null;
  takenAt: string;
  createdAt: string;
}

export interface Candidate {
  cat: CatDTO;
  distanceMeters: number;
}

type CatRow = typeof spottedCat.$inferSelect;
type SightingRow = typeof sighting.$inferSelect;

// Per-cat aggregates over its sightings, computed in one grouped query.
// Timestamps come back pre-formatted as fractional-seconds ISO8601 strings:
// raw SQL aggregates bypass drizzle's column mapping (the driver would hand
// us naive strings), so we format in Postgres instead.
interface CatStats {
  sightingCount: number;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  coverPhotoKey: string | null;
}

const ISO_FMT = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

async function statsForCats(catIds: string[]): Promise<Map<string, CatStats>> {
  if (catIds.length === 0) return new Map();
  const rows = await db
    .select({
      catId: sighting.catId,
      sightingCount: sql<number>`count(*)::int`,
      firstSeenAt: sql<string>`to_char(min(${sighting.takenAt}), ${sql.raw(ISO_FMT)})`,
      lastSeenAt: sql<string>`to_char(max(${sighting.takenAt}), ${sql.raw(ISO_FMT)})`,
      // Cover photo = earliest sighting's photo.
      coverPhotoKey: sql<string>`(array_agg(${sighting.photoKey} ORDER BY ${sighting.takenAt} ASC, ${sighting.createdAt} ASC))[1]`,
    })
    .from(sighting)
    .where(inArray(sighting.catId, catIds))
    .groupBy(sighting.catId);
  return new Map(rows.map((r) => [r.catId!, r]));
}

async function toCatDTO(
  row: CatRow,
  foundByName: string,
  stats: CatStats | undefined
): Promise<CatDTO> {
  return {
    id: row.id,
    name: row.name,
    visibility: row.visibility as Visibility,
    foundByUserId: row.userId,
    foundByName,
    latitude: row.latitude,
    longitude: row.longitude,
    placeName: row.placeName,
    about: row.about,
    photoUrl: stats?.coverPhotoKey
      ? await storage.readUrl(stats.coverPhotoKey)
      : null,
    sightingCount: stats?.sightingCount ?? 0,
    firstSeenAt: stats?.firstSeenAt ?? null,
    lastSeenAt: stats?.lastSeenAt ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

async function toSightingDTO(
  row: SightingRow,
  userName: string
): Promise<SightingDTO> {
  return {
    id: row.id,
    catId: row.catId,
    userId: row.userId,
    userName,
    photoUrl: await storage.readUrl(row.photoKey),
    latitude: row.latitude,
    longitude: row.longitude,
    placeName: row.placeName,
    note: row.note,
    takenAt: row.takenAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

// Cat row joined with the finder's display name.
async function fetchCat(
  catId: string
): Promise<{ cat: CatRow; foundByName: string } | undefined> {
  const [row] = await db
    .select({ cat: spottedCat, foundByName: user.name })
    .from(spottedCat)
    .innerJoin(user, eq(user.id, spottedCat.userId))
    .where(eq(spottedCat.id, catId));
  return row;
}

async function fetchSighting(
  sightingId: string
): Promise<{ sighting: SightingRow; userName: string } | undefined> {
  const [row] = await db
    .select({ sighting: sighting, userName: user.name })
    .from(sighting)
    .innerJoin(user, eq(user.id, sighting.userId))
    .where(eq(sighting.id, sightingId));
  return row;
}

async function catDTOById(catId: string): Promise<CatDTO> {
  const found = await fetchCat(catId);
  if (!found) throw new HttpError(404, "Cat not found");
  const stats = await statsForCats([catId]);
  return toCatDTO(found.cat, found.foundByName, stats.get(catId));
}

// A cat is visible to a caller when it is public, they found it, or they have
// sighted it (a public cat later made private stays visible to past sighters).
function visibleTo(userId: string) {
  return or(
    eq(spottedCat.visibility, "public"),
    eq(spottedCat.userId, userId),
    exists(
      db
        .select({ one: sql`1` })
        .from(sighting)
        .where(and(eq(sighting.catId, spottedCat.id), eq(sighting.userId, userId)))
    )
  );
}

export interface CreateCatInput {
  id: string;
  sightingId: string;
  name: string;
  visibility: Visibility;
  latitude: number;
  longitude: number;
  placeName: string | null;
  about: string | null;
  takenAt: Date;
  photoKey: string;
}

// Registers a cat together with its first sighting, atomically. Idempotent:
// a client retry with the same ids re-reads and returns the existing rows.
export async function createCatWithFirstSighting(
  userId: string,
  input: CreateCatInput
): Promise<{ cat: CatDTO; sighting: SightingDTO }> {
  // The photo was already PUT to storage by the client; we only store its key.
  const photoKey = input.photoKey;

  await db.transaction(async (tx) => {
    await tx
      .insert(spottedCat)
      .values({
        id: input.id,
        userId,
        name: input.name,
        visibility: input.visibility,
        about: input.about,
        latitude: input.latitude,
        longitude: input.longitude,
        placeName: input.placeName,
      })
      .onConflictDoNothing();
    await tx
      .insert(sighting)
      .values({
        id: input.sightingId,
        userId,
        catId: input.id,
        photoKey,
        latitude: input.latitude,
        longitude: input.longitude,
        placeName: input.placeName,
        note: null,
        takenAt: input.takenAt,
      })
      .onConflictDoNothing();
  });

  const cat = await fetchCat(input.id);
  if (!cat) throw new HttpError(404, "Cat not found");
  if (cat.cat.userId !== userId) {
    throw new HttpError(403, "id is already used by another user's cat");
  }
  const s = await fetchSighting(input.sightingId);
  if (!s || s.sighting.userId !== userId || s.sighting.catId !== input.id) {
    throw new HttpError(400, "sightingId is already in use");
  }
  const stats = await statsForCats([input.id]);
  return {
    cat: await toCatDTO(cat.cat, cat.foundByName, stats.get(input.id)),
    sighting: await toSightingDTO(s.sighting, s.userName),
  };
}

export interface AddSightingInput {
  id: string;
  latitude: number;
  longitude: number;
  placeName: string | null;
  note: string | null;
  takenAt: Date;
  photoKey: string;
}

// Adds a sighting to an existing cat. 404 when the cat is invisible to the
// caller (private + not finder). Idempotent upsert keyed by the sighting id.
export async function addSighting(
  userId: string,
  catId: string,
  input: AddSightingInput
): Promise<{ cat: CatDTO; sighting: SightingDTO }> {
  const found = await fetchCat(catId);
  if (
    !found ||
    (found.cat.visibility !== "public" && found.cat.userId !== userId)
  ) {
    throw new HttpError(404, "Cat not found");
  }

  const photoKey = input.photoKey;
  await db
    .insert(sighting)
    .values({
      id: input.id,
      userId,
      catId,
      photoKey,
      latitude: input.latitude,
      longitude: input.longitude,
      placeName: input.placeName,
      note: input.note,
      takenAt: input.takenAt,
    })
    .onConflictDoNothing();

  const s = await fetchSighting(input.id);
  if (!s || s.sighting.userId !== userId || s.sighting.catId !== catId) {
    throw new HttpError(400, "sighting id is already in use");
  }

  // Re-read the cat so the response carries updated sightingCount/lastSeenAt.
  const stats = await statsForCats([catId]);
  return {
    cat: await toCatDTO(found.cat, found.foundByName, stats.get(catId)),
    sighting: await toSightingDTO(s.sighting, s.userName),
  };
}

// Geographic matching: bounding-box prefilter on the indexed lat/lng columns,
// then exact haversine distance in SQL — nearest first, capped at 5.
export async function findNearby(
  userId: string,
  lat: number,
  lng: number,
  radiusM: number,
  scope: "all" | "mine"
): Promise<Candidate[]> {
  const METERS_PER_DEGREE = 111_320;
  const latDelta = radiusM / METERS_PER_DEGREE;
  // Guard cos() near the poles so the box never collapses or flips.
  const cosLat = Math.max(Math.cos((lat * Math.PI) / 180), 0.01);
  const lngDelta = radiusM / (METERS_PER_DEGREE * cosLat);

  const distance = sql<number>`(
    2 * 6371000 * asin(sqrt(
      pow(sin(radians(${spottedCat.latitude} - ${lat}) / 2), 2) +
      cos(radians(${lat})) * cos(radians(${spottedCat.latitude})) *
      pow(sin(radians(${spottedCat.longitude} - ${lng}) / 2), 2)
    ))
  )`;

  const scopeFilter =
    scope === "mine"
      ? eq(spottedCat.userId, userId)
      : or(eq(spottedCat.visibility, "public"), eq(spottedCat.userId, userId));

  const rows = await db
    .select({ cat: spottedCat, foundByName: user.name, distance })
    .from(spottedCat)
    .innerJoin(user, eq(user.id, spottedCat.userId))
    .where(
      and(
        sql`${spottedCat.latitude} BETWEEN ${lat - latDelta} AND ${lat + latDelta}`,
        sql`${spottedCat.longitude} BETWEEN ${lng - lngDelta} AND ${lng + lngDelta}`,
        scopeFilter,
        sql`${distance} <= ${radiusM}`
      )
    )
    .orderBy(distance)
    .limit(5);

  const stats = await statsForCats(rows.map((r) => r.cat.id));
  return Promise.all(
    rows.map(async (r) => ({
      cat: await toCatDTO(r.cat, r.foundByName, stats.get(r.cat.id)),
      distanceMeters: Math.round(r.distance),
    }))
  );
}

// Cats the user found OR has sighted, most recently registered first.
export async function listMyCats(userId: string): Promise<CatDTO[]> {
  const rows = await db
    .select({ cat: spottedCat, foundByName: user.name })
    .from(spottedCat)
    .innerJoin(user, eq(user.id, spottedCat.userId))
    .where(
      or(
        eq(spottedCat.userId, userId),
        exists(
          db
            .select({ one: sql`1` })
            .from(sighting)
            .where(
              and(eq(sighting.catId, spottedCat.id), eq(sighting.userId, userId))
            )
        )
      )
    )
    .orderBy(desc(spottedCat.createdAt));

  const stats = await statsForCats(rows.map((r) => r.cat.id));
  return Promise.all(
    rows.map((r) => toCatDTO(r.cat, r.foundByName, stats.get(r.cat.id)))
  );
}

export interface SightingsPage {
  // Clamped to [1, 100] by the route.
  limit: number;
  // Return sightings strictly older than this takenAt cursor.
  before: Date | null;
}

// One cat with its sightings (newest first, cursor-paginated on takenAt).
// 404 when invisible to the caller.
export async function getCat(
  userId: string,
  catId: string,
  page: SightingsPage
): Promise<{ cat: CatDTO; sightings: SightingDTO[] }> {
  const [found] = await db
    .select({ cat: spottedCat, foundByName: user.name })
    .from(spottedCat)
    .innerJoin(user, eq(user.id, spottedCat.userId))
    .where(and(eq(spottedCat.id, catId), visibleTo(userId)));
  if (!found) throw new HttpError(404, "Cat not found");

  const sightingRows = await db
    .select({ sighting: sighting, userName: user.name })
    .from(sighting)
    .innerJoin(user, eq(user.id, sighting.userId))
    .where(
      and(
        eq(sighting.catId, catId),
        page.before ? lt(sighting.takenAt, page.before) : undefined
      )
    )
    .orderBy(desc(sighting.takenAt), desc(sighting.id))
    .limit(page.limit);

  const stats = await statsForCats([catId]);
  return {
    cat: await toCatDTO(found.cat, found.foundByName, stats.get(catId)),
    sightings: await Promise.all(
      sightingRows.map((r) => toSightingDTO(r.sighting, r.userName))
    ),
  };
}

export interface UpdateCatInput {
  name?: string;
  about?: string | null;
  visibility?: Visibility;
}

// Finder-only edit of name/about/visibility. 404 unknown, 403 not the finder.
export async function updateCat(
  userId: string,
  catId: string,
  patch: UpdateCatInput
): Promise<CatDTO> {
  const found = await fetchCat(catId);
  if (!found) throw new HttpError(404, "Cat not found");
  if (found.cat.userId !== userId) {
    throw new HttpError(403, "Only the finder can edit this cat");
  }

  const set: Partial<typeof spottedCat.$inferInsert> = { updatedAt: new Date() };
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.about !== undefined) set.about = patch.about;
  if (patch.visibility !== undefined) set.visibility = patch.visibility;
  await db.update(spottedCat).set(set).where(eq(spottedCat.id, catId));

  return catDTOById(catId);
}

// Finder-only delete. Sightings (the finder's and everyone else's) survive
// with cat_id nulled by the FK — sightings are immutable history.
export async function deleteCat(userId: string, catId: string): Promise<void> {
  const found = await fetchCat(catId);
  if (!found) throw new HttpError(404, "Cat not found");
  if (found.cat.userId !== userId) {
    throw new HttpError(403, "Only the finder can delete this cat");
  }
  await db.delete(spottedCat).where(eq(spottedCat.id, catId));
}
