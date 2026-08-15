# Day 1 — Ecosystem graph

**Status:** milestone met — real dependency graph queryable · Aug 15–16, 2026
**Goal:** real npm dependency data in HydraDB, with blast radius returning true results.

## Result

| | cattery/server | directus/directus | combined graph |
|---|---|---|---|
| Lockfile seeds | 319 | 2,701 | — |
| Packages | 267 | 2,296 | **2,333** |
| Versions | 400 | 3,238 | **3,420** |
| `DEPENDS_ON` edges | 703 | 6,082 | 6,700+ |
| Ingest time | 6.9 s | 52.3 s | — |
| HydraDB write time | 185 ms | 983 ms | — |

Blast radius on `tslib@2.8.1`, the most depended-upon package in the graph: **290
distinct dependents at depth 6 in 271 ms.** Sidecar counts match HydraDB's exactly, and
a second identical ingest changed no counts — idempotency holds.

Two honest caveats recorded rather than hidden: 7 of cattery's and 18 of directus's
lockfile entries are unknown to deps.dev (workspace-local packages, mostly), and path
counts hit the 5,000 cap at depth 4+, which the client reports as truncated rather than
presenting as complete.

## Context

[Day 0](DAY0_PLAN.md) proved HydraDB works and measured it at 16,207 rows/sec, which
sets the ingest target at **100k versions**. Day 1 fills the graph with real data.

Research done while planning changed the shape of this day substantially.

**Track and platform confirmed against the official brief.** Hack Hydra
[Track 02 — "Repos, dependencies and code as graphs: map supply chain
vulnerabilities"](https://hackhydra.hydradb.com/) is exactly this project, and the brief
directs entrants to "build with the HydraDB OS repo" — the AGPL engine we are already
running, not the hosted product. One writing rule follows from that and must survive
into the README: claims about missing text or vector retrieval are true of the
**open-source engine** and must say so, because the same company sells a hosted product
that does offer semantic search — and the judges are that company. See
[HYDRADB_NOTES.md](HYDRADB_NOTES.md#which-hydradb-this-is).

## The big change: deps.dev replaces the crawler

The original design was a breadth-first crawl over the npm registry with client-side
semver resolution — the largest single piece of Day 1 work. It turns out to be
**unnecessary**. `api.deps.dev/v3` returns a fully pre-resolved transitive graph in one
call:

```
GET /v3/systems/npm/packages/express/versions/4.18.2:dependencies
  → 71 nodes (exact resolved versions), 128 edges (each carrying its original range)
```

Measured while planning: 20 concurrent calls in 0.55 s, no throttling, on the stable
`v3` API rather than `v3alpha`. Per-version metadata also carries `publishedAt`,
`isDeprecated`, and **`advisoryKeys`** (GHSA ids); `/v3/advisories/<id>` returns title,
CVSS score and vector, and CVE aliases.

**This removes three things:** the BFS crawl loop, `semver.maxSatisfying` resolution,
and most of the "reconstructed deep resolution" caveat. Resolution now comes from
deps.dev centrally rather than being reconstructed by us, so the limitation we state in
the README weakens from *"we guessed at what would install"* to *"we used deps.dev's
resolution, computed at their crawl time."* Still worth stating — just far weaker.

**What deps.dev does not have: maintainers.** The npm registry packument remains the
only source. It stays in the pipeline, but only for `PUBLISHED_BY`, which serves one
feature (shared-maintainer attribution) rather than the backbone. If it slips, it slips
alone.

**Opportunistic:** `advisoryKeys` arrive free inside data we already fetch. We cache
them today even though `Advisory` nodes are Day 2 work — it costs nothing now and may
remove the need for a separate OSV pass entirely.

## Demo targets — two repos, each playing to a strength

| Repo | Role | Why |
|---|---|---|
| **directus/directus** | Blast radius | 37k stars, recognisable, big numbers. Needs only its `pnpm-lock.yaml` — no source parsing, so it carries none of Day 3's risk. |
| **cattery-server** | Reachability | 320 resolved packages, **21 TypeScript files**. Small enough to parse *completely*, so Day 3 yields a high, honest call-edge coverage figure rather than a partial one. |

Supporting both is cheap — `Repo` is already a node type and `RESOLVES` already carries
`repo → version`, so it is the same pipeline run twice. It also de-risks Day 3: the repo
the reachability demo depends on is 21 files, not a 438 MB monorepo.

## Build order

### 1. Reset the graph
Stop the container, delete `hydradb-data/store`, restart. Day 0's benchmark left ~34k
junk vertices behind, and they would corrupt every statistic we report.

### 2. Monorepo scaffold
pnpm workspaces, `strict: true`, `noUncheckedIndexedAccess: true`, no `any`, no non-null
assertions, type aliases over interfaces. Node 22 pinned via `.nvmrc` and `engines` —
Day 0 ran on 22.19 and `better-sqlite3` needs a matching prebuild.

Only what today needs gets created: `core`, `hydra-client`, `ingest-npm`. The remaining
packages are created on the day they are written; empty stubs are noise in a repo that
will be read.

### 3. `packages/core`
- `id.ts` — `nodeId(key)` and `relId(type, src, dst)`, both 63-bit. **Confirmed safe on
  Day 0:** 2⁶³−1 round-tripped byte-identical, so no reduction to 52 bits is needed.
- `skey.ts` — decimal-string form of an id, plus a digit-only validator. Required
  because `algo.MSpaths` resolves strings only, and because those values are
  interpolated into query text.
- `sidecar.ts` — SQLite over the identity schema. Must **abort loudly** on a hash
  collision (same id, different key); silent corruption here is unrecoverable.
- `types.ts` — `NodeKind`, `NodeKey`, node and edge row shapes.

### 4. `packages/hydra-client`
This wrapper exists to make Day 0's failure modes unreachable from application code.

- Connect over `bolt://` with `neo4j.auth.basic("neo4j", token)` and
  `session({ database: "default" })`.
- **Coerce every integer through `neo4j.int()` centrally.** This broke 12 of 23 shapes
  on Day 0, and the errors point at the query rather than the parameter. No caller
  should ever hand-build a parameter map.
- Batch helper chunking at **256 vertices / 512 edges** — deliberately below the 1024
  cap, because edge throughput is 2.3× worse at the maximum ([notes §7](HYDRADB_NOTES.md)).
- Path helpers for `SSpaths`/`MSpaths` that **require `pathCount` and `resultLimit`**
  and report whether a result hit the cap. Omitting `pathCount` silently returns one
  path instead of all of them.
- `queryMs` on every call — live latency goes on screen, and it is the most persuasive
  evidence the architecture works.
- Retry with backoff on `TransientError`.

### 5. `packages/ingest-npm`
- **Lockfile parsers.** `package-lock.json` v3 (cattery — flat `packages` map, already
  confirmed v3) and `pnpm-lock.yaml` via `@pnpm/lockfile-file` (directus).
- **deps.dev client** — disk cache at `.cache/<sha256-of-url>.json`, `p-limit` at 15.
  Caching is not optional; ingest will be re-run many times today.
- **Graph assembly** — union the per-seed subgraphs, dedupe by `NodeKey`, resolve
  `fromNode`/`toNode` indices to real ids, and keep each edge's `requirement` as its
  `range` property.
- **Writer** — strict ordering, since edge creation requires both endpoints to exist:
  `Package → Version → Maintainer → HAS_VERSION → PUBLISHED_BY → DEPENDS_ON → RESOLVES`.
  Every node carries its `skey`. `MERGE` throughout, so re-runs are idempotent.
- Checkpoint to the sidecar after each stage, so a failure resumes rather than restarts.

### 6. Maintainers (lower priority)
npm registry packument, `p-limit` 15, disk-cached, feeding `PUBLISHED_BY` only. If time
runs short this slips to Day 2 without affecting the milestone.

## Verification

1. `docker logs hydradb` clean, `/readyz` responding.
2. Ingest cattery-server end to end; sidecar row count matches the lockfile's 320.
3. **Re-run the identical ingest — node and edge counts must not change.** This proves
   idempotency; duplicate edges would inflate every path count downstream.
4. Ingest directus.
5. Blast radius via `algo.SSpaths` with `relDirection: 'incoming'` on a widely-depended
   package. Assert non-zero dependents, paths hydrating to real names through the
   sidecar, and a sane depth distribution.
6. Replace Day 0's toy-graph numbers in [QUERIES.md](QUERIES.md) with real ones.
7. Commit and push.

## Risks

| Risk | Handling |
|---|---|
| deps.dev rate-limits at real volume | Unthrottled at 20 concurrent in testing. Cache everything, `p-limit` 15. The registry crawl stays documented as a fallback but is not built. |
| `better-sqlite3` native build fails | Node 22 pinned to match Day 0. Fallback: `node:sqlite`, built into Node 22. |
| pnpm-lock parsing eats time | Timeboxed. cattery alone hits the milestone; directus is upside, and blast radius works from any lockfile. |
| Ingest too slow to iterate on | Disk cache and per-stage checkpoints from the first commit, not retrofitted later. |

## Explicitly not today

Advisory nodes, `AFFECTS` edges, the query package, the API, the UI, and any source-code
parsing. Day 1 ends when a real dependency graph is queryable.
