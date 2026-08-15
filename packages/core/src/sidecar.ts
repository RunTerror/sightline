import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { nodeId, type NodeKey, type NodeKind } from "./id.ts";

/**
 * The sidecar store.
 *
 * The open-source HydraDB engine has no text or vector index, so it cannot be handed a
 * name and asked for matching nodes — a query must already know the integer id to start
 * from. This store is the other half of that arrangement, and it exists for three
 * reasons:
 *
 *  1. **Reverse lookup.** HydraDB returns integer ids; a person needs `lodash@4.17.21`.
 *     Every query result passes back through here on the way to the UI.
 *  2. **Collision detection.** Two different keys hashing to one id would silently
 *     corrupt the graph, merging unrelated nodes. It must fail loudly instead.
 *  3. **Resolution.** Name search, prefix search, and edit-distance for typosquats all
 *     run here, because the engine cannot express them.
 *
 * Keeping display strings here and out of the traversal path is deliberate: HydraDB
 * traverses integer ids, and this store resolves identity. That split is what keeps
 * traversal fast.
 *
 * Uses Node's built-in SQLite rather than a native module, so a fresh clone needs no
 * compiler. Reads are configured for BigInt because our ids are 63-bit and exceed
 * JavaScript's safe integer range — without it, reads throw.
 */

export type NodeRecord = {
  readonly id: bigint;
  readonly key: NodeKey;
  readonly kind: NodeKind;
  readonly label: string;
};

export type NodeInput = {
  readonly key: NodeKey;
  readonly kind: NodeKind;
  /** Human-readable display form, e.g. `lodash@4.17.21`. */
  readonly label: string;
};

/**
 * Thrown when two distinct keys produce the same id. At 63 bits and fewer than 10^6
 * nodes this is vanishingly unlikely, but "unlikely" is not "impossible", and silent
 * corruption here is unrecoverable — every downstream path would be wrong with no
 * symptom. Abort the ingest instead.
 */
export class HashCollisionError extends Error {
  // Declared as fields and assigned in the body: constructor parameter properties are
  // TypeScript-only syntax that cannot be erased, so Node's type stripping rejects them.
  readonly id: bigint;
  readonly existingKey: string;
  readonly incomingKey: string;

  constructor(id: bigint, existingKey: string, incomingKey: string) {
    super(
      `Hash collision on id ${id.toString()}: ` +
        `existing key ${JSON.stringify(existingKey)} vs incoming ${JSON.stringify(incomingKey)}. ` +
        `Ingest aborted — continuing would merge two unrelated nodes.`,
    );
    this.name = "HashCollisionError";
    this.id = id;
    this.existingKey = existingKey;
    this.incomingKey = incomingKey;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS node (
  id       INTEGER PRIMARY KEY,
  key      TEXT NOT NULL UNIQUE,
  kind     TEXT NOT NULL,
  label    TEXT NOT NULL,
  created  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS node_kind_label ON node(kind, label);
CREATE INDEX IF NOT EXISTS node_label      ON node(label);

CREATE TABLE IF NOT EXISTS ingest_checkpoint (
  scope    TEXT PRIMARY KEY,
  cursor   TEXT NOT NULL,
  updated  INTEGER NOT NULL
);
`;

export type Sidecar = ReturnType<typeof openSidecar>;

export const openSidecar = (path = ".sightline/sidecar.db") => {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);

  // WAL keeps reads from blocking the write-heavy ingest.
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec(SCHEMA);

  const insert = db.prepare(
    "INSERT INTO node (id, key, kind, label, created) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
  );
  const keyForId = db.prepare("SELECT key FROM node WHERE id = ?");
  const byIdStmt = db.prepare("SELECT id, key, kind, label FROM node WHERE id = ?");
  const byKeyStmt = db.prepare("SELECT id, key, kind, label FROM node WHERE key = ?");
  const prefixStmt = db.prepare(
    "SELECT id, key, kind, label FROM node WHERE kind = ? AND label LIKE ? ORDER BY length(label), label LIMIT ?",
  );
  const kindStmt = db.prepare("SELECT id, key, kind, label FROM node WHERE kind = ?");
  const countStmt = db.prepare("SELECT kind, count(*) AS n FROM node GROUP BY kind");

  // Ids are 63-bit, so every statement that returns one must read BigInts or throw.
  for (const s of [byIdStmt, byKeyStmt, prefixStmt, kindStmt, keyForId]) {
    s.setReadBigInts(true);
  }

  const toRecord = (row: Record<string, unknown>): NodeRecord => ({
    id: row["id"] as bigint,
    key: row["key"] as NodeKey,
    kind: row["kind"] as NodeKind,
    label: row["label"] as string,
  });

  /**
   * Register one node, returning its id. Idempotent: re-registering the same key is a
   * no-op, which is what makes ingest re-runnable.
   */
  const register = (input: NodeInput): bigint => {
    const id = nodeId(input.key);
    const res = insert.run(id, input.key, input.kind, input.label, Date.now());
    if (res.changes === 0) {
      const existing = keyForId.get(id) as { key: string } | undefined;
      if (existing !== undefined && existing.key !== input.key) {
        throw new HashCollisionError(id, existing.key, input.key);
      }
    }
    return id;
  };

  return {
    /** Register many nodes in one transaction. Returns ids in input order. */
    registerMany(inputs: readonly NodeInput[]): bigint[] {
      db.exec("BEGIN");
      try {
        const ids = inputs.map(register);
        db.exec("COMMIT");
        return ids;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },

    register,

    byId(id: bigint): NodeRecord | undefined {
      const row = byIdStmt.get(id) as Record<string, unknown> | undefined;
      return row === undefined ? undefined : toRecord(row);
    },

    byKey(key: NodeKey): NodeRecord | undefined {
      const row = byKeyStmt.get(key) as Record<string, unknown> | undefined;
      return row === undefined ? undefined : toRecord(row);
    },

    /**
     * Hydrate a batch of ids to records. Every HydraDB result passes through this —
     * the graph speaks integers, the UI speaks names.
     */
    hydrate(ids: readonly bigint[]): Map<bigint, NodeRecord> {
      const out = new Map<bigint, NodeRecord>();
      for (const id of ids) {
        const rec = this.byId(id);
        if (rec !== undefined) out.set(id, rec);
      }
      return out;
    },

    /** Prefix search for the UI. The engine cannot do this; SQLite can. */
    searchPrefix(kind: NodeKind, prefix: string, limit = 50): NodeRecord[] {
      const escaped = prefix.replace(/[%_\\]/g, (c) => `\\${c}`);
      const rows = prefixStmt.all(kind, `${escaped}%`, limit) as Record<string, unknown>[];
      return rows.map(toRecord);
    },

    /** Every node of a kind — backs typosquat edit-distance scanning. */
    allOfKind(kind: NodeKind): NodeRecord[] {
      return (kindStmt.all(kind) as Record<string, unknown>[]).map(toRecord);
    },

    counts(): Record<string, number> {
      const rows = countStmt.all() as { kind: string; n: number }[];
      return Object.fromEntries(rows.map((r) => [r.kind, Number(r.n)]));
    },

    getCheckpoint(scope: string): string | undefined {
      const row = db.prepare("SELECT cursor FROM ingest_checkpoint WHERE scope = ?").get(scope) as
        | { cursor: string }
        | undefined;
      return row?.cursor;
    },

    setCheckpoint(scope: string, cursor: string): void {
      db.prepare(
        "INSERT INTO ingest_checkpoint (scope, cursor, updated) VALUES (?, ?, ?) " +
          "ON CONFLICT(scope) DO UPDATE SET cursor = excluded.cursor, updated = excluded.updated",
      ).run(scope, cursor, Date.now());
    },

    close(): void {
      db.close();
    },
  };
};
