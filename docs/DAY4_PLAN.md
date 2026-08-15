# Day 4 — Reachability API, UI, README

**Status:** milestone met — full demo runs start to finish · Aug 18, 2026
**Milestone:** the full demo runs start to finish for someone who has never seen it.

## Result

| | |
|---|---|
| Reachability report | **1 reached / 5 not reached, 136 ms** |
| UI | 4 screens, live latency on every view |
| README, ATTRIBUTION, SCHEMA | written |
| One-command demo | `pnpm demo` — verified from a wiped graph |

`pnpm demo --reset` was run against an empty graph and reproduced every number exactly:
2,333 packages, 3,420 versions, 96.3% call resolution, and the same reached/not-reached
split. That is the README's central promise, tested rather than assumed.

One fix worth recording: Vite binds `[::1]` only by default, so a reader following a
README that says `127.0.0.1:5173` would get connection-refused against a server that
looks healthy. Pinned to IPv4.

## Context

[Day 3](DAY3_PLAN.md) proved the core feature works: a four-hop chain from `src/index.ts`
to `better-auth#betterAuth`, and zero paths to an equally severe `uuid` advisory. Today
turns that from a script into something a judge can watch.

Priority order, because today is the last full build day:

1. **Reachability query + API route** — the reached/not-reached split as a first-class
   product surface, not a test script.
2. **README** — written today, not tomorrow. A judge who cannot run it has not seen it.
3. **UI** — four screens.

## The reached / not-reached split

The not-reached column is the product thesis, so it is computed deliberately rather than
falling out as "everything left over".

For a repo:
1. Advisories affecting versions the repo resolved (already built on Day 2).
2. For each, the `ExtSymbol`s that exist for that package version.
3. `algo.MSpaths` from entrypoint symbols to those symbols over `REACHES`.
4. **Reached** — at least one path, reported with the full chain, file and line.
5. **Not reached** — no path, with the reason distinguished:
   - *no symbols imported* — nothing in the codebase references the package at all
   - *imported but unreachable* — referenced somewhere, but not from an entrypoint

That distinction matters. "We never import it" and "we import it in dead code" are
different claims, and conflating them would overstate confidence.

## Honesty rules for this screen

The not-reached column asserts safety, so it carries the caveats that qualify it:

- Call-edge resolution is 96.3%, not 100% — unresolved calls could hide a path.
- Symbol-level advisory data is hand-curated; advisories name packages, not functions.
- Dynamic dispatch and computed access are out of scope by design.

Stated on the screen itself, not buried in the README. A tool that says what it cannot
see is more trustworthy than one that implies omniscience.

## UI

Four screens, per the build spec. Static, dense, Linear/Raycast-style rows. No hover
lift, no decorative animation. Monospace for identifiers and paths, proportional for
prose. Dark by default. Every view shows its `queryMs`.

1. **Overview** — what was ingested, at what scale.
2. **Blast radius** — pick a package, move the depth slider, watch latency respond.
3. **Reachability** — the money screen. Reached and not-reached side by side, with the
   not-reached column visually prominent.
4. **Ingest** — drop a lockfile, watch progress over SSE.

## Verification

1. Fresh clone, follow the README literally, reach a working demo.
2. Every route returns hydrated names and a latency.
3. The reachability screen shows both columns populated from real data.
4. `docs/QUERIES.md` carries the reachability latency.

## Explicitly not today

Multi-repo UI, authentication, deployment. Tomorrow is fresh-clone testing, the video,
and submission.
