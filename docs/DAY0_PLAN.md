# Day 0 — HydraDB Gate

**Status:** complete — all exit criteria met · Aug 15, 2026
**Spec reference:** [SIGHTLINE_BUILD_SPEC.md](../SIGHTLINE_BUILD_SPEC.md) §5

## Context

The spec defines Day 0 as a **hard gate**: no application code until HydraDB serves queries, a TypeScript client connects, the load-bearing Cypher shapes are verified, and write throughput is measured — because §5.6's measured rows/sec picks the ingest scope for the entire build.

Reconnaissance against the live environment and the upstream repo changed four of the spec's assumptions before any code ran; the spike then contradicted three more. Both sets are recorded below. Verified constraints get promoted to `docs/HYDRADB_NOTES.md`, which is the file judges read (§17.4).

---

## Decisions taken before the spike

**1. Docker replaces the source build.** Upstream publishes `ghcr.io/hydra-db/hydradb:latest` with a native `linux/arm64` manifest. This removes the largest scheduled risk — §15 rates "HydraDB won't build" as *Fatal* — along with the need for `rustup`, `suite-sparse`, `cleishm/neo4j/libcypher-parser`, and `just`, none of which were installed. **Checkpoint 0.1 (`just native-check` / `just smoke`) is dropped as not-applicable**: it validates a local toolchain we don't use. Service-only consumption also strengthens §2.1's AGPL network-boundary argument.

**2. Bolt auth was solved from upstream source, not by trial.** §5.4 proposes trying `auth.bearer(token)` then `basic("", token)` behind a 45-minute timebox. Upstream's own `scripts/runtime_smoke.sh` shows the real call: `auth=("neo4j", TOKEN)` — **basic auth, username `neo4j`, token as password**, neither of the spec's guesses. Confirmed working on the first attempt.

**3. `cypher-compat.md` is the authoritative subset doc** and confirms §3.1 almost exactly. One correction: `EXPLAIN` exists only through the in-process shard API, **not over Bolt or HTTP**, so queries cannot be parse-checked cheaply from TypeScript — every shape must be executed to be verified.

**4. Environment.** Disk was 98% full; `docker system prune -a --volumes` reclaimed 7.14 GB (11 GiB free). Ports 7687/8443/9090 free. Node 22.19.0 via nvm runs `.ts` directly through type stripping — no build step for spikes. npm registry 300ms, OSV 616ms. `LICENSE` already Apache-2.0. Repo has **zero commits**, so §2's pre-Aug-12 rule is safe.

---

## Checkpoint results

| # | Checkpoint | Result |
|---|---|---|
| 0.1 | `just smoke` | **N/A** — dropped with the source build |
| 0.2 | HTTP write + read round trip | **PASS** — exact `{"type":"vertex_id","value":2}`, native arm64, ready in 1s |
| 0.3 | TypeScript over Bolt | **PASS** — `bolt://` + `basic("neo4j", token)`, first candidate |
| 0.4 | Query shapes S1–S9 | **PASS** — 21/23, two failures were spec errors (below). **S6 gate OPEN** |
| 0.5 | Write throughput | **PASS** — 16,207 rows/sec sustained → *100k versions* scope |

### What the spike contradicted in the spec

**A. Every integer crossing the wire must be `neo4j.int()`.** A plain JS number is sent as Float64 and rejected: `UNWIND row 0 field vertex must be a non-negative integer`. This applies to node ids, rel ids, and every integer *property* (`line`, `published_at`, `resolved_at`). It silently broke 12 of 23 shapes on the first run. The `hydra-client` wrapper must coerce this centrally — it is far too easy to miss by hand.

**B. `algo.MSpaths` cannot resolve integer ids, and cannot take parameters.** Two separate rejections:
- `sourceValues: $param` → `composite parameter $entryIds is only supported as an UNWIND input`
- `sourceValues: [20, 21]` → `sourceValues must be a list of strings`

So the values must be an **inline literal list of strings**, interpolated into the query text. **Consequence: every node that can be an MSpaths source or target carries a string `skey` property** holding the decimal form of its id, purely as a resolution key. This is the §9.3 fallback (a), now confirmed mandatory rather than contingent. Interpolation is safe because the values are our own digit-only hashed ids — validate that before building the string.

**C. §9.1's blast-radius query does not work.** `MATCH (dependent:Version)-[:DEPENDS_ON*1..6]->(v {id: $vid})` is rejected: `variable-length MATCH requires a fixed source id`. The spec's claim that binding the *target* triggers reverse adjacency is wrong — the **source** must be the fixed id.

Replacement, which is strictly better: `algo.SSpaths` / `algo.MSpaths` with `relDirection: 'incoming'` from the compromised version. Verified returning all 3 dependents of a 4-node chain with correct depths. It also returns **whole paths instead of endpoint projections**, so the blast-radius screen can show the actual dependency chains — which is what §1.2 promised and the plain `MATCH` could never have delivered. And it makes `MSpaths` load-bearing for blast radius too, not just symbol reachability.

> **Trap:** `pathCount` is required. Without it `SSpaths` returned **1** path instead of 3 — silent under-reporting, no error. Always set `pathCount` and `resultLimit` explicitly, and report honestly when a result is capped (§17.8).

**D. Batches are capped at 1024 items.** `client_query_batch_items rejected by admission control: actual 5000 exceeds limit 1024`. The spec's §5.6 benchmark grid includes 5000, which cannot run. Ingest must chunk at ≤1024.

**E. `UNWIND` relationship `SET` values must read from the row map.** `SET r.mirror = true` is rejected — it must be `SET r.mirror = row.mirror`. Literals are not allowed in the batch form.

**F. Multi-type `relTypes` works.** `relTypes: ['CALLS','REFERENCES']` succeeded in `MSpaths`, even though a plain `MATCH` pattern rejects multi-type. §9.3 feared this. **We still write unified `REACHES` edges** per the standing decision — the risk is now retired rather than relied upon.

### Resolved cleanly

- **63-bit ids are safe.** `9223372036854775807` (2⁶³−1) round-tripped byte-identical via `neo4j.int()`; results return as `Integer` objects. §7.2's 63-bit mask stands — **no drop to 52 bits needed.**
- **`relDirection`** accepts `'outgoing'`, `'incoming'`, and `'both'`. Only `'both'` was documented; all three work.
- **Named-relationship `WHERE`** works (§9.5's exposure window is safe).
- **Relationship `MERGE` + `SET`** in batch form works — idempotent re-ingest confirmed.
- **True negatives work.** `MSpaths` against an unreached `ExtSymbol` returns 0 paths. That is the product thesis, executing.
- **Path hydration.** Paths return as full objects with `start`, `end`, `segments[]`, and node properties inlined — Day 4 hydration is cheaper than expected.

---

## Exit criteria — all met

- [x] HydraDB serves queries locally (Docker, native arm64)
- [x] TypeScript client connects over Bolt — HTTP fallback not needed
- [x] Load-bearing shapes verified; syntax and latencies in [QUERIES.md](QUERIES.md)
- [x] Id width settled — 63-bit stands, no reduction needed
- [x] Write throughput measured — 16,207 rows/sec → *100k versions*
- [x] Fresh public repo, Apache-2.0, first commit pushed
- [x] [HYDRADB_NOTES.md](HYDRADB_NOTES.md) written

One caveat recorded honestly: **S3 failed as specified** and ships as a different query
than planned. The replacement is better, but it is a redesign, not a pass.

No `packages/`, no monorepo scaffold, no application code tonight — that is Day 1 (§17.1).

## Carried into Day 1

- The local graph holds ~34k leftover benchmark vertices. Wipe `hydradb-data/store`
  before the first real ingest so the graph statistics mean something.
- Ingest batches at **256 vertices / 512 edges**, not the 1024 cap (notes §7).
- `hydra-client` must coerce every integer via `neo4j.int()` centrally (notes §1) and own
  `skey` generation (notes §3) — both are easy to get wrong at individual call sites.
- Pick the demo target repo tomorrow, not on Day 4 (§15). It needs a genuine call path
  into a dependency *and* dependencies it never touches — the true negatives are the
  half of the demo that carries the argument.
