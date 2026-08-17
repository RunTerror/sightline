import { betterAuth, type BetterAuthOptions } from "better-auth";
import { bearer } from "better-auth/plugins";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { db } from "../../db/client";
import { env } from "../../config/env";
import * as schema from "./auth.schema";

const socialProviders: NonNullable<BetterAuthOptions["socialProviders"]> = {};

if (env.oauth.google.clientId) {
  socialProviders.google = {
    clientId: env.oauth.google.clientId,
    clientSecret: env.oauth.google.clientSecret ?? "",
  };
}

if (env.oauth.apple.clientId) {
  socialProviders.apple = {
    clientId: env.oauth.apple.clientId,
    clientSecret: env.oauth.apple.clientSecret ?? "",
    ...(env.oauth.apple.appBundleIdentifier
      ? { appBundleIdentifier: env.oauth.apple.appBundleIdentifier }
      : {}),
  };
}

export const auth = betterAuth({
  database: drizzleAdapter(db, {
    provider: "pg",
    schema: {
      user: schema.user,
      session: schema.session,
      account: schema.account,
      verification: schema.verification,
    },
  }),
  secret: env.betterAuthSecret,
  baseURL: env.betterAuthUrl,
  emailAndPassword: {
    enabled: true,
  },
  socialProviders,
  // Lets native clients authenticate with `Authorization: Bearer <session token>`
  // instead of cookies. The session token is also returned in the `set-auth-token`
  // response header on sign-in.
  plugins: [bearer()],
});

export type Auth = typeof auth;
