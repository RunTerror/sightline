# Graph schema

Two graphs — the public npm ecosystem and the target repository's code — joined at the
import boundary.

## Identity

HydraDB node ids are **non-negative integers**; there are no string keys. Everything
Sightline models is naturally string-keyed, so a deterministic hashing layer sits between
them.

```
nodeId(key) = SHA-256(key)[0..8] & 0x7fff_ffff_ffff_ffff     // 63-bit, non-negative
relId(type, src, dst) = SHA-256(`${type}:${src}:${dst}`) & …  // same
```

Determinism is what makes ingest idempotent: re-running produces the same ids, so `MERGE`
updates in place instead of duplicating. Every id is registered in the SQLite sidecar
alongside its canonical key, which provides reverse lookup for display and **detects hash
collisions loudly** — two distinct keys sharing an id would silently merge unrelated
nodes, so ingest aborts instead.

63-bit ids exceed JavaScript's safe integer range. They are carried as `bigint` and
`neo4j.int()` end to end, never as `number`; this was verified round-tripping 2⁶³−1
byte-identically.

### Canonical keys

| Kind | Format | Example |
|---|---|---|
| `pkg` | `pkg:<ecosystem>/<name>` | `pkg:npm/lodash` |
| `ver` | `ver:<ecosystem>/<name>@<version>` | `ver:npm/lodash@4.17.21` |
| `mnt` | `mnt:<ecosystem>/<username>` | `mnt:npm/jdalton` |
| `adv` | `adv:<id>` | `adv:GHSA-qq9h-g4jm-xgf3` |
| `repo` | `repo:<slug>` | `repo:cattery/server` |
| `file` | `file:<slug>:<path>` | `file:cattery/server:src/index.ts` |
| `sym` | `sym:<slug>:<path>#<symbol>` | `sym:cattery/server:src/server.ts#createServer` |
| `extsym` | `extsym:<eco>/<name>@<version>#<symbol>` | `extsym:npm/better-auth@1.6.14#betterAuth` |

Normalisation before hashing, without exception: package names lowercased, POSIX path
separators with no leading `./`, versions exactly as published, scoped packages keep `@`.

### `skey` — the string resolution key

`algo.MSpaths` resolves source and target values as **strings only**, and rejects list
parameters, so values must be interpolated into query text as string literals. Every
traversable node therefore carries `skey`: the decimal form of its own integer id, used
solely for procedure resolution. Traversal still runs on integer ids.

Values are validated as digits-only before interpolation — it is the one place a value
reaches the engine as text rather than as a parameter.

## Node labels

| Label | Properties |
|---|---|
| `Package` | `id`, `name`, `ecosystem`, `skey` |
| `Version` | `id`, `name`, `version`, `published_at`, `deprecated`, `skey` |
| `Maintainer` | `id`, `username`, `ecosystem`, `skey` |
| `Advisory` | `id`, `ghsa`, `title`, `severity`, `cvss`, `aliases`, `skey` |
| `Repo` | `id`, `slug`, `analyzed_at`, `skey` |
| `File` | `id`, `path`, `repo`, `loc`, `skey` |
| `Symbol` | `id`, `name`, `path`, `line`, `kind`, `exported`, `entrypoint`, `skey` |
| `ExtSymbol` | `id`, `name`, `pkg`, `version`, `compromised`, `skey` |

`Symbol.kind` ∈ `function` / `method` / `class` / `const` / `module`.

**There are no list properties in the subset.** Anything list-shaped is either an edge to
separate nodes (`maintainers`) or a joined string where nothing traverses it
(`Advisory.aliases`, `IMPORTS.specifier`).

`severity` is stored as a string bucket derived from CVSS at ingest rather than computed
on read, because the subset has no `CASE` to centralise the thresholds.

## Relationship types

One type per pattern, always directed. Direction matters enormously for traversal.

| Type | Pattern | Properties |
|---|---|---|
| `HAS_VERSION` | `Package → Version` | — |
| `DEPENDS_ON` | `Version → Version` | `dep_type`, `range` |
| `PUBLISHED_BY` | `Version → Maintainer` | — |
| `AFFECTS` | `Advisory → Version` | `introduced_at`, `fixed_at` |
| `RESOLVES` | `Repo → Version` | `resolved_at`, `direct` |
| `CONTAINS` | `Repo → File` | — |
| `DEFINES` | `File → Symbol` | — |
| `IMPORTS` | `File → Version` | `specifier`, `specifier_count` |
| `REACHES` | `Symbol → Symbol` \| `Symbol → ExtSymbol` | `kind`, `line`, `call_count` |

### `DEPENDS_ON` stores resolved versions only

Semver ranges are resolved **before** writing. The declared range is kept as a `range`
property for display, never used for traversal — the subset cannot evaluate range logic.
Likewise `AFFECTS` is materialised per affected version at ingest rather than stored as a
range and evaluated at query time.

### `REACHES` carries three kinds

A single relationship type, disambiguated by `kind`:

- `call` — one symbol invokes another
- `reference` — a symbol crosses into a dependency (**the join**)
- `module-init` — importing a module executes its top-level code

That third kind is real control flow, not bookkeeping. Node runs a module body on first
import, which is how an Express app wires itself up: `server.ts` imports
`auth.routes.ts`, and the route registration inside runs as a consequence. Without it,
reachability under-reports badly — every path collapses to one hop.

Multi-type `relTypes` does work in `algo.MSpaths`, so `CALLS`/`REFERENCES` could have been
separate types. One type was chosen deliberately: traversal over it is unambiguous, and
the semantics survive as `kind`.

Multi-edges between the same pair with the same type are not modelled. Repeat call sites
fold into `call_count`; multiple import specifiers for one package fold into
`specifier_count`.

## The join, at two levels of precision

```
COARSE   Repo → File → IMPORTS → Version → DEPENDS_ON* → Version ← AFFECTS ← Advisory
         "which files pull in a chain reaching the bad package?"

FINE     Symbol → REACHES* → Symbol → REACHES → ExtSymbol
         "which of my functions actually reach the vulnerable code?"
```

Coarse survives even where call-graph resolution gives up, so the file-level answer is
always available. Fine is what makes the product different.
