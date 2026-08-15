import { createHash } from "node:crypto";

/**
 * Identity layer.
 *
 * HydraDB node ids are non-negative integers — there are no string keys. Everything
 * Sightline models is naturally string-keyed (`lodash@4.17.21`,
 * `src/auth/session.ts#validateToken`), so we need a deterministic, reversible,
 * collision-detected mapping from those strings to integers.
 *
 * Deterministic matters more than it sounds: ingest is re-run constantly during
 * development, and re-running it must produce the same ids or `MERGE` would create
 * duplicates instead of updating in place.
 */

export type NodeKind =
  | "pkg"
  | "ver"
  | "mnt"
  | "adv"
  | "repo"
  | "file"
  | "sym"
  | "extsym";

export type NodeKey = `${NodeKind}:${string}`;

const SIGN_BIT_MASK = 0x7fff_ffff_ffff_ffffn;

/**
 * Deterministic non-negative 63-bit id for a canonical key.
 *
 * SHA-256 truncated to 63 bits, rather than the xxhash the build spec suggested.
 * At our scale (<10^6 nodes) hashing is nowhere near the bottleneck — ingest is
 * network-bound — so a built-in beats a native dependency that has to compile on
 * every machine that clones this repo.
 *
 * The sign bit is cleared because HydraDB ids must be non-negative. Day 0 confirmed
 * that ids this large survive the Bolt round trip byte-identically, so there is no
 * need to shrink into JavaScript's safe-integer range.
 */
export const nodeId = (key: NodeKey): bigint => {
  const digest = createHash("sha256").update(key, "utf8").digest();
  return digest.readBigUInt64BE(0) & SIGN_BIT_MASK;
};

/**
 * Deterministic id for a relationship. Every edge needs one so that re-ingest is
 * idempotent — without it, a second run would duplicate edges and silently inflate
 * every path count downstream.
 *
 * Multi-edges between the same pair with the same type are not modelled; where several
 * call sites exist they are folded, with the count kept as a property.
 */
export const relId = (type: string, src: bigint, dst: bigint): bigint => {
  const digest = createHash("sha256")
    .update(`${type}:${src.toString()}:${dst.toString()}`, "utf8")
    .digest();
  return digest.readBigUInt64BE(0) & SIGN_BIT_MASK;
};

/**
 * `algo.MSpaths` resolves source and target values as **strings only**, and rejects
 * list parameters — the values have to be interpolated into the query text as literals
 * (see docs/HYDRADB_NOTES.md §3). So every traversable node carries the decimal form of
 * its id as a plain string property, used solely as a resolution key.
 */
export const skey = (id: bigint): string => id.toString();

/**
 * Guards the interpolation above. Ids are our own hashes so they are always digits,
 * but this is the one place where a value reaches HydraDB as query text rather than as
 * a parameter, and that deserves an explicit check rather than an assumption.
 */
export const isSafeSkey = (value: string): boolean =>
  value.length > 0 && value.length <= 19 && /^[0-9]+$/.test(value);

// --- canonical key construction -------------------------------------------------
//
// Normalisation is applied before hashing, without exception. Two spellings of the
// same thing must produce the same id, or the graph fragments into near-duplicates.

/** npm package names are case-insensitive on new publishes. */
const normaliseName = (name: string): string => name.toLowerCase();

/** POSIX separators, no leading `./`, so the same file never hashes two ways. */
export const normalisePath = (path: string): string =>
  path.replace(/\\/g, "/").replace(/^\.\//, "");

export const pkgKey = (ecosystem: string, name: string): NodeKey =>
  `pkg:${ecosystem}/${normaliseName(name)}`;

/** Versions are used exactly as published — never coerced or re-formatted. */
export const verKey = (ecosystem: string, name: string, version: string): NodeKey =>
  `ver:${ecosystem}/${normaliseName(name)}@${version}`;

export const mntKey = (ecosystem: string, username: string): NodeKey =>
  `mnt:${ecosystem}/${normaliseName(username)}`;

export const advKey = (id: string): NodeKey => `adv:${id}`;

export const repoKey = (slug: string): NodeKey => `repo:${slug}`;

export const fileKey = (repoSlug: string, path: string): NodeKey =>
  `file:${repoSlug}:${normalisePath(path)}`;

export const symKey = (repoSlug: string, path: string, symbol: string): NodeKey =>
  `sym:${repoSlug}:${normalisePath(path)}#${symbol}`;

export const extSymKey = (
  ecosystem: string,
  name: string,
  version: string,
  symbol: string,
): NodeKey => `extsym:${ecosystem}/${normaliseName(name)}@${version}#${symbol}`;
