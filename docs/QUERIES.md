# Query cookbook

Every query here was executed against a running HydraDB node and returned the expected
result. Latencies are wall-clock from the Node.js client, including driver overhead.

Where a query differs from the one in the build spec, the reason is in
[HYDRADB_NOTES.md](HYDRADB_NOTES.md).

**Two rules that apply to everything below:**
1. Every integer parameter is wrapped in `neo4j.int()`. A plain JS number is rejected.
2. `algo.*` source/target values are **inline literal strings**, never parameters —
   hence the `skey` property (notes §3).

---

## Writes

### Batch vertex upsert
`MERGE` by id, then `SET`. Folding properties into the `MERGE` pattern is rejected.
Batch at **256** rows.

```cypher
UNWIND $rows AS row
MERGE (n {id: row.vertex})
SET n:Version, n.name = row.name, n.skey = row.skey,
    n.published_at = row.published_at, n.deprecated = row.deprecated
```
`4.8 ms / 100 rows · 5.0 ms / 256 rows · 24.7 ms / 1024 rows`

### Batch edge create
Both endpoints must already exist, so vertices are always written first. Batch at **512**.

```cypher
UNWIND $rows AS row
MATCH (s:Version {id: row.src}), (d:Version {id: row.dst})
CREATE (s)-[:DEPENDS_ON {id: row.rel_id, dep_type: row.dep_type, range: row.range}]->(d)
```

### Batch edge upsert — use this one
`MERGE` + `SET` instead of `CREATE`, so re-running ingest cannot duplicate edges and
inflate path counts. Every `SET` value must come from the row map.

```cypher
UNWIND $rows AS row
MATCH (s:Version {id: row.src}), (d:Version {id: row.dst})
MERGE (s)-[r:DEPENDS_ON {id: row.rel_id}]->(d)
SET r.dep_type = row.dep_type, r.range = row.range
```
`10.7 ms / 100 rows · 31.6 ms / 512 rows · 144.8 ms / 1024 rows`

### The join edge
The one that makes symbol-level reachability possible — an internal symbol reaching a
symbol inside a dependency. Written as unified `REACHES` with the original semantics
kept as `kind`.

```cypher
UNWIND $rows AS row
MATCH (s:Symbol {id: row.src}), (d:ExtSymbol {id: row.dst})
MERGE (s)-[r:REACHES {id: row.rel_id}]->(d)
SET r.kind = row.kind, r.line = row.line
```

---

## Reads

### Blast radius — reverse transitive closure
Given a compromised version, everything that transitively depends on it.

The spec's `MATCH`-based form is rejected (`variable-length MATCH requires a fixed
source id`). This is the working replacement, and it returns whole chains rather than a
flat set of dependents.

```cypher
CALL algo.SSpaths({
  sourceNode: $vid,
  relTypes: ['DEPENDS_ON'],
  relDirection: 'incoming',
  maxLen: 6,
  pathCount: 2000
}) YIELD path RETURN path
```

Measured on the real ingested graph — **2,333 packages, 3,420 versions, 6,700+
dependency edges** from `directus/directus` and `cattery/server` — for the most
depended-upon package in it, `tslib@2.8.1`:

| Depth | Distinct dependents | Paths | Latency |
|---|---|---|---|
| 2 | 268 | 1,117 | 87.8 ms |
| 4 | 290 | 5,000 *(capped)* | 279.8 ms |
| 6 | 290 | 5,000 *(capped)* | 271.1 ms |

On the smaller `cattery/server` graph alone (400 versions), the same query runs in
17.0 ms at depth 2 and 90.5 ms at depth 6.

This makes one thing concrete: **paths grow combinatorially while the exposed set barely
moves** — 1,117 paths to 5,000+ while dependents go 268 to 290, and on the smaller
cattery graph the dependent count is flat at 46 across every depth. The headline number
is therefore distinct dependents; path count is detail, and quoting it would make the
figure jump when only the depth slider moved.

> And `pathCount` is mandatory. Omitted, this returns **1** path instead of all of them,
> with no error at all. At depth 6 the cap above is genuinely reached, so the client
> reports truncation rather than presenting a partial answer as complete.

**Direct dependents** need no procedure — a single hop with the target bound is fine,
and it is the cheap way to rank packages by popularity:

```cypher
MATCH (dep:Version)-[:DEPENDS_ON]->(v:Version {id: $vid}) RETURN count(*) AS dependents
```

### Blast radius, many compromised versions at once
Same shape via `MSpaths`, resolving several targets in a single call instead of one
round trip per version.

```cypher
CALL algo.MSpaths({
  sourceLabel: 'Version', sourceProperty: 'skey', sourceValues: ['113'],
  relTypes: ['DEPENDS_ON'], relDirection: 'incoming',
  maxLen: 6, pathCount: 50, resultLimit: 500
}) YIELD path RETURN path
```
`1.4 ms`

### Reachability — the centrepiece
Many entry symbols to many vulnerable symbols, resolved and evaluated together.

**Measured on the real graph:** the full reachability report for `cattery/server` — 6
advisories checked against 3,420 versions and 87 extracted `ExtSymbol`s — resolves in
**134 ms**, returning 1 reachable advisory with its call chains and 5 proven unreachable.

A single advisory's path query runs in **10.4 ms**:

```
src/index.ts#<module>
  -> src/server.ts#<module>                       :2
    -> src/modules/auth/auth.routes.ts#<module>   :2
      -> better-auth@1.6.14#toNodeHandler         :7
```


```cypher
CALL algo.MSpaths({
  sourceLabel: 'Symbol',    sourceProperty: 'skey', sourceValues: ['120', '121'],
  targetLabel: 'ExtSymbol', targetProperty: 'skey', targetValues: ['130'],
  relTypes: ['REACHES'],
  relDirection: 'outgoing',
  maxLen: 8,
  pathCount: 10,
  pairwise: false,
  resultLimit: 200
}) YIELD path RETURN path
```
`1.0 ms` — 2 paths.

**The true negative, which is the product thesis:** the identical query against an
`ExtSymbol` nothing reaches returns **0 rows in 0.5 ms**. That is a dependency proven
unreachable, not merely unlisted.

Multi-type also works — `relTypes: ['CALLS','REFERENCES']`, `0.9 ms` — though we write
`REACHES` and do not depend on it.

### Path shape
Procedure results carry `start`, `end`, and `segments[]`, with node properties inlined,
so a call trace renders without a follow-up query:

```jsonc
{ "start": { "labels": ["Symbol"],
             "properties": { "name": "handler", "path": "src/auth/session.ts",
                             "line": 41, "skey": "120" } },
  "end":   { "labels": ["ExtSymbol"],
             "properties": { "name": "verify", "pkg": "jsonwebtoken",
                             "compromised": true } },
  "segments": [ /* one per hop, each with relationship properties */ ] }
```

### Exposure window
`WHERE` on a named relationship binding works, so this stays pushed down.

```cypher
MATCH (r:Repo)-[x:RESOLVES]->(v:Version {id: $vid})
WHERE x.resolved_at > $start AND x.resolved_at < $end
RETURN r.id AS id
```
`0.7 ms`

### Prefix search
The only text operation the subset supports. Interactive search runs against the
SQLite sidecar; this exists because pushdown is possible here and worth using.

```cypher
MATCH (p:Package) WHERE p.name STARTS WITH $prefix
RETURN p.name AS name, p.id AS id LIMIT 500
```
`0.6 ms`

### Forward traversal and counts
Variable-length `MATCH` works when the **source** id is fixed, which also makes
`count(*)` available.

```cypher
MATCH (v:Version {id: $vid})-[:DEPENDS_ON*1..6]->(x:Version)
RETURN count(*) AS total
```

Depth is close to free on our graph — the bound exists to keep cost predictable, not
because depth is expensive:

| Depth | Latency |
|---|---|
| 2 | 1.5 ms |
| 4 | 1.2 ms |
| 6 | 1.2 ms |
| 8 | 1.4 ms |

### Single path between two versions
```cypher
CALL algo.SPpaths({
  sourceNode: $src, targetNode: $dst,
  relTypes: ['DEPENDS_ON'], relDirection: 'outgoing',
  maxLen: 6, pathCount: 5
}) YIELD path, pathWeight, pathCost
RETURN path, pathWeight, pathCost
```
`1.2 ms`

---

## Rejected — confirmed by execution

Kept because knowing the boundary is what shaped the architecture.

| Query | Server's response |
|---|---|
| `WHERE v.id IN [10, 11]` | `WHERE currently supports boolean combinations of property comparisons` |
| `-[:DEPENDS_ON*]->` | `unbounded variable-length MATCH requires an explicit max hop` |
| `RETURN *` | `RETURN * is not executable in Query engine` |
| `RETURN max(v.id)` | `RETURN currently supports <binding>.<property> or count(*)` |
| `-[:CALLS\|REFERENCES]->` | `relationship pattern must have exactly one type in Query engine` |
| `MATCH (d)-[:DEPENDS_ON*1..6]->(v {id: $vid})` | `variable-length MATCH requires a fixed source id` |
| `sourceValues: $param` | `composite parameter is only supported as an UNWIND input` |
| `sourceValues: [20, 21]` | `sourceValues must be a list of strings` |
| 5000-row batch | `client_query_batch_items ... actual 5000 exceeds limit 1024` |
| plain JS number as id | `UNWIND row 0 field vertex must be a non-negative integer` |

---

## API latencies (measured, real graph)

Graph: 2,333 packages · 3,420 versions · 1,121 maintainers · 54 advisories · 2 repos.

| Route | Work done | Latency |
|---|---|---|
| `/api/search` | sidecar prefix scan | **0.45 ms** |
| `/api/typosquats` | 2,333 names, edit distance ≤2, app-side | **1.7 ms** |
| `/api/exposure-window` | named-relationship `WHERE` | **1.9 ms** |
| `/api/attribution` | two round trips, maintainer fan-out | **3.0 ms** |
| `/api/stats` | five label counts | **91 ms** |
| `/api/vulnerabilities` | 319 versions, one round trip each | **151 ms** |
| `/api/blast-radius` | `SSpaths` depth 6 + direct count | **329 ms** |

`/api/vulnerabilities` is the slowest per unit of work, and the reason is instructive:
the subset has no `IN`, so "advisories affecting any of these 319 versions" cannot be one
statement. It becomes 319 round trips orchestrated in TypeScript. Still 151 ms, but it is
the clearest example of a constraint shaping the architecture rather than being hidden by
it.

## Advisories

`AFFECTS` edges are materialised per version at ingest, never evaluated as a range at
query time — the subset cannot compare version ranges. deps.dev supplies the expansion
already done.

```cypher
MATCH (a:Advisory)-[:AFFECTS]->(v:Version {id: $vid})
RETURN a.id AS id, a.ghsa AS ghsa, a.title AS title, a.severity AS severity, a.cvss AS cvss
```

Severity is stored as a string bucket rather than derived from `cvss` on read, because
the subset has no `CASE` to centralise the thresholds.

## Shared maintainers

Two statements, because `WITH` cannot alias or filter:

```cypher
MATCH (v:Version {id: $vid})-[:PUBLISHED_BY]->(m:Maintainer) RETURN m.id AS id
MATCH (other:Version)-[:PUBLISHED_BY]->(m:Maintainer {id: $mid}) RETURN other.id AS id LIMIT $limit
```
