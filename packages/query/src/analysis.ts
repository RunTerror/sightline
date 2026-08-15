import { type Sidecar, type NodeRecord } from "@sightline/core";
import { toBigInt, type HydraClient } from "@sightline/hydra-client";

/**
 * The remaining package-level analyses.
 *
 * Several of these are deliberately multi-round-trip. `WITH` is pass-through only in the
 * subset — it cannot alias, filter, or drop bindings — so a query that would normally be
 * one statement with an intermediate projection becomes two statements orchestrated
 * here. That is a division of labour rather than a workaround: the engine does bounded
 * traversal over integer ids, and everything set-shaped happens in application code.
 */

const ids = (rows: readonly { readonly id: unknown }[]): bigint[] =>
  rows.map((r) => toBigInt(r.id));

// --- vulnerabilities -------------------------------------------------------------

export type VulnerableVersion = {
  readonly version: string;
  readonly advisory: string;
  readonly title: string;
  readonly severity: string;
  readonly cvss: number;
};

/**
 * Advisories affecting the versions a repo actually resolved.
 *
 * Two round trips: the repo's resolved versions, then the advisories affecting each.
 * `IN` does not exist in the subset, so there is no way to ask about many versions in
 * one statement — the fan-out happens here.
 */
export const repoVulnerabilities = async (
  hydra: HydraClient,
  sidecar: Sidecar,
  repoId: bigint,
): Promise<{ vulnerabilities: VulnerableVersion[]; queryMs: number; versionsChecked: number }> => {
  const resolved = await hydra.run<{ id: unknown }>(
    "MATCH (r:Repo {id: $rid})-[:RESOLVES]->(v:Version) RETURN v.id AS id",
    { rid: repoId },
  );
  let queryMs = resolved.queryMs;
  const versionIds = ids(resolved.rows);

  const out: VulnerableVersion[] = [];
  for (const vid of versionIds) {
    const res = await hydra.run<{
      id: unknown;
      ghsa: unknown;
      title: unknown;
      severity: unknown;
      cvss: unknown;
    }>(
      "MATCH (a:Advisory)-[:AFFECTS]->(v:Version {id: $vid}) " +
        "RETURN a.id AS id, a.ghsa AS ghsa, a.title AS title, a.severity AS severity, a.cvss AS cvss",
      { vid },
    );
    queryMs += res.queryMs;
    for (const row of res.rows) {
      out.push({
        version: sidecar.byId(vid)?.label ?? `id:${vid.toString()}`,
        advisory: String(row.ghsa),
        title: String(row.title),
        severity: String(row.severity),
        cvss: Number(row.cvss),
      });
    }
  }

  const rank: Record<string, number> = { critical: 0, high: 1, moderate: 2, low: 3, unknown: 4 };
  out.sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9) || b.cvss - a.cvss);
  return { vulnerabilities: out, queryMs, versionsChecked: versionIds.length };
};

// --- attribution -----------------------------------------------------------------

export type SharedMaintainer = {
  readonly maintainer: string;
  readonly alsoPublishes: readonly string[];
  readonly packageCount: number;
};

/**
 * Which other packages share a maintainer with a compromised version.
 *
 * Explicitly two round trips, as the spec anticipated: the version's maintainers, then
 * each maintainer's other versions. `WITH` cannot carry an aliased intermediate, so this
 * cannot collapse into one statement.
 */
export const sharedMaintainers = async (
  hydra: HydraClient,
  sidecar: Sidecar,
  versionId: bigint,
  perMaintainerLimit = 200,
): Promise<{ shared: SharedMaintainer[]; queryMs: number }> => {
  const mnt = await hydra.run<{ id: unknown }>(
    "MATCH (v:Version {id: $vid})-[:PUBLISHED_BY]->(m:Maintainer) RETURN m.id AS id",
    { vid: versionId },
  );
  let queryMs = mnt.queryMs;

  const shared: SharedMaintainer[] = [];
  for (const mid of ids(mnt.rows)) {
    const others = await hydra.run<{ id: unknown }>(
      "MATCH (other:Version)-[:PUBLISHED_BY]->(m:Maintainer {id: $mid}) RETURN other.id AS id LIMIT $limit",
      { mid, limit: perMaintainerLimit },
    );
    queryMs += others.queryMs;

    // Collapse versions to package names — "also publishes 40 versions of lodash" is
    // noise; "also publishes lodash" is the signal.
    const packages = new Set<string>();
    for (const oid of ids(others.rows)) {
      const label = sidecar.byId(oid)?.label;
      if (label === undefined) continue;
      const at = label.lastIndexOf("@");
      packages.add(at > 0 ? label.slice(0, at) : label);
    }

    shared.push({
      maintainer: sidecar.byId(mid)?.label ?? `id:${mid.toString()}`,
      alsoPublishes: [...packages].sort(),
      packageCount: packages.size,
    });
  }

  shared.sort((a, b) => b.packageCount - a.packageCount);
  return { shared, queryMs };
};

// --- exposure window --------------------------------------------------------------

export type ExposedRepo = { readonly repo: string; readonly resolvedAt: number };

/** Repos whose lockfile pinned a bad version while it was live. */
export const exposureWindow = async (
  hydra: HydraClient,
  sidecar: Sidecar,
  versionId: bigint,
  from: number,
  to: number,
): Promise<{ repos: ExposedRepo[]; queryMs: number }> => {
  const res = await hydra.run<{ id: unknown; at: unknown }>(
    "MATCH (r:Repo)-[x:RESOLVES]->(v:Version {id: $vid}) " +
      "WHERE x.resolved_at > $from AND x.resolved_at < $to " +
      "RETURN r.id AS id, x.resolved_at AS at",
    { vid: versionId, from, to },
  );
  return {
    repos: res.rows.map((row) => ({
      repo: sidecar.byId(toBigInt(row.id))?.label ?? `id:${String(row.id)}`,
      resolvedAt: Number(toBigInt(row.at)),
    })),
    queryMs: res.queryMs,
  };
};

// --- typosquats -------------------------------------------------------------------

export type TyposquatCandidate = {
  readonly name: string;
  readonly distance: number;
  readonly kind: string;
  readonly dependents: number;
};

/**
 * Damerau–Levenshtein with an early bail once the best possible score exceeds `max`.
 * Runs entirely app-side: the engine has no `CONTAINS` and no edit-distance function.
 */
export const editDistance = (a: string, b: string, max = 2): number => {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const prev: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  let prevPrev: number[] = [];
  for (let i = 1; i <= a.length; i++) {
    const curr: number[] = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(
        (curr[j - 1] ?? 0) + 1,
        (prev[j] ?? 0) + 1,
        (prev[j - 1] ?? 0) + cost,
      );
      // Transposition — `lodahs` vs `lodash` is one operation, not two.
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, (prevPrev[j - 2] ?? 0) + 1);
      }
      curr.push(v);
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > max) return max + 1;
    prevPrev = prev.slice();
    prev.length = 0;
    prev.push(...curr);
  }
  return prev[b.length] ?? max + 1;
};

const HOMOGLYPHS: ReadonlyArray<readonly [RegExp, string]> = [
  [/1/g, "l"],
  [/0/g, "o"],
  [/5/g, "s"],
  [/rn/g, "m"],
];

const normaliseForCompare = (name: string): string => {
  let out = name.toLowerCase().replace(/[-_.]/g, "");
  for (const [pattern, replacement] of HOMOGLYPHS) out = out.replace(pattern, replacement);
  return out;
};

/**
 * Names close enough to the target to be plausible typosquats, ranked by how *unpopular*
 * they are — a low-dependent package one edit from a high-dependent one is the classic
 * signal.
 */
export const typosquatCandidates = async (
  hydra: HydraClient,
  sidecar: Sidecar,
  targetName: string,
  maxDistance = 2,
): Promise<{ candidates: TyposquatCandidate[]; scanned: number; queryMs: number }> => {
  const target = targetName.toLowerCase();
  const targetNorm = normaliseForCompare(target);
  const packages: NodeRecord[] = sidecar.allOfKind("pkg");

  const near: { record: NodeRecord; distance: number; kind: string }[] = [];
  for (const pkg of packages) {
    const name = pkg.label.toLowerCase();
    if (name === target) continue;
    const distance = editDistance(name, target, maxDistance);
    if (distance <= maxDistance) {
      near.push({ record: pkg, distance, kind: distance === 1 ? "one-edit" : "two-edit" });
      continue;
    }
    // Separator and homoglyph tricks survive normalisation even when raw distance does not.
    if (normaliseForCompare(name) === targetNorm) {
      near.push({ record: pkg, distance: 0, kind: "homoglyph-or-separator" });
    }
  }

  let queryMs = 0;
  const candidates: TyposquatCandidate[] = [];
  for (const n of near) {
    const res = await hydra.run<{ total: unknown }>(
      "MATCH (dep:Version)-[:DEPENDS_ON]->(v:Version)<-[:HAS_VERSION]-(p:Package {id: $pid}) RETURN count(*) AS total",
      { pid: n.record.id },
    ).catch(() => ({ rows: [{ total: 0 }], queryMs: 0 }));
    queryMs += res.queryMs;
    candidates.push({
      name: n.record.label,
      distance: n.distance,
      kind: n.kind,
      dependents: Number(res.rows[0]?.total ?? 0),
    });
  }

  candidates.sort((a, b) => a.dependents - b.dependents || a.distance - b.distance);
  return { candidates, scanned: packages.length, queryMs };
};

// --- stats -------------------------------------------------------------------------

export type GraphStats = {
  readonly nodes: Readonly<Record<string, number>>;
  readonly sidecar: Readonly<Record<string, number>>;
  readonly queryMs: number;
};

export const graphStats = async (
  hydra: HydraClient,
  sidecar: Sidecar,
): Promise<GraphStats> => {
  const labels = ["Package", "Version", "Maintainer", "Advisory", "Repo"] as const;
  const nodes: Record<string, number> = {};
  let queryMs = 0;
  for (const label of labels) {
    const res = await hydra.run<{ total: unknown }>(
      `MATCH (n:${label}) RETURN count(*) AS total`,
    );
    queryMs += res.queryMs;
    nodes[label] = Number(res.rows[0]?.total ?? 0);
  }
  return { nodes, sidecar: sidecar.counts(), queryMs };
};
