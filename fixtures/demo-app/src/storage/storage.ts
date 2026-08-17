// Backend-agnostic file storage. Local disk today; Firebase/GCS or S3/R2 is a
// drop-in by implementing this interface and swapping the export in index.ts.
//
// Model: the DB stores stable object *keys*, never URLs. Reads are resolved to
// short-lived *signed* URLs on demand (`readUrl`). A local-first client caches
// the downloaded bytes by the URL's path (the key); because every upload mints
// a fresh UUID key, the path only changes when the bytes change — so a changed
// path is the client's signal to invalidate its cache and refetch.

export type MediaKind = "photo" | "video" | "audio";

export interface StoredFile {
  buffer: Buffer;
  mimetype: string;
  // Original client filename, used only to derive a sensible extension.
  originalName: string;
}

// A signed, direct-to-storage upload target handed to the client.
// - PUT backends (local disk, S3/GCS): client PUTs raw bytes to `uploadUrl`.
// - POST backends (Cloudinary): client POSTs multipart/form-data to `uploadUrl`
//   with `fields` (signed params) plus the file part.
export interface UploadTarget {
  uploadUrl: string;
  method: "PUT" | "POST";
  // Headers the client must send (e.g. Content-Type for a PUT).
  headers: Record<string, string>;
  // Extra multipart form fields to send alongside the file (POST backends).
  fields?: Record<string, string>;
  // Stable object key to persist on the encounter and later resolve via readUrl.
  key: string;
  expiresInSeconds: number;
}

export interface Storage {
  // Mint a presigned upload target so the client uploads straight to the bucket.
  createUploadUrl(kind: MediaKind, contentType: string): Promise<UploadTarget>;
  // Resolve a stored key to a readable URL (signed + short-lived for cloud,
  // a static served path for local disk).
  readUrl(key: string): Promise<string>;
  // Server-side save (multipart fallback / local convenience). Returns the key.
  save(file: StoredFile, kind: MediaKind): Promise<string>;
}

// Maps a content type to a file extension for object keys.
const MIME_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/mpeg": "mp3",
  "audio/aac": "aac",
  "audio/wav": "wav",
};

const KIND_PREFIX: Record<MediaKind, string> = {
  photo: "image/",
  video: "video/",
  audio: "audio/",
};

// True when a content type is valid for the given media kind.
export function mimeMatchesKind(kind: MediaKind, contentType: string): boolean {
  return contentType.startsWith(KIND_PREFIX[kind]);
}

export function extForContentType(contentType: string, fallback = "bin"): string {
  return MIME_EXT[contentType.toLowerCase()] ?? fallback;
}
