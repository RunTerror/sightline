import { Router, type Response } from "express";
import { HttpError } from "../../middleware/error-handler";
import { requireAuth, type AuthedRequest } from "../auth/auth.middleware";
import {
  addSighting,
  createCatWithFirstSighting,
  deleteCat,
  findNearby,
  getCat,
  listMyCats,
  updateCat,
  type Visibility,
} from "./catches.service";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const catchesRouter = Router();

catchesRouter.use(requireAuth);

// ---- validation helpers (multipart fields arrive as strings) ----

function requireUuid(value: unknown, name: string): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new HttpError(400, `${name} must be a UUID`);
  }
  return value;
}

function requireText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HttpError(400, `${name} is required`);
  }
  return value.trim();
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function requireNumber(
  value: unknown,
  name: string,
  min: number,
  max: number
): number {
  const n =
    typeof value === "number" ? value : Number(String(value ?? "").trim());
  if (typeof value !== "string" && typeof value !== "number") {
    throw new HttpError(400, `${name} is required`);
  }
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new HttpError(400, `${name} must be a number between ${min} and ${max}`);
  }
  return n;
}

function requireVisibility(value: unknown): Visibility {
  if (value !== "public" && value !== "private") {
    throw new HttpError(400, "visibility must be public or private");
  }
  return value;
}

function requireTakenAt(value: unknown): Date {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new HttpError(400, "takenAt must be an ISO8601 date");
  }
  return new Date(value);
}

// Storage key minted by POST /api/uploads/url and PUT by the client. Shape is
// enforced so an arbitrary string can never reach the storage layer.
const PHOTO_KEY_RE =
  /^photo\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{2,5}$/i;

function requirePhotoKey(value: unknown): string {
  if (typeof value !== "string" || !PHOTO_KEY_RE.test(value)) {
    throw new HttpError(400, "photoKey must be a key from /api/uploads/url");
  }
  return value;
}

// ---- routes ----

// Nearby candidates for match-before-naming. Radius clamps to [10, 1000] m,
// nearest first, max 5. scope=mine restricts to the caller's own cats.
catchesRouter.get("/nearby", async (req: AuthedRequest, res: Response) => {
  const lat = requireNumber(req.query.lat, "lat", -90, 90);
  const lng = requireNumber(req.query.lng, "lng", -180, 180);
  const radiusRaw =
    req.query.radius === undefined
      ? 150
      : Number(String(req.query.radius));
  if (!Number.isFinite(radiusRaw)) {
    throw new HttpError(400, "radius must be a number");
  }
  const radius = Math.min(Math.max(radiusRaw, 10), 1000);
  const scope = req.query.scope === undefined ? "all" : req.query.scope;
  if (scope !== "all" && scope !== "mine") {
    throw new HttpError(400, "scope must be all or mine");
  }

  const candidates = await findNearby(req.user!.id, lat, lng, radius, scope);
  res.json({ candidates });
});

// Register a new cat with its first sighting (atomic, idempotent by ids).
catchesRouter.post(
  "/",
  async (req: AuthedRequest, res: Response) => {
    const body = req.body ?? {};
    const result = await createCatWithFirstSighting(req.user!.id, {
      id: requireUuid(body.id, "id"),
      sightingId: requireUuid(body.sightingId, "sightingId"),
      name: requireText(body.name, "name"),
      visibility: requireVisibility(body.visibility),
      latitude: requireNumber(body.latitude, "latitude", -90, 90),
      longitude: requireNumber(body.longitude, "longitude", -180, 180),
      placeName: optionalText(body.placeName),
      about: optionalText(body.about),
      takenAt: requireTakenAt(body.takenAt),
      photoKey: requirePhotoKey(body.photoKey),
    });
    res.status(201).json(result);
  }
);

// Add a sighting to an existing cat (idempotent by sighting id).
catchesRouter.post(
  "/:catId/sightings",
  async (req: AuthedRequest, res: Response) => {
    const body = req.body ?? {};
    const result = await addSighting(req.user!.id, String(req.params.catId), {
      id: requireUuid(body.id, "id"),
      latitude: requireNumber(body.latitude, "latitude", -90, 90),
      longitude: requireNumber(body.longitude, "longitude", -180, 180),
      placeName: optionalText(body.placeName),
      note: optionalText(body.note),
      takenAt: requireTakenAt(body.takenAt),
      photoKey: requirePhotoKey(body.photoKey),
    });
    res.status(201).json(result);
  }
);

// Cats the signed-in user found or has sighted.
catchesRouter.get("/", async (req: AuthedRequest, res: Response) => {
  const cats = await listMyCats(req.user!.id);
  res.json({ cats });
});

// One cat with its sightings, newest first. ?limit=&before= paginates.
catchesRouter.get("/:id", async (req: AuthedRequest, res: Response) => {
  const limitRaw =
    req.query.limit === undefined ? 100 : Number(String(req.query.limit));
  if (!Number.isInteger(limitRaw)) {
    throw new HttpError(400, "limit must be an integer");
  }
  const limit = Math.min(Math.max(limitRaw, 1), 100);

  let before: Date | null = null;
  if (req.query.before !== undefined) {
    const parsed = Date.parse(String(req.query.before));
    if (Number.isNaN(parsed)) {
      throw new HttpError(400, "before must be an ISO8601 date");
    }
    before = new Date(parsed);
  }

  const result = await getCat(req.user!.id, String(req.params.id), {
    limit,
    before,
  });
  res.json(result);
});

// Finder-only edit of name/about/visibility.
catchesRouter.patch("/:id", async (req: AuthedRequest, res: Response) => {
  const body = req.body ?? {};
  const patch: Parameters<typeof updateCat>[2] = {};
  if ("name" in body) patch.name = requireText(body.name, "name");
  if ("about" in body) patch.about = optionalText(body.about);
  if ("visibility" in body) patch.visibility = requireVisibility(body.visibility);

  const cat = await updateCat(req.user!.id, String(req.params.id), patch);
  res.json({ cat });
});

// Finder-only delete. Sightings survive detached (cat_id set null).
catchesRouter.delete("/:id", async (req: AuthedRequest, res: Response) => {
  await deleteCat(req.user!.id, String(req.params.id));
  res.status(204).end();
});
