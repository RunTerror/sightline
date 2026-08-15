# Day 3 — Code graph and the join

**Status:** milestone met — both graphs joined, reachability working · Aug 17, 2026
**Milestone:** both graphs in HydraDB, joined. A path exists from an internal symbol to a
symbol inside a dependency.

## Result

| | |
|---|---|
| Files / symbols / ExtSymbols | 21 / 167 / 87 |
| `REACHES` edges | 274 |
| `IMPORTS` edges | 20 |
| Entrypoints | 1 (`src/index.ts`) |
| **Call-edge resolution** | **439 / 456 — 96.3%** |
| Ingest time | 1.2 s |

Coverage is reported over *resolvable* calls: 543 seen, 87 of them language builtins
(`console.log`, `Array.prototype.map`) that are excluded by design because a path through
them is not a supply-chain path. 17 genuinely failed. Both numbers are published — folding
builtins into successes would overstate recall, counting them as failures understates it.

The 96.3% is well above the 77% the build spec hoped for, and the reason is the tool
choice: nothing was lost to import resolution, so the only failures are call-graph edge
cases.

### The demo, working

**True positive — `better-auth@1.6.14` · CVSS 8.3 · 7 paths in 10.4 ms**

```
src/index.ts#<module>
  → src/server.ts#<module>
    → src/modules/auth/auth.routes.ts#<module>
      → src/modules/auth/auth.ts#<module>
        → better-auth@1.6.14#betterAuth
```

**True negative — `uuid@9.0.1` · CVSS 7.5 · 0 paths**
Present in the graph and resolved by the repo, with its advisory attached — and nothing
in the codebase imports it. Provably unreachable, not merely unlisted.

### One modelling correction worth recording

The first run produced only single-hop paths, because *importing a module executes its
top-level code* and that edge was missing. `server.ts` imports `auth.routes.ts`, and the
router registration inside it runs as a consequence — real control flow, not bookkeeping.
Adding `module-init` edges turned a one-hop result into the four-hop chain above.

It also allowed entrypoint detection to become honest. Marking every module as an entry
had made every path one hop long; now the single genuine entry is `src/index.ts`, and
depth means something.

## Context

[Day 2](DAY2_PLAN.md) tagged `v0.1-safe` — a complete package-level product. Today builds
the half that makes Sightline different from every existing scanner: reading the target's
source, tracing which function calls which, and joining that to the dependency graph at
the import boundary.

This is the riskiest day of the build. Call-graph resolution in TypeScript is a genuinely
hard problem — dynamic dispatch, re-exports, barrel files, aliases — and the risk register
rates it High likelihood / High impact with a hard timebox: *at 6pm, whatever resolves,
resolves*. Both decisions below exist to shrink that risk before any code is written.

## The demo is already sitting in the data

Verified against `cattery-server` while planning. This is stronger than the hypothetical
the build spec sketched, and the day should be built to land it.

**True positive — `better-auth@1.6.14` · GHSA-qq9h-g4jm-xgf3 · CVSS 8.3 (HIGH)**
Genuinely reached from the request path:

```
auth.routes.ts:7        authRouter.all(...) → toNodeHandler(auth)     ← better-auth/node
auth.middleware.ts:15   auth.api.getSession({ headers: fromNodeHeaders(...) })
auth.ts:1               betterAuth({ ... })                            ← better-auth
```

**True negative — `uuid@9.0.1` · GHSA-w5hq-g745-h8pq · CVSS 7.5 (HIGH)**
Present in the lockfile via `gaxios` and `teeny-request`, which are Google Cloud
Storage's dependencies. **Never imported, never called.** The only occurrences of the
string "uuid" anywhere in the source are *inside comments* —
`// Keys look like photo/<uuid>.jpg`.

That detail is worth saying out loud in the demo: a grep-based or text-similarity scanner
flags those files as using `uuid`. An AST-based reachability analysis does not.

Also unreached: `esbuild` (moderate + low) and `body-parser` (low).

So the headline is sharper than "3 of 47 paths reach it":

> Two HIGH-severity advisories in this application. One must be fixed today — here is the
> exact call path. One can be ignored — and here is the proof that nothing in your code
> reaches it.

Same severity, opposite verdict, decided by the graph. That is the product thesis on one
screen.

## Decision: the TypeScript compiler API, not tree-sitter

The build spec specifies `web-tree-sitter`, chosen to avoid "TS compiler API complexity".
Measured against cattery-server while planning:

```
source files parsed : 21
imports resolved    : 39 local + 31 external
UNRESOLVED          : 0
```

Subpath specifiers — `better-auth/node`, `better-auth/adapters/drizzle`,
`better-auth/plugins` — all mapped back to the `better-auth` package on disk correctly.

The premise behind the original choice does not survive contact with the problem:
**parsing was never the hard part — resolution is.** The compiler does resolution for
free, because the target has a `tsconfig.json`. With tree-sitter we would hand-write
extension guessing (`./storage` → `./storage/index.ts`), barrel following, subpath →
package mapping, and tsconfig path aliases — precisely the rabbit hole the risk register
warns about — and would likely land at 70–85% coverage rather than close to 100%.

Substituting here *is* the risk mitigation. The cost is real but narrow: TypeScript and
JavaScript only, and a target without a `tsconfig.json` falls back to default compiler
options.

## Build order

### 1. `packages/ingest-code`
- **Program setup** — `ts.createProgram` from the target's `tsconfig.json`, falling back
  to sane defaults. Declaration files and `node_modules` are skipped.
- **Files and symbols** — one `File` node per source file (`path`, `loc`); one `Symbol`
  node per function declaration, exported arrow-function const, class, and class method,
  carrying `name`, `path`, `line`, `kind`, `exported`.
- **Internal calls** — walk call expressions, resolve each callee through the type checker
  to its declaration, and emit an edge when that declaration is another known `Symbol`.
  Repeat call sites are folded: keep the first line, count the rest as `call_count`.
- **The join** — when a callee resolves into `node_modules`, map the containing directory
  back to a package name, look up the `Version` the lockfile pinned, create an
  `ExtSymbol` for the imported binding, and link to it. Coarse `IMPORTS` edges
  (`File → Version`) are emitted alongside for the file-level view.
- **Entrypoints** — `package.json` `main`/`bin`/`exports` targets, Express route
  registrations, and the heuristic of exported symbols in files that nothing internal
  imports.

### 2. Write `REACHES`; treat `CALLS`/`REFERENCES` as views
Internal calls and external references both go into a single `REACHES` relationship type
carrying `kind: 'call' | 'reference'`. Day 0 established that multi-type `relTypes` does
work in `algo.MSpaths`, so this is belt-and-braces rather than a workaround — but
traversal over one type has no ambiguity, and today has no slack for discovering an edge
case.

### 3. Coverage metrics, reported honestly
Count call expressions seen, resolved, and unresolved, bucketed by cause (dynamic
dispatch, computed member access, unresolvable callee). Surface it — "resolved 847 of
1,102 call edges (77%)" — through the API and the UI. A tool that states its own recall is
more credible than one implying perfection, and honest coverage is a completion criterion.

### 4. Reachability query
`algo.MSpaths` from entrypoint symbols to vulnerable `ExtSymbol`s over `REACHES`, with
`relDirection: 'outgoing'` and both `pathCount` and `resultLimit` set — the client already
enforces those and reports truncation.

The **not-reached** set is the complement: advisories affecting the repo's resolved
versions, minus those with a path. That column is the product, so it is first-class
output rather than an afterthought.

## Scope discipline — non-negotiable

Handle: named imports, default imports, namespace imports, `require()`, dynamic `import()`
with a literal, and barrel re-exports best-effort one hop.

**Do not attempt:** computed member access, dynamic dispatch through variables, or
anything needing type inference beyond what the checker gives directly.

**Hard timebox: 6pm.** Whatever resolves, resolves; the coverage number reports the rest.
The coarse `File → IMPORTS → Version` join alone still supports a strong submission, and
`v0.1-safe` is already tagged behind us.

## Verification

1. Parse cattery-server; assert 21 files and a non-trivial symbol count.
2. **The true positive:** a `REACHES` path exists from an entrypoint to a `better-auth`
   `ExtSymbol`, and hydrates to real file names and line numbers.
3. **The true negative:** no path exists to a `uuid` `ExtSymbol` — *and* `uuid` is
   nonetheless present in the graph as a resolved dependency with its advisory attached.
   Both halves matter: the absence of a path only means something if the node exists.
4. Re-run ingest; counts must not change.
5. Record coverage and reachability latency in [QUERIES.md](QUERIES.md).

## Explicitly not today

The UI, path visualisation, and the README. Those are Day 4.
