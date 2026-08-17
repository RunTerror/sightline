import path from "node:path";
import { env } from "../config/env";
import { LocalStorage } from "./local-storage";
import { CloudinaryStorage } from "./cloudinary-storage";
import { GcsStorage } from "./gcs-storage";
import { S3Storage } from "./s3-storage";
import type { Storage } from "./storage";

// Absolute path on disk where local uploads live, also served statically.
export const UPLOADS_DIR = path.resolve(process.cwd(), "uploads");

function buildStorage(): Storage {
  if (env.storage.backend === "r2") {
    const r = env.storage.r2;
    if (!r.accountId || !r.bucket || !r.accessKeyId || !r.secretAccessKey) {
      throw new Error(
        "STORAGE_BACKEND=r2 requires R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY"
      );
    }
    return new S3Storage({
      endpoint: `https://${r.accountId}.r2.cloudflarestorage.com`,
      bucket: r.bucket,
      accessKeyId: r.accessKeyId,
      secretAccessKey: r.secretAccessKey,
      signedUrlTtlSeconds: env.storage.signedUrlTtlSeconds,
    });
  }

  if (env.storage.backend === "gcs") {
    const g = env.storage.gcs;
    if (!g.bucket) {
      throw new Error("STORAGE_BACKEND=gcs requires GCS_BUCKET");
    }
    return new GcsStorage({
      bucketName: g.bucket,
      keyFilename: g.keyFile ?? undefined,
      signedUrlTtlSeconds: env.storage.signedUrlTtlSeconds,
    });
  }

  if (env.storage.backend === "cloudinary") {
    const c = env.storage.cloudinary;
    if (!c.cloudName || !c.apiKey || !c.apiSecret) {
      throw new Error(
        "STORAGE_BACKEND=cloudinary requires CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET"
      );
    }
    return new CloudinaryStorage({
      cloudName: c.cloudName,
      apiKey: c.apiKey,
      apiSecret: c.apiSecret,
      folder: c.folder,
      deliveryType: c.deliveryType === "upload" ? "upload" : "authenticated",
      signedUrlTtlSeconds: env.storage.signedUrlTtlSeconds,
    });
  }
  return new LocalStorage(UPLOADS_DIR, env.publicUrl);
}

// The single configured storage backend.
export const storage: Storage = buildStorage();

// Exposed so the local upload endpoint can map a key to its disk path.
export const localStorage =
  storage instanceof LocalStorage ? storage : null;

export type { Storage, StoredFile, MediaKind, UploadTarget } from "./storage";
