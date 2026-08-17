import { randomUUID } from "node:crypto";
import { Storage as GoogleCloudStorage, type Bucket } from "@google-cloud/storage";
import {
  extForContentType,
  mimeMatchesKind,
  type MediaKind,
  type Storage,
  type StoredFile,
  type UploadTarget,
} from "./storage";

export interface GcsStorageConfig {
  bucketName: string;
  // Path to a service account JSON. Omit to use Application Default Credentials
  // (GOOGLE_APPLICATION_CREDENTIALS env, workload identity, etc.). V4 URL signing
  // needs a credential that carries a private key — plain user ADC won't sign.
  keyFilename?: string;
  signedUrlTtlSeconds: number;
}

// Google Cloud Storage backend. Objects are private; reads and writes both go
// through V4 signed URLs, so the bucket needs no public access at all.
//
// Keys look like `photo/<uuid>.jpg` — the kind prefix keeps media types apart
// without a folder config.
export class GcsStorage implements Storage {
  private readonly bucket: Bucket;

  constructor(private readonly cfg: GcsStorageConfig) {
    const client = new GoogleCloudStorage(
      cfg.keyFilename ? { keyFilename: cfg.keyFilename } : {}
    );
    this.bucket = client.bucket(cfg.bucketName);
  }

  // Presigned direct-to-bucket upload: the client PUTs raw bytes to `uploadUrl`
  // with exactly the Content-Type the URL was signed for, then persists `key`.
  async createUploadUrl(kind: MediaKind, contentType: string): Promise<UploadTarget> {
    if (!mimeMatchesKind(kind, contentType)) {
      throw new Error(`Content type ${contentType} is not valid for ${kind}`);
    }

    const key = this.newKey(kind, contentType);
    const [uploadUrl] = await this.bucket.file(key).getSignedUrl({
      version: "v4",
      action: "write",
      expires: Date.now() + this.cfg.signedUrlTtlSeconds * 1000,
      contentType,
    });

    return {
      uploadUrl,
      method: "PUT",
      // Signed into the URL — GCS rejects the PUT if the header doesn't match.
      headers: { "Content-Type": contentType },
      key,
      expiresInSeconds: this.cfg.signedUrlTtlSeconds,
    };
  }

  async readUrl(key: string): Promise<string> {
    const [url] = await this.bucket.file(key).getSignedUrl({
      version: "v4",
      action: "read",
      expires: Date.now() + this.cfg.signedUrlTtlSeconds * 1000,
    });
    return url;
  }

  // Server-side save (the multipart route). `resumable: false` uploads small
  // buffers in one request instead of opening a resumable session.
  async save(file: StoredFile, kind: MediaKind): Promise<string> {
    const key = this.newKey(kind, file.mimetype);
    await this.bucket.file(key).save(file.buffer, {
      contentType: file.mimetype,
      resumable: false,
    });
    return key;
  }

  private newKey(kind: MediaKind, contentType: string): string {
    return `${kind}/${randomUUID()}.${extForContentType(contentType)}`;
  }
}
