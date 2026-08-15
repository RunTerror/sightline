import neo4j, { type Driver, type Session, type Path } from "neo4j-driver";
import { isSafeSkey } from "@sightline/core";

/**
 * Typed wrapper over the Neo4j driver, targeting the open-source HydraDB engine.
 *
 * This exists to make Day 0's failure modes unreachable from application code. Each
 * guard below corresponds to something that actually broke, and most of them fail in
 * ways that point at the wrong thing — the query rather than the parameter, or no error
 * at all. See docs/HYDRADB_NOTES.md.
 */

export type HydraConfig = {
  readonly uri?: string;
  readonly token?: string;
  readonly database?: string;
};

/**
 * Marks a value that must reach HydraDB as a float even though it looks integral.
 * Without this, `cvss: 8` would be coerced to an integer by the rule below.
 */
const FLOAT = Symbol("float");
export type FloatValue = { readonly [FLOAT]: true; readonly value: number };
export const asFloat = (value: number): FloatValue => ({ [FLOAT]: true, value });

/**
 * Coerce a parameter value for the wire.
 *
 * The JavaScript driver serialises a plain `number` as Float64, and HydraDB rejects a
 * float where an integer is required — `UNWIND row 0 field vertex must be a
 * non-negative integer`. On Day 0 this silently broke 12 of 23 query shapes, and the
 * error text points at the query rather than the parameter, so it is easy to chase for
 * a long time. Coercing centrally means no caller can get it wrong.
 */
const coerce = (value: unknown): unknown => {
  if (typeof value === "bigint") return neo4j.int(value.toString());
  if (typeof value === "number") {
    return Number.isInteger(value) ? neo4j.int(value) : value;
  }
  if (value !== null && typeof value === "object") {
    if (FLOAT in value) return (value as FloatValue).value;
    if (Array.isArray(value)) return value.map(coerce);
    if (neo4j.isInt(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = coerce(v);
    return out;
  }
  return value;
};

const coerceParams = (params: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) out[k] = coerce(v);
  return out;
};

/** Convert whatever HydraDB returned for an integer back into a bigint. */
export const toBigInt = (value: unknown): bigint => {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  if (neo4j.isInt(value)) return BigInt(value.toString());
  throw new TypeError(`expected an integer-ish value, received ${typeof value}`);
};

export type QueryResult<T> = {
  readonly rows: T[];
  readonly queryMs: number;
};

/**
 * Batch sizes are deliberately below the server's 1024-item admission-control cap.
 * Measured on Day 0: edge throughput peaks at 512 and collapses to 7k rows/sec at 1024,
 * which is 2.3x slower. Bigger is not better here.
 */
export const VERTEX_BATCH = 256;
export const EDGE_BATCH = 512;

export type PathStep = {
  readonly id: bigint;
  readonly labels: readonly string[];
  readonly properties: Readonly<Record<string, unknown>>;
};

export type HydratedPath = {
  readonly start: PathStep;
  readonly end: PathStep;
  readonly steps: readonly PathStep[];
  /** Relationship properties per hop, parallel to `steps` minus one. */
  readonly hops: readonly Readonly<Record<string, unknown>>[];
  readonly length: number;
};

export type PathResult = {
  readonly paths: readonly HydratedPath[];
  readonly queryMs: number;
  /**
   * True when the result may have been cut short by `pathCount` / `resultLimit`.
   * Surfaced rather than swallowed: reporting a truncated set as complete would be a
   * wrong answer, not a slow one.
   */
  readonly truncated: boolean;
};

const readProps = (props: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    out[k] = neo4j.isInt(v) ? BigInt(v.toString()) : v;
  }
  return out;
};

const toStep = (node: {
  identity: unknown;
  labels: string[];
  properties: Record<string, unknown>;
}): PathStep => ({
  id: toBigInt(node.identity),
  labels: node.labels,
  properties: readProps(node.properties),
});

const hydratePath = (path: Path): HydratedPath => {
  const steps = [toStep(path.start), ...path.segments.map((s) => toStep(s.end))];
  return {
    start: toStep(path.start),
    end: toStep(path.end),
    steps,
    hops: path.segments.map((s) => readProps(s.relationship.properties)),
    length: path.segments.length,
  };
};

export type RelDirection = "outgoing" | "incoming" | "both";

export type SSPathsOptions = {
  readonly sourceId: bigint;
  readonly relTypes: readonly string[];
  readonly relDirection: RelDirection;
  readonly maxLen: number;
  /**
   * Required, not optional. Omitting it makes HydraDB return a single path with no
   * error — on Day 0 a query with three real paths returned one. That is a silent
   * wrong answer, so the type system insists.
   */
  readonly pathCount: number;
};

export type MSPathsOptions = {
  readonly sourceLabel: string;
  readonly sourceSkeys: readonly string[];
  readonly targetLabel?: string;
  readonly targetSkeys: readonly string[];
  readonly relTypes: readonly string[];
  readonly relDirection: RelDirection;
  readonly maxLen: number;
  readonly pathCount: number;
  readonly resultLimit: number;
  readonly pairwise?: boolean;
};

const quoteSkeys = (values: readonly string[], label: string): string => {
  for (const v of values) {
    // These are interpolated into query text rather than passed as parameters, because
    // algo.* rejects list parameters. Ids are our own hashes so they are always digits,
    // but this is the one place a value reaches the engine as text, which earns a check.
    if (!isSafeSkey(v)) {
      throw new Error(`unsafe ${label} value ${JSON.stringify(v)}: expected digits only`);
    }
  }
  return `[${values.map((v) => `'${v}'`).join(", ")}]`;
};

/**
 * Whether a failure is worth retrying.
 *
 * Beyond the driver's own `retriable` flag, this catches a reproducible framing bug in
 * HydraDB's Bolt server: the **first** query on a freshly-opened connection fails
 * roughly a third of the time while the response is being unpacked, surfacing as a
 * `RangeError` about a buffer offset rather than as a database error. Measured at
 * 10 ok / 5 failed across 15 fresh connections; a reused connection was 15/15.
 *
 * Retrying is safe here because it is a transport-level decode failure — and because
 * every write we issue is `MERGE`-based and idempotent by construction.
 *
 * Worth reporting upstream rather than only working around.
 */
const isRetriable = (err: unknown): boolean => {
  if (typeof err === "object" && err !== null && "retriable" in err) {
    if (Boolean((err as { retriable: unknown }).retriable)) return true;
  }
  if (err instanceof RangeError && /offset.*out of range/i.test(err.message)) return true;
  return false;
};

/**
 * HydraDB rejects a batch that carries the same relationship id twice, and its message
 * names only the numeric id — which says nothing about which two rows collided or why.
 *
 * A collision always means the same thing: two rows describe the same (type, source,
 * target) triple, so the model is trying to express a multi-edge the schema does not
 * have. The fix is always to fold them into one row with a count, never to renumber.
 * This turns the server's opaque failure into that statement.
 */
const assertUniqueRelIds = (rows: readonly Record<string, unknown>[]): void => {
  const seen = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const relId = row["rel_id"];
    if (relId === undefined) return; // vertex batch — nothing to check
    const key = String(relId);
    const prior = seen.get(key);
    if (prior !== undefined) {
      throw new Error(
        `duplicate relationship id ${key} in one batch — two rows describe the same ` +
          `(type, source, target) triple with different properties. The schema has no ` +
          `multi-edges, so fold them into one row with a count.\n` +
          `  first:  ${JSON.stringify(prior)}\n  second: ${JSON.stringify(row)}`,
      );
    }
    seen.set(key, row);
  }
};

export const connect = (config: HydraConfig = {}) => {
  const uri = config.uri ?? process.env["HYDRA_URI"] ?? "bolt://127.0.0.1:7687";
  const token =
    config.token ?? process.env["HYDRA_TOKEN"] ?? "local-development-token-32-bytes";
  const database = config.database ?? process.env["HYDRA_DATABASE"] ?? "default";

  // Basic auth with the literal username `neo4j`, not bearer — confirmed against
  // upstream's own smoke script. `auth.bearer()` is the intuitive guess and is wrong.
  const driver: Driver = neo4j.driver(uri, neo4j.auth.basic("neo4j", token));

  const withSession = async <T>(fn: (s: Session) => Promise<T>): Promise<T> => {
    const session = driver.session({ database });
    try {
      return await fn(session);
    } finally {
      await session.close();
    }
  };

  /** Run one statement, retrying transient failures with backoff. */
  const run = async <T = Record<string, unknown>>(
    cypher: string,
    params: Record<string, unknown> = {},
    attempts = 3,
  ): Promise<QueryResult<T>> => {
    const wire = coerceParams(params);
    let lastErr: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const t0 = performance.now();
      try {
        const res = await withSession((s) => s.run(cypher, wire));
        const rows = res.records.map((r) => {
          const obj: Record<string, unknown> = {};
          for (const k of r.keys) obj[String(k)] = r.get(k);
          return obj as T;
        });
        return { rows, queryMs: performance.now() - t0 };
      } catch (err) {
        lastErr = err;
        if (!isRetriable(err) || attempt === attempts - 1) throw err;
        await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
      }
    }
    throw lastErr;
  };

  /**
   * Run a batched write in chunks. HydraDB caps a batch at 1024 rows via admission
   * control, and throughput peaks well below that.
   */
  const batch = async (
    cypher: string,
    rows: readonly Record<string, unknown>[],
    chunkSize: number,
  ): Promise<{ written: number; queryMs: number }> => {
    assertUniqueRelIds(rows);
    let queryMs = 0;
    for (let i = 0; i < rows.length; i += chunkSize) {
      const chunk = rows.slice(i, i + chunkSize);
      const res = await run(cypher, { rows: chunk });
      queryMs += res.queryMs;
    }
    return { written: rows.length, queryMs };
  };

  return {
    run,
    batch,

    /** Batched vertex upsert: MERGE by id, then SET. Never fold props into MERGE. */
    upsertVertices: (
      label: string,
      setClause: string,
      rows: readonly Record<string, unknown>[],
    ) =>
      batch(
        `UNWIND $rows AS row MERGE (n {id: row.vertex}) SET n:${label}, ${setClause}`,
        rows,
        VERTEX_BATCH,
      ),

    /** Batched edge upsert. MERGE rather than CREATE so re-ingest cannot duplicate. */
    upsertEdges: (
      type: string,
      srcLabel: string,
      dstLabel: string,
      setClause: string,
      rows: readonly Record<string, unknown>[],
    ) =>
      batch(
        `UNWIND $rows AS row ` +
          `MATCH (s:${srcLabel} {id: row.src}), (d:${dstLabel} {id: row.dst}) ` +
          `MERGE (s)-[r:${type} {id: row.rel_id}]->(d) SET ${setClause}`,
        rows,
        EDGE_BATCH,
      ),

    /**
     * Reverse transitive closure — the blast radius.
     *
     * A plain `MATCH` cannot express this: variable-length patterns need a fixed
     * *source*, so binding the target is rejected. Walking incoming edges from the
     * compromised version does the same job and returns whole chains rather than a flat
     * set of endpoints.
     */
    async ssPaths(opts: SSPathsOptions): Promise<PathResult> {
      const cypher =
        `CALL algo.SSpaths({sourceNode: $src, relTypes: [${opts.relTypes.map((t) => `'${t}'`).join(", ")}], ` +
        `relDirection: '${opts.relDirection}', maxLen: ${opts.maxLen}, pathCount: ${opts.pathCount}}) ` +
        `YIELD path RETURN path`;
      const t0 = performance.now();
      const res = await withSession((s) =>
        s.run(cypher, coerceParams({ src: opts.sourceId })),
      );
      const paths = res.records.map((r) => hydratePath(r.get("path") as Path));
      return {
        paths,
        queryMs: performance.now() - t0,
        truncated: paths.length >= opts.pathCount,
      };
    },

    /**
     * Many sources to many targets in one call — the centrepiece.
     *
     * Values must be inline literal *strings*: list parameters are rejected, and so are
     * integers. Hence `skey`, the string form of each node's id.
     */
    async msPaths(opts: MSPathsOptions): Promise<PathResult> {
      const target =
        opts.targetLabel === undefined
          ? ""
          : `targetLabel: '${opts.targetLabel}', targetProperty: 'skey', `;
      const cypher =
        `CALL algo.MSpaths({sourceLabel: '${opts.sourceLabel}', sourceProperty: 'skey', ` +
        `sourceValues: ${quoteSkeys(opts.sourceSkeys, "source")}, ` +
        `${target}targetValues: ${quoteSkeys(opts.targetSkeys, "target")}, ` +
        `relTypes: [${opts.relTypes.map((t) => `'${t}'`).join(", ")}], ` +
        `relDirection: '${opts.relDirection}', maxLen: ${opts.maxLen}, ` +
        `pathCount: ${opts.pathCount}, pairwise: ${opts.pairwise ?? false}, ` +
        `resultLimit: ${opts.resultLimit}}) YIELD path RETURN path`;
      const t0 = performance.now();
      const res = await withSession((s) => s.run(cypher));
      const paths = res.records.map((r) => hydratePath(r.get("path") as Path));
      return {
        paths,
        queryMs: performance.now() - t0,
        truncated: paths.length >= opts.resultLimit,
      };
    },

    async close(): Promise<void> {
      await driver.close();
    },
  };
};

export type HydraClient = ReturnType<typeof connect>;
