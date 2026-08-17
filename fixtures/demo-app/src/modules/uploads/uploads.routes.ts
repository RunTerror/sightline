import express, { Router, type Request, type Response } from "express";
import { HttpError } from "../../middleware/error-handler";
import { env } from "../../config/env";
import { storage, localStorage } from "../../storage";
import { mimeMatchesKind } from "../../storage/storage";
import { requireAuth, type AuthedRequest } from "../auth/auth.middleware";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

// Keys are always `<kind>/<uuid>.<ext>` — anything else (especially anything
// with a dot-dot) is rejected before it can touch a filesystem path.
const KEY_RE = /^photo\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{2,5}$/i;

export const uploadsRouter = Router();

// Mint a presigned upload target. The client PUTs the raw photo bytes to
// `uploadUrl` with the returned headers, then references `key` when creating
// a catch or sighting. Photo-only for now, per the media policy.
uploadsRouter.post(
  "/url",
  requireAuth,
  async (req: AuthedRequest, res: Response) => {
    const contentType = req.body?.contentType;
    if (typeof contentType !== "string" || !mimeMatchesKind("photo", contentType)) {
      throw new HttpError(400, "contentType must be an image/* mime type");
    }

    const target = await storage.createUploadUrl("photo", contentType);
    res.json({ upload: target });
  }
);

// Local-disk PUT sink — the dev stand-in for a cloud bucket's signed PUT URL.
// Cloud backends (GCS) never hit this: their uploadUrl points at the bucket.
// No bearer here for parity with signed URLs; the unguessable UUID key is the
// credential, exactly like a signature would be.
uploadsRouter.put(
  "/local/*key",
  express.raw({ type: "image/*", limit: env.maxPhotoBytes }),
  async (req: Request, res: Response) => {
    if (!localStorage) {
      throw new HttpError(404, "Local uploads are disabled on this backend");
    }

    // Express 5 splits wildcard params into segments.
    const segments = req.params.key as unknown as string[];
    const key = Array.isArray(segments) ? segments.join("/") : String(segments);
    if (!KEY_RE.test(key)) {
      throw new HttpError(400, "invalid key");
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      throw new HttpError(400, "request body must be the raw photo bytes");
    }

    const dest = localStorage.pathForKey(key);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, req.body);
    res.status(201).json({ key });
  }
);
