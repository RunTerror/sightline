# Working within HydraDB's Cypher subset

Constraints hit while building Sightline, and how each was handled. Every entry was
verified against a running node — the message quoted is the server's own, verbatim.

HydraDB implements a deliberate subset of OpenCypher and rejects the rest at parse
time with a reason. That is a feature: the failures are immediate and legible, and
each one pushed a piece of work to the layer that should have owned it anyway.

Node: `ghcr.io/hydra-db/hydradb:latest`, v0.1.0, linux/arm64, local single-node.
Client: `neo4j-driver` 6.2.0 over Bolt, Node.js 22.19.

### Which HydraDB this is

HydraDB ships in two forms, and everything below refers to one of them.

| | Open-source engine — **what Sightline uses** | Hosted product |
|---|---|---|
| Source | [`github.com/hydra-db/hydradb`](https://github.com/hydra-db/hydradb), AGPL-3.0 | [hydradb.com](https://hydradb.com), commercial |
| Access | Self-hosted; Bolt 5.x and HTTP | API key via app.hydradb.com |
| Retrieval | Bounded traversal and path procedures over integer ids | Adds semantic search, BM25, reranking |

Sightline runs entirely against the **open-source engine**, as the hackathon's Track 02
brief directs ("build with the HydraDB OS repo"). The distinction matters for the
architecture: statements below about the absence of text or vector retrieval describe
the open-source engine, and are the reason Sightline carries its own resolver layer.
They are not claims about the hosted product, which does offer semantic retrieval.

---

## 1. Every integer crossing the wire must be an `Integer`, not a JS number

```
UNWIND row 0 field vertex must be a non-negative integer
```

The JavaScript driver serialises a plain `number` as Float64, and HydraDB requires an
integer type. This applies to node ids, relationship ids, **and every integer-valued
property** — `line`, `published_at`, `resolved_at`, `loc`.

It is easy to miss because nothing is obviously wrong at the call site. On our first
spike run it silently broke 12 of 23 shapes, all with errors that pointed at the
query rather than the parameter.

**Handled by:** coercing centrally in `packages/hydra-client` rather than at each call
site. Nothing outside that package constructs a raw parameter map.

```ts
const I = (n: number | string | bigint): neo4j.Integer => neo4j.int(n);
```

## 2. 63-bit ids survive the round trip intact

Worth stating because it drove a design decision. `Number.MAX_SAFE_INTEGER` is 2⁵³−1,
and our hashed ids are 63-bit, so we tested whether ids above the safe range corrupt.

`9223372036854775807` (2⁶³−1) round-tripped byte-identical through `neo4j.int()`.
Results return as `Integer` objects carrying `{low, high}`, not lossy numbers.

**Result:** the 63-bit hash width stands; no reduction to 52 bits was needed. Ids never
become JS `number` at any point — they move as `Integer` and are rendered with
`.toString()`.

## 3. `algo.MSpaths` resolves string values only, and cannot take parameters

Two separate rejections, both load-bearing for our core feature:

```
composite parameter $entryIds is only supported as an UNWIND input
sourceValues must be a list of strings
```

So `sourceValues` / `targetValues` must be an **inline literal list of strings**
written into the query text — not a parameter, and not integers. A list parameter is
only ever accepted as `UNWIND` input.

**Handled by:** every node that can be an `MSpaths` source or target carries a string
`skey` property holding the decimal form of its integer id. Traversal still runs on
integer ids; `skey` exists solely as a resolution key.

```cypher
CALL algo.MSpaths({
  sourceLabel: 'Symbol',    sourceProperty: 'skey', sourceValues: ['120', '121'],
  targetLabel: 'ExtSymbol', targetProperty: 'skey', targetValues: ['130'],
  relTypes: ['REACHES'], relDirection: 'outgoing',
  maxLen: 8, pathCount: 10, pairwise: false, resultLimit: 200
}) YIELD path RETURN path
```

Interpolating values into query text is safe here only because they are our own
hashed ids. They are validated as digit-only before the string is built.

## 4. Variable-length `MATCH` requires a fixed **source**, not a fixed target

```
variable-length MATCH requires a fixed source id
```

This one changed a headline feature. The natural way to express reverse transitive
closure — bind the target, let the pattern walk backwards — is rejected:

```cypher
-- rejected
MATCH (dependent:Version)-[:DEPENDS_ON*1..6]->(v:Version {id: $vid})
RETURN dependent.id AS id
```

**Handled by:** `algo.SSpaths` / `algo.MSpaths` with `relDirection: 'incoming'`, which
walk reverse adjacency from a fixed source.

```cypher
CALL algo.SSpaths({
  sourceNode: $vid, relTypes: ['DEPENDS_ON'],
  relDirection: 'incoming', maxLen: 6, pathCount: 500
}) YIELD path RETURN path
```

The replacement is better than what we set out to write. The rejected `MATCH` projects
endpoints, so it could only ever answer *which* packages are exposed. The procedure
returns **whole paths**, so it answers *through which chains* — which is the question
the product actually claims to answer. It also lets one call take many compromised
versions at once, making `MSpaths` load-bearing for blast radius as well as for
symbol-level reachability.

> **Silent-truncation trap.** `pathCount` is not optional in practice. Omitted, the
> same query returned **1** path where 3 existed — no error, no warning. Every path
> call sets `pathCount` and `resultLimit` explicitly, and the UI reports when a result
> was capped rather than presenting a truncated set as complete.
>
> This is not hypothetical at real scale. On the ingested `cattery/server` graph, blast
> radius for `tslib@2.8.1` returns 245 paths at depth 2, 1,454 at depth 4, and hits a
> 2,000 cap at depth 6 — while the number of *distinct dependents* stays 46 the whole
> way. Paths grow combinatorially; the exposed set does not. Report the dependent count
> as the headline and treat path count as detail, or the number moves when only the
> depth slider did.

**Refinement, found on Day 1:** the fixed-source rule applies specifically to
**variable-length** patterns. A *single-hop* reverse match is fine:

```cypher
-- works: single hop, target bound
MATCH (dep:Version)-[:DEPENDS_ON]->(v:Version {id: $vid}) RETURN count(*) AS total
-- works: bare label scan
MATCH (n:Version) RETURN count(*) AS total
```

So direct-dependent counts and label-wide statistics stay as ordinary queries; only
unbounded-depth closure needs the path procedures.

## 5. Batches are capped at 1024 items

```
client_query_batch_items rejected by admission control: actual 5000 exceeds limit 1024
```

Admission control, not the parser. Ingest chunks every `UNWIND` at ≤1024 rows.

**But the cap is not the target** — see §7. Edge writes are fastest well below it.

## 6. `UNWIND` relationship `SET` values must read from the row map

```
UNWIND relationship SET values must read from the row map
```

`SET r.mirror = true` is rejected inside a batch; it must be `SET r.mirror = row.mirror`.
Literals are not allowed in the batch form, so every value a batch writes has to be
carried in its rows — including constants.

## 7. Larger batches are not faster — edges peak at 512

Measured on the local node, median of 10 iterations:

| Batch | Vertex rows/sec | Edge rows/sec |
|---:|---:|---:|
| 100 | 21,030 | 9,339 |
| 256 | **50,930** | 13,807 |
| 512 | 46,861 | **16,207** |
| 768 | 45,026 | 8,762 |
| 1024 | 41,482 | 7,072 |

Edge throughput collapses above 512 — batching at the 1024 maximum is **2.3× slower**
than batching at 512. Vertex throughput peaks at 256 and stays roughly flat.

Edges are the bottleneck because each row must `MATCH` both endpoints before merging.

**Handled by:** ingest batches vertices at 256 and edges at 512, not at the cap.
Sustained end-to-end write rate is therefore **16,207 rows/sec**, which selects the
*100k versions* ingest scope from the build spec's throughput table.

## 8. Multi-type `relTypes` works in procedures, though not in `MATCH`

A plain pattern rejects multiple types:

```
relationship pattern must have exactly one type in Query engine
```

But `relTypes: ['CALLS','REFERENCES']` inside `algo.MSpaths` **succeeds**. We had
planned around this being unsupported.

**Handled by:** we still write a unified `REACHES` edge at ingest, carrying the original
semantics as a `kind` property, and treat `CALLS` / `REFERENCES` as a semantic view.
Multi-type support is real but undocumented, so we treat it as a bonus rather than
depend on it. The risk is retired, not relied upon.

## 8b. A batch cannot carry the same relationship id twice

```
idempotency key conflict for relationship-import request key 03753511709208630818:
the batch carries this relationship id twice with different endpoints or properties
```

Correct, and worth hitting: the message names only the numeric id, which says nothing
about which rows collided. A collision always means one thing — two rows describe the
same `(type, source, target)` triple, so the model is attempting a multi-edge the schema
does not have.

We hit it writing `IMPORTS`. One file imports one package through several specifiers:
`auth.ts` pulls in `better-auth`, `better-auth/plugins`, and
`better-auth/adapters/drizzle`. Three specifiers, one dependency relationship.

**Handled by:** folding on `(file, package)` and keeping the specifiers as a joined
string with a count — the same decision already made for repeated call sites. The client
now detects the collision before the write and reports which two rows conflict, so the
next occurrence is a one-line diagnosis instead of a numeric id.

## 8c. The first query on a fresh Bolt connection fails about a third of the time

Reproducible, and the most surprising thing we found:

| | Result |
|---|---|
| Fresh connection, first query | **10 ok / 5 failed** across 15 attempts |
| Reused connection | **15 ok / 0 failed** |

The failure surfaces client-side as a `RangeError` while unpacking the response —
`The value of "offset" is out of range. It must be >= 0 and <= 4. Received 5` — with the
bound varying per attempt. It is not label- or query-specific: the identical statement
succeeds over HTTP every time, and succeeds over Bolt once the connection is warm. That
points at message framing on the first exchange rather than at query execution.

**Handled by:** treating this specific `RangeError` as retriable in the client. Retrying
is safe because it is a transport-level decode failure, and because every write we issue
is `MERGE`-based and idempotent by construction. With retry: **20 fresh connections, 20
successes.**

Reported upstream rather than only worked around — it is the kind of intermittent failure
that would be very hard to diagnose from application symptoms alone.

## 9. `WITH` is pass-through, so analysis is multi-round-trip by design

`WITH` cannot alias, filter, order, or drop bindings, so multi-stage queries cannot be
expressed in one statement. Shared-maintainer attribution is two round trips: fetch the
maintainers of a version, then fan out over them in TypeScript.

This is not a workaround so much as a division of labour. Combined with the absence of
`IN`, `CONTAINS`, `min`/`max`, and any text or vector index **in the open-source
engine**, it pushes set membership, extrema,
ranking, and fuzzy matching into the resolver layer — where SQLite does them well — and
leaves HydraDB doing bounded traversal over integer ids, which is what it is fast at.

## 10. `EXPLAIN` is not reachable over the network

`EXPLAIN` exists only through the in-process shard API (`explain_opencypher_rows`), so a
Bolt or HTTP client cannot parse-check a query without executing it. Every shape in
[QUERIES.md](QUERIES.md) was verified by running it against a toy graph.

## 11. Smaller things worth recording

- **Auth is basic, not bearer.** `neo4j.auth.basic("neo4j", <token>)` over `bolt://`.
  The token file backs it, but the driver-side mechanism is basic auth with the literal
  username `neo4j`. `auth.bearer()` was our first guess and is wrong.
- **Sessions must name a database:** `driver.session({ database: "default" })`, matching
  `GRAPH_ID`.
- **`relDirection`** accepts `'outgoing'`, `'incoming'`, and `'both'`. Only `'both'`
  appears in the docs; all three work.
- **`WHERE` on a named relationship binding works** — `-[x:RESOLVES]->` then
  `WHERE x.resolved_at > $start` — which keeps the exposure-window query pushed down.
- **Relationship `MERGE` + `SET` works in batch form**, so re-ingest is idempotent
  without duplicate edges inflating path counts.
- **Paths hydrate richly.** Procedure results carry `start`, `end`, and `segments[]`
  with node properties inlined, so rendering a call trace needs no follow-up query.
- **Reads are fast and depth-insensitive** on our graph: 1.2–1.5 ms at depths 2 through
  8 over ~34k vertices. See [QUERIES.md](QUERIES.md).

---

## What we would tell the HydraDB team

Three things cost us time that documentation could have prevented, and they are the
basis of the issues filed upstream:

1. `algo.MSpaths` requiring string `sourceValues` is not stated; the example happens to
   use a string property, so an integer-keyed graph looks supported until it isn't.
2. `pathCount` defaulting to a single path is a correctness trap rather than a
   performance default — a caller who omits it gets a wrong answer silently.
3. The `client_query_batch_items` limit of 1024 is discoverable only by exceeding it.
