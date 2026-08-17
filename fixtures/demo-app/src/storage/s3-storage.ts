import { randomUUID } from "node:crypto";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  extForContentType,
  mimeMatchesKind,
  type MediaKind,
  type Storage,
  type StoredFile,
  type UploadTarget,
} from "./storage";

export interface S3StorageConfig {
  // e.g. https://<account-id>.r2.cloudflarestorage.com for Cloudflare R2.
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  signedUrlTtlSeconds: number;
}

// Any S3-compatible object store — Cloudflare R2 today; B2 or AWS S3 are the
// same code with a different endpoint. The bucket stays fully private; reads
// and writes both go through presigned URLs (SigV4).
//
// Keys look like `photo/<uuid>.jpg`, matching the other backends.
export class S3Storage implements Storage {
  private readonly client: S3Client;

  constructor(private readonly cfg: S3StorageConfig) {
    this.client = new S3Client({
      region: "auto",
      endpoint: cfg.endpoint,
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      },
    });
  }

  // Presigned direct-to-bucket upload: the client PUTs raw bytes to `uploadUrl`
  // with exactly the Content-Type the URL was signed for.
  async createUploadUrl(kind: MediaKind, contentType: string): Promise<UploadTarget> {
    if (!mimeMatchesKind(kind, contentType)) {
      throw new Error(`Content type ${contentType} is not valid for ${kind}`);
    }

    const key = this.newKey(kind, contentType);
    const uploadUrl = await getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
        ContentType: contentType,
      }),
      { expiresIn: this.cfg.signedUrlTtlSeconds }
    );

    return {
      uploadUrl,
      method: "PUT",
      // Signed into the URL — the store rejects the PUT if the header differs.
      headers: { "Content-Type": contentType },
      key,
      expiresInSeconds: this.cfg.signedUrlTtlSeconds,
    };
  }

  async readUrl(key: string): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }),
      { expiresIn: this.cfg.signedUrlTtlSeconds }
    );
  }

  // Server-side save (unused by the catch flow, kept for interface parity).
  async save(file: StoredFile, kind: MediaKind): Promise<string> {
    const key = this.newKey(kind, file.mimetype);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
        Body: file.buffer,
        ContentType: file.mimetype,
      })
    );
    return key;
  }

  private newKey(kind: MediaKind, contentType: string): string {
    return `${kind}/${randomUUID()}.${extForContentType(contentType)}`;
  }
}
