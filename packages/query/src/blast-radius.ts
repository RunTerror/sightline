import { nodeId, verKey, type Sidecar } from "@sightline/core";
import type { HydraClient } from "@sightline/hydra-client";

/**
 * Blast radius — reverse transitive closure from a compromised version.
 *
 * A plain `MATCH` cannot express this: variable-length patterns require a fixed
 * *source*, so binding the target is rejected. Walking incoming `DEPENDS_ON` edges from
 * the compromised version answers the same question and returns whole chains rather than
 * a bare set of endpoints — which is what lets the UI show *how* something is exposed,
 * not just that it is.
 */

export type ExposedPackage = {
  readonly id: string;
  readonly label: string;
  /** Shortest hop count from this dependent down to the compromised version. */
  readonly depth: number;
  /** One concrete chain, nearest dependent first. */
  readonly chain: readonly string[];
};

export type BlastRadius = {
  readonly target: string;
  readonly depth: number;
  readonly dependents: readonly ExposedPackage[];
  /** Distinct dependents per hop distance — drives the depth histogram. */
  readonly depthHistogram: Readonly<Record<number, number>>;
  readonly pathCount: number;
  readonly truncated: boolean;
  readonly queryMs: number;
};

export type BlastRadiusOptions = {
  readonly hydra: HydraClient;
  readonly sidecar: Sidecar;
  readonly versionId: bigint;
  readonly depth?: number;
  readonly pathCount?: number;
  readonly limit?: number;
};

export const blastRadius = async (opts: BlastRadiusOptions): Promise<BlastRadius> => {
  const depth = opts.depth ?? 6;
  const pathCount = opts.pathCount ?? 5000;

  const result = await opts.hydra.ssPaths({
    sourceId: opts.versionId,
    relTypes: ["DEPENDS_ON"],
    relDirection: "incoming",
    maxLen: depth,
    pathCount,
  });

  // Paths grow combinatorially with depth while the exposed set does not, so the
  // headline number is distinct dependents. Reporting path count instead would make the
  // figure jump when only the depth slider moved.
  const best = new Map<string, ExposedPackage>();
  const histogram: Record<number, number> = {};

  for (const path of result.paths) {
    const endId = path.end.id.toString();
    const existing = best.get(endId);
    if (existing !== undefined && existing.depth <= path.length) continue;

    const chain = path.steps
      .map((s) => opts.sidecar.byId(s.id)?.label ?? `id:${s.id.toString()}`)
      .reverse();

    best.set(endId, {
      id: endId,
      label: opts.sidecar.byId(path.end.id)?.label ?? `id:${endId}`,
      depth: path.length,
      chain,
    });
  }

  for (const dep of best.values()) {
    histogram[dep.depth] = (histogram[dep.depth] ?? 0) + 1;
  }

  const sorted = [...best.values()].sort(
    (a, b) => a.depth - b.depth || a.label.localeCompare(b.label),
  );

  return {
    target: opts.sidecar.byId(opts.versionId)?.label ?? `id:${opts.versionId.toString()}`,
    depth,
    dependents: opts.limit === undefined ? sorted : sorted.slice(0, opts.limit),
    depthHistogram: histogram,
    pathCount: result.paths.length,
    truncated: result.truncated,
    queryMs: result.queryMs,
  };
};

/** Direct dependents only — a single hop, so no path procedure is needed. */
export const directDependentCount = async (
  hydra: HydraClient,
  versionId: bigint,
): Promise<{ count: number; queryMs: number }> => {
  const res = await hydra.run<{ total: unknown }>(
    "MATCH (dep:Version)-[:DEPENDS_ON]->(v:Version {id: $vid}) RETURN count(*) AS total",
    { vid: versionId },
  );
  return { count: Number(res.rows[0]?.total ?? 0), queryMs: res.queryMs };
};

/** Resolve `name@version` to its graph id without touching HydraDB. */
export const resolveVersion = (
  sidecar: Sidecar,
  name: string,
  version: string,
): bigint | undefined => {
  const key = verKey("npm", name, version);
  return sidecar.byKey(key) === undefined ? undefined : nodeId(key);
};
