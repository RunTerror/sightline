# Demo application

A real Express + Drizzle application, committed here so that a fresh clone of Sightline
can run the reachability analysis without any local setup.

It is not a toy written to make the demo work. It is an actual working service — 21
TypeScript files, an auth module, S3/GCS/Cloudinary storage backends, and a real
`package-lock.json` resolving 319 packages — and the advisories Sightline reports against
it are genuine, current npm advisories.

## Why it is interesting to analyse

It contains both halves of the reachability argument, which is unusual and is why it was
chosen:

| | Advisory | Verdict |
|---|---|---|
| `better-auth@1.6.14` | GHSA-qq9h-g4jm-xgf3 · CVSS 8.3 · HIGH | **Reached** — `src/index.ts` → `server.ts` → `auth.routes.ts` → `toNodeHandler` |
| `uuid@9.0.1` | GHSA-w5hq-g745-h8pq · CVSS 7.5 · HIGH | **Not reached** — arrives via `@google-cloud/storage` → `gaxios`; nothing imports it |

Two advisories of the same severity class, opposite verdicts.

`uuid` is worth a closer look. The string "uuid" *does* appear in this source, in comments
like `// Keys look like photo/<uuid>.jpg`. A scanner matching on text flags those files.
Reachability over a syntax tree does not.

## What was copied

`src/`, `package.json`, `package-lock.json`, `tsconfig.json`, and `.env.example`.

No `.env`, credentials, keys, or uploaded content. All configuration is read through
`process.env` at runtime — see `src/config/env.ts`.

The application is not run by Sightline; it is only parsed.
