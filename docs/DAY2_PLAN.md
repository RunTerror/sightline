# Day 2 — Advisories, queries, API

**Status:** milestone met — package-level product works end to end · Aug 16, 2026
**Milestone:** the package-level product works end to end over HTTP. Tag `v0.1-safe`.

## Result

The graph now holds **2,333 packages, 3,420 versions, 1,121 maintainers, 54 advisories**
across two repos, with 6,700+ dependency edges, 8,202 `PUBLISHED_BY` edges, and 59
`AFFECTS` edges.

Every route below returns hydrated names and a measured `queryMs`:

| Route | Real result | Latency |
|---|---|---|
| `/api/stats` | full node counts, sidecar agreement | 91 ms |
| `/api/vulnerabilities?repo=cattery/server` | **6 real advisories across 319 versions** | 151 ms |
| `/api/blast-radius?name=tslib&version=2.8.1` | 244 direct, 290 total dependents | 329 ms |
| `/api/attribution?name=better-auth` | 1 maintainer, 11 shared packages | 3.0 ms |
| `/api/typosquats?name=lodash` | 1 candidate from 2,333 scanned | 1.7 ms |
| `/api/search?q=better` | prefix hits from the sidecar | 0.45 ms |
| `/api/exposure-window` | repo + resolution timestamp | 1.9 ms |

The vulnerability scan found genuine issues in `cattery/server`, most seriously
`better-auth@1.6.14` (GHSA-qq9h-g4jm-xgf3, CVSS 8.3) and `uuid@9.0.1`
(GHSA-w5hq-g745-h8pq, CVSS 7.5). Real data, real findings — not a fixture.

Attribution shows the shape the feature is for: `better-auth` has one maintainer,
`bekacru`, who also publishes 11 other packages in this graph. If one were compromised,
that is the set worth checking next.

## Context

[Day 1](DAY1_PLAN.md) put 2,333 packages and 3,420 versions in the graph, with blast
radius answering in 271 ms at depth 6. Today makes it a product: vulnerabilities
attached, the analysis queries written, and an HTTP API in front.

The tag matters more than it sounds. After today there is a complete, submittable
project even if everything from Day 3 onward fails. Everything after this is upside on
something that already exists.

## Two source decisions, both confirmed by testing

**Advisories come from deps.dev, not OSV.** The build spec plans an OSV `querybatch`
pass. It is unnecessary: `advisoryKeys` already arrives on every version record we
fetched yesterday, and `/v3/advisories/<id>` returns title, CVSS score and vector, and
CVE aliases.

More usefully, `advisoryKeys` **is** the `AFFECTS` edge, already materialised per
version. The spec is explicit that ranges must be expanded at ingest because the Cypher
subset cannot evaluate range logic — deps.dev did that expansion for us. No range
parsing, no OSV round trip, and the data is already on disk in yesterday's cache.

**Maintainers need the npm registry's full packument.** The abbreviated
(`application/vnd.npm.install-v1+json`) form omits `maintainers`, so the full document is
required — 48–350 KB each, ~150 KB typical. Ten fetch in 0.65 s, so 2,333 packages is
roughly 2–3 minutes.

Caching the raw responses would cost ~350 MB against 11 GB of free disk, so the client
**caches only the extracted maintainer list**, not the payload. Same re-run speed, ~1000×
less disk.

> **Limitation to state in the README:** the registry returns *current* maintainers, not
> who published a given version. `PUBLISHED_BY` therefore means "currently maintains",
> which is the right signal for the shared-maintainer question but is not publication
> history. Worth saying plainly rather than letting a judge infer precision we don't have.

## Build order

### 1. `ingest-advisory` — Advisory nodes and AFFECTS edges
Read `advisoryKeys` from cached version records, fetch each distinct advisory once,
write `Advisory` nodes with `severity` derived from the CVSS score, and one `AFFECTS`
edge per affected version. `severity` is a string bucket (`low`/`moderate`/`high`/
`critical`) because the subset has no range comparison to bucket with at query time.

### 2. Maintainers — Maintainer nodes and PUBLISHED_BY edges
Per package, extract-only caching as above. Feeds shared-maintainer attribution. Lower
priority than everything else today: if it slips, it slips alone.

### 3. `packages/query` — the analysis layer
Each function returns hydrated results with `queryMs` attached, because live latency on
screen is the most persuasive evidence the architecture works.

- **Blast radius** — `SSpaths` incoming, reporting distinct dependents as the headline
  and paths as detail, with truncation surfaced.
- **Vulnerability lookup** — advisories affecting a repo's resolved versions.
- **Attribution** — shared maintainers. Two round trips, because `WITH` cannot alias or
  filter; the fan-out is orchestrated in TypeScript.
- **Exposure window** — repos that resolved a bad version inside a time range.
- **Typosquat** — Damerau–Levenshtein over sidecar labels, ranked by dependent count.
  App-side entirely; the engine has no edit distance. First to cut if time runs short.
- **Stats** — node and edge counts, ingest coverage, measured latencies.

### 4. `packages/api` — Fastify
Routes per the spec's §11.1 table, every response hydrated to names and carrying
`queryMs`. SSE for ingest progress, reusing the `onProgress` callback that
`ingestLockfile` already emits.

### 5. Tag `v0.1-safe`
Once the API answers real questions over HTTP.

## Verification

1. Advisory ingest is idempotent — re-run changes no counts.
2. A known-vulnerable package resolves to its real GHSA ids end to end.
3. Every API route returns hydrated names, never bare integers.
4. Latencies recorded in [QUERIES.md](QUERIES.md) from the real graph.
5. Fresh-eyes check: `curl` each route and confirm the output is self-explanatory.

## Explicitly not today

Code parsing, symbols, reachability, the UI. Those are Days 3–4.
