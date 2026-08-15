import { advKey, verKey, nodeId, relId, skey, type Sidecar, type NodeInput } from "@sightline/core";
import type { HydraClient } from "@sightline/hydra-client";
import { asFloat } from "@sightline/hydra-client";
import type { DepsDevClient } from "./depsdev.ts";

/**
 * Advisory ingest.
 *
 * The build spec plans an OSV `querybatch` pass. It turned out to be unnecessary:
 * deps.dev returns `advisoryKeys` on every version record, which is exactly the
 * `AFFECTS` relationship already materialised per version.
 *
 * That materialisation is the important part. The Cypher subset cannot evaluate a
 * version range at query time, so affected ranges have to be expanded into concrete
 * per-version edges during ingest. deps.dev did that expansion upstream, so we write the
 * edges directly and never parse a range.
 */

export type AdvisoryIngestOptions = {
  readonly versions: readonly { readonly name: string; readonly version: string }[];
  readonly sidecar: Sidecar;
  readonly hydra: HydraClient;
  readonly depsdev: DepsDevClient;
  readonly onProgress?: (p: { stage: string; done: number; total: number }) => void;
};

export type AdvisoryIngestResult = {
  readonly advisories: number;
  readonly affectsEdges: number;
  readonly vulnerableVersions: number;
  readonly totalMs: number;
};

/**
 * CVSS v3 score to the severity bucket the schema stores.
 *
 * Stored as a string rather than compared numerically at query time: `WHERE` supports
 * comparison operators, but bucketing on read would mean repeating the thresholds in
 * every query, and the subset has no CASE expression to centralise them.
 */
export const severityFromCvss = (score: number | undefined): string => {
  if (score === undefined || score <= 0) return "unknown";
  if (score < 4) return "low";
  if (score < 7) return "moderate";
  if (score < 9) return "high";
  return "critical";
};

const ECOSYSTEM = "npm";

export const ingestAdvisories = async (
  opts: AdvisoryIngestOptions,
): Promise<AdvisoryIngestResult> => {
  const started = performance.now();
  const report = (stage: string, done: number, total: number): void =>
    opts.onProgress?.({ stage, done, total });

  // --- 1. collect advisory ids per version -------------------------------------
  // These come from the same cached records Day 1 already fetched, so this stage is
  // usually pure disk reads.
  const advisoryToVersions = new Map<string, { name: string; version: string }[]>();
  let scanned = 0;

  await Promise.all(
    opts.versions.map(async (v) => {
      const info = await opts.depsdev.version(v.name, v.version);
      scanned++;
      if (scanned % 200 === 0 || scanned === opts.versions.length) {
        report("scan", scanned, opts.versions.length);
      }
      for (const key of info?.advisoryKeys ?? []) {
        const list = advisoryToVersions.get(key.id);
        if (list === undefined) advisoryToVersions.set(key.id, [v]);
        else list.push(v);
      }
    }),
  );

  if (advisoryToVersions.size === 0) {
    return { advisories: 0, affectsEdges: 0, vulnerableVersions: 0, totalMs: performance.now() - started };
  }

  // --- 2. fetch each distinct advisory once ------------------------------------
  const details = new Map<
    string,
    { title: string; cvss: number; severity: string; aliases: string }
  >();
  let fetched = 0;

  await Promise.all(
    [...advisoryToVersions.keys()].map(async (id) => {
      const adv = await opts.depsdev.advisory(id);
      fetched++;
      report("advisories", fetched, advisoryToVersions.size);
      const score = adv?.cvss3Score ?? 0;
      details.set(id, {
        title: adv?.title ?? id,
        cvss: score,
        severity: severityFromCvss(adv?.cvss3Score),
        // No list properties in the subset, so aliases are flattened to a string.
        // Modelling them as nodes would cost an ingest stage for data nothing traverses.
        aliases: (adv?.aliases ?? []).join(","),
      });
    }),
  );

  // --- 3. register identities ---------------------------------------------------
  const identities: NodeInput[] = [...advisoryToVersions.keys()].map((id) => ({
    key: advKey(id),
    kind: "adv",
    label: id,
  }));
  opts.sidecar.registerMany(identities);

  // --- 4. write ------------------------------------------------------------------
  const advisoryRows = [...advisoryToVersions.keys()].map((id) => {
    const vid = nodeId(advKey(id));
    const d = details.get(id);
    return {
      vertex: vid,
      ghsa: id,
      skey: skey(vid),
      title: d?.title ?? id,
      severity: d?.severity ?? "unknown",
      // Explicitly a float: an integral CVSS like 8.0 would otherwise coerce to an int.
      cvss: asFloat(d?.cvss ?? 0),
      aliases: d?.aliases ?? "",
    };
  });
  await opts.hydra.upsertVertices(
    "Advisory",
    "n.ghsa = row.ghsa, n.skey = row.skey, n.title = row.title, " +
      "n.severity = row.severity, n.cvss = row.cvss, n.aliases = row.aliases",
    advisoryRows,
  );
  report("write:advisories", advisoryRows.length, advisoryRows.length);

  const vulnerableVersions = new Set<string>();
  const affectsRows = [...advisoryToVersions.entries()].flatMap(([id, versions]) => {
    const aid = nodeId(advKey(id));
    return versions.map((v) => {
      const vid = nodeId(verKey(ECOSYSTEM, v.name, v.version));
      vulnerableVersions.add(`${v.name}@${v.version}`);
      return {
        src: aid,
        dst: vid,
        rel_id: relId("AFFECTS", aid, vid),
        introduced_at: 0,
        fixed_at: 0,
      };
    });
  });
  await opts.hydra.upsertEdges(
    "AFFECTS",
    "Advisory",
    "Version",
    "r.introduced_at = row.introduced_at, r.fixed_at = row.fixed_at",
    affectsRows,
  );
  report("write:affects", affectsRows.length, affectsRows.length);

  return {
    advisories: advisoryRows.length,
    affectsEdges: affectsRows.length,
    vulnerableVersions: vulnerableVersions.size,
    totalMs: performance.now() - started,
  };
};
