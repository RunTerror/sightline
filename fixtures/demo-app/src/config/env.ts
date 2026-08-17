import "dotenv/config";

function required(name: string): string {
  const value = process.env[name];
  if (!value || value.length === 0) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

function optional(name: string): string | undefined {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: required("DATABASE_URL"),
  betterAuthSecret: required("BETTER_AUTH_SECRET"),
  betterAuthUrl: required("BETTER_AUTH_URL"),

  // Public base URL that uploaded files are served from. Defaults to the
  // auth/server URL; override in prod when assets sit behind a CDN.
  publicUrl: optional("PUBLIC_URL") ?? required("BETTER_AUTH_URL"),
  // Max photo upload size in bytes.
  maxPhotoBytes: Number(process.env.MAX_PHOTO_BYTES ?? 10 * 1024 * 1024), // 10 MB

  storage: {
    // "local" (disk, dev) | "cloudinary" | "gcs" | "r2".
    backend: process.env.STORAGE_BACKEND ?? "local",
    // TTL hint for signed upload params (cloud backends).
    signedUrlTtlSeconds: Number(process.env.SIGNED_URL_TTL_SECONDS ?? 3600),
    gcs: {
      bucket: optional("GCS_BUCKET"),
      // Service account JSON path. Omit to use Application Default Credentials.
      keyFile: optional("GCS_KEY_FILE"),
    },
    r2: {
      accountId: optional("R2_ACCOUNT_ID"),
      bucket: optional("R2_BUCKET"),
      accessKeyId: optional("R2_ACCESS_KEY_ID"),
      secretAccessKey: optional("R2_SECRET_ACCESS_KEY"),
    },
    cloudinary: {
      cloudName: optional("CLOUDINARY_CLOUD_NAME"),
      apiKey: optional("CLOUDINARY_API_KEY"),
      apiSecret: optional("CLOUDINARY_API_SECRET"),
      folder: process.env.CLOUDINARY_FOLDER ?? "cattery",
      // "authenticated" (private, signed) | "upload" (public CDN).
      deliveryType: process.env.CLOUDINARY_DELIVERY_TYPE ?? "authenticated",
    },
  },

  oauth: {
    google: {
      clientId: optional("GOOGLE_CLIENT_ID"),
      clientSecret: optional("GOOGLE_CLIENT_SECRET"),
    },
    apple: {
      clientId: optional("APPLE_CLIENT_ID"),
      clientSecret: optional("APPLE_CLIENT_SECRET"),
      appBundleIdentifier: optional("APPLE_APP_BUNDLE_IDENTIFIER"),
    },
  },
} as const;

export type Env = typeof env;
