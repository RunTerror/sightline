import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  extForContentType,
  type MediaKind,
  type Storage,
  type StoredFile,
  type UploadTarget,
} from "./storage";

// Disk-backed storage for local dev. Object keys look like `photo/<uuid>.jpg`
// and are written under `dir`, served statically from `publicBaseUrl/uploads`.
// "Presigned" uploads point at a local PUT endpoint (see uploads.routes.ts) so
// the client uses the same direct-upload flow it will use against the cloud.
export class LocalStorage implements Storage {
  constructor(
    private readonly dir: string,
    private readonly publicBaseUrl: string
  ) {}

  private base(): string {
    return this.publicBaseUrl.replace(/\/+$/, "");
  }

  async save(file: StoredFile, kind: MediaKind): Promise<string> {
    const ext = extForContentType(file.mimetype, extOf(file.originalName));
    const key = `${kind}/${randomUUID()}.${ext}`;
    const dest = path.join(this.dir, key);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, file.buffer);
    return key;
  }

  // No real signing on local disk — the static path is the readable URL.
  async readUrl(key: string): Promise<string> {
    return `${this.base()}/uploads/${key}`;
  }

  // The "upload URL" is a local endpoint that accepts a raw PUT of the bytes.
  async createUploadUrl(kind: MediaKind, contentType: string): Promise<UploadTarget> {
    const key = `${kind}/${randomUUID()}.${extForContentType(contentType)}`;
    return {
      uploadUrl: `${this.base()}/api/uploads/local/${key}`,
      method: "PUT",
      headers: { "Content-Type": contentType },
      key,
      expiresInSeconds: 3600,
    };
  }

  // Absolute path a local key writes to (used by the local PUT endpoint).
  pathForKey(key: string): string {
    return path.join(this.dir, key);
  }
}

function extOf(name: string): string {
  const e = path.extname(name).replace(/^\./, "").toLowerCase();
  return e || "bin";
}
