import { randomUUID } from "node:crypto";
import { v2 as cloudinary } from "cloudinary";
import type { MediaKind, Storage, StoredFile, UploadTarget } from "./storage";

// Cloudinary delivery type: "authenticated" (private, signed URLs) or
// "upload" (public CDN URLs). We default to authenticated so assets aren't
// world-readable; the signed delivery URL is stable, so a client that caches
// by URL path still gets cache hits.
type DeliveryType = "authenticated" | "upload";

export interface CloudinaryConfig {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  folder: string;
  deliveryType: DeliveryType;
  signedUrlTtlSeconds: number;
}

// Cloudinary handles audio under the "video" resource type.
const RESOURCE_TYPE: Record<MediaKind, "image" | "video"> = {
  photo: "image",
  video: "video",
  audio: "video",
};

export class CloudinaryStorage implements Storage {
  constructor(private readonly cfg: CloudinaryConfig) {
    cloudinary.config({
      cloud_name: cfg.cloudName,
      api_key: cfg.apiKey,
      api_secret: cfg.apiSecret,
      secure: true,
    });
  }

  private newPublicId(kind: MediaKind): string {
    return `${this.cfg.folder}/${kind}/${randomUUID()}`;
  }

  // key encodes resource_type + public_id so readUrl can resolve it later.
  private toKey(resourceType: string, publicId: string): string {
    return `${resourceType}/${publicId}`;
  }

  private fromKey(key: string): { resourceType: string; publicId: string } {
    const i = key.indexOf("/");
    return { resourceType: key.slice(0, i), publicId: key.slice(i + 1) };
  }

  // Signed multipart upload params for a direct client-to-Cloudinary POST.
  async createUploadUrl(kind: MediaKind, _contentType: string): Promise<UploadTarget> {
    const resourceType = RESOURCE_TYPE[kind];
    const publicId = this.newPublicId(kind);
    const timestamp = Math.floor(Date.now() / 1000);

    const paramsToSign: Record<string, string | number> = {
      public_id: publicId,
      timestamp,
      type: this.cfg.deliveryType,
    };
    const signature = cloudinary.utils.api_sign_request(paramsToSign, this.cfg.apiSecret);

    return {
      uploadUrl: `https://api.cloudinary.com/v1_1/${this.cfg.cloudName}/${resourceType}/upload`,
      method: "POST",
      headers: {},
      fields: {
        api_key: this.cfg.apiKey,
        timestamp: String(timestamp),
        public_id: publicId,
        type: this.cfg.deliveryType,
        signature,
      },
      key: this.toKey(resourceType, publicId),
      expiresInSeconds: this.cfg.signedUrlTtlSeconds,
    };
  }

  // Stable signed (authenticated) or public (upload) delivery URL.
  async readUrl(key: string): Promise<string> {
    const { resourceType, publicId } = this.fromKey(key);
    return cloudinary.url(publicId, {
      resource_type: resourceType,
      type: this.cfg.deliveryType,
      sign_url: this.cfg.deliveryType === "authenticated",
      secure: true,
    });
  }

  // Server-side upload fallback (multipart path). Streams the buffer up.
  async save(file: StoredFile, kind: MediaKind): Promise<string> {
    const resourceType = RESOURCE_TYPE[kind];
    const publicId = this.newPublicId(kind);
    const dataUri = `data:${file.mimetype};base64,${file.buffer.toString("base64")}`;
    await cloudinary.uploader.upload(dataUri, {
      resource_type: resourceType,
      public_id: publicId,
      type: this.cfg.deliveryType,
      overwrite: true,
    });
    return this.toKey(resourceType, publicId);
  }
}
