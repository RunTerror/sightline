import {
  pkgKey,
  verKey,
  repoKey,
  nodeId,
  relId,
  skey,
  type Sidecar,
  type NodeInput,
} from "@sightline/core";
import type { HydraClient } from "@sightline/hydra-client";
import { parseLockfile, type Seed } from "./lockfile.ts";
import type { DepsDevClient, VersionInfo } from "./depsdev.ts";

/**
 * Ecosystem ingest.
 *
 * Seeds come from a lockfile, which is exact — it records what actually installed.
 * Their transitive closures come from deps.dev, already resolved. We union those
 * subgraphs, register every node in the sidecar to get its integer id, then write
 * vertices before edges, because an edge write requires both endpoints to already exist.
 *
 * Everything is `MERGE`-based, so re-running is a no-op rather than a duplicate. That
 * matters more than it sounds: duplicate edges would silently inflate every path count
 * the product reports.
 */

export type IngestProgress = {
  readonly stage: string;
  readonly done: number;
  readonly total: number;
  readonly detail?: string;
};

export type IngestOptions = {
  readonly lockfilePath: string;
  readonly repoSlug: string;
  readonly sidecar: Sidecar;
  readonly hydra: HydraClient;
  readonly depsdev: DepsDevClient;
  readonly onProgress?: (p: IngestProgress) => void;
  /** Cap the number of seeds expanded, for quick iteration. */
  readonly maxSeeds?: number;
};

export type IngestResult = {
  readonly repoSlug: string;
  readonly seeds: number;
  readonly packages: number;
  readonly versions: number;
  readonly dependsOnEdges: number;
  readonly resolvesEdges: number;
  readonly advisoryRefs: number;
  readonly unresolvedSeeds: number;
  readonly writeMs: number;
  readonly totalMs: number;
};

type VersionRow = {
  readonly name: string;
  readonly version: string;
  readonly id: bigint;
  info?: VersionInfo | undefined;
};

const ECOSYSTEM = "npm";

/** deps.dev reports NPM; our canonical keys use lowercase npm. */
const versionMapKey = (name: string, version: string): string =>
  `${name.toLowerCase()}@${version}`;

export const ingestLockfile = async (opts: IngestOptions): Promise<IngestResult> => {
  const started = performance.now();
  const report = (p: IngestProgress): void => opts.onProgress?.(p);

  // --- 1. seeds ---------------------------------------------------------------
  const allSeeds = parseLockfile(opts.lockfilePath);
  const seeds: Seed[] =
    opts.maxSeeds === undefined ? allSeeds : allSeeds.slice(0, opts.maxSeeds);
  report({ stage: "lockfile", done: seeds.length, total: seeds.length });

  // --- 2. expand each seed into its resolved transitive graph -------------------
  const versions = new Map<string, { name: string; version: string }>();
  const edges = new Map<string, { from: string; to: string; range: string }>();
  let unresolvedSeeds = 0;
  let expanded = 0;

  await Promise.all(
    seeds.map(async (seed) => {
      // Seeds are exact, so they belong in the graph whether or not deps.dev knows them.
      versions.set(versionMapKey(seed.name, seed.version), {
        name: seed.name,
        version: seed.version,
      });

      const graph = await opts.depsdev.dependencies(seed.name, seed.version);
      expanded++;
      report({
        stage: "expand",
        done: expanded,
        total: seeds.length,
        detail: `${seed.name}@${seed.version}`,
      });
      if (graph === undefined) {
        unresolvedSeeds++;
        return;
      }

      for (const node of graph.nodes) {
        const k = versionMapKey(node.versionKey.name, node.versionKey.version);
        if (!versions.has(k)) {
          versions.set(k, { name: node.versionKey.name, version: node.versionKey.version });
        }
      }
      for (const edge of graph.edges) {
        const from = graph.nodes[edge.fromNode];
        const to = graph.nodes[edge.toNode];
        if (from === undefined || to === undefined) continue;
        const fromKey = versionMapKey(from.versionKey.name, from.versionKey.version);
        const toKey = versionMapKey(to.versionKey.name, to.versionKey.version);
        if (fromKey === toKey) continue;
        const ek = `${fromKey}->${toKey}`;
        if (!edges.has(ek)) {
          edges.set(ek, { from: fromKey, to: toKey, range: edge.requirement ?? "" });
        }
      }
    }),
  );

  // --- 3. per-version metadata --------------------------------------------------
  const rows = new Map<string, VersionRow>();
  for (const [k, v] of versions) {
    rows.set(k, { name: v.name, version: v.version, id: nodeId(verKey(ECOSYSTEM, v.name, v.version)) });
  }

  let metaDone = 0;
  let advisoryRefs = 0;
  await Promise.all(
    [...rows.entries()].map(async ([k, row]) => {
      const info = await opts.depsdev.version(row.name, row.version);
      metaDone++;
      if (metaDone % 50 === 0 || metaDone === rows.size) {
        report({ stage: "metadata", done: metaDone, total: rows.size });
      }
      if (info !== undefined) {
        rows.set(k, { ...row, info });
        advisoryRefs += info.advisoryKeys?.length ?? 0;
      }
    }),
  );

  // --- 4. register identities in the sidecar ------------------------------------
  // Done before any write: HydraDB stores integer ids, and this is what maps them back
  // to names. It also detects hash collisions, which would otherwise merge two packages.
  const packages = new Map<string, { name: string }>();
  for (const row of rows.values()) {
    const lower = row.name.toLowerCase();
    if (!packages.has(lower)) packages.set(lower, { name: row.name });
  }

  const identities: NodeInput[] = [
    ...[...packages.values()].map(
      (p): NodeInput => ({ key: pkgKey(ECOSYSTEM, p.name), kind: "pkg", label: p.name }),
    ),
    ...[...rows.values()].map(
      (r): NodeInput => ({
        key: verKey(ECOSYSTEM, r.name, r.version),
        kind: "ver",
        label: `${r.name}@${r.version}`,
      }),
    ),
    { key: repoKey(opts.repoSlug), kind: "repo", label: opts.repoSlug },
  ];
  opts.sidecar.registerMany(identities);
  report({ stage: "identities", done: identities.length, total: identities.length });

  // --- 5. write to HydraDB ------------------------------------------------------
  // Order is load-bearing: an edge write MATCHes both endpoints, so every vertex it
  // references must already exist.
  const writeStart = performance.now();

  const packageRows = [...packages.values()].map((p) => {
    const id = nodeId(pkgKey(ECOSYSTEM, p.name));
    return { vertex: id, name: p.name.toLowerCase(), ecosystem: ECOSYSTEM, skey: skey(id) };
  });
  await opts.hydra.upsertVertices(
    "Package",
    "n.name = row.name, n.ecosystem = row.ecosystem, n.skey = row.skey",
    packageRows,
  );
  report({ stage: "write:packages", done: packageRows.length, total: packageRows.length });

  const versionRows = [...rows.values()].map((r) => ({
    vertex: r.id,
    name: r.name.toLowerCase(),
    version: r.version,
    skey: skey(r.id),
    published_at: r.info?.publishedAt === undefined ? 0 : Date.parse(r.info.publishedAt),
    deprecated: r.info?.isDeprecated ?? false,
  }));
  await opts.hydra.upsertVertices(
    "Version",
    "n.name = row.name, n.version = row.version, n.skey = row.skey, " +
      "n.published_at = row.published_at, n.deprecated = row.deprecated",
    versionRows,
  );
  report({ stage: "write:versions", done: versionRows.length, total: versionRows.length });

  const repoId = nodeId(repoKey(opts.repoSlug));
  await opts.hydra.upsertVertices("Repo", "n.slug = row.slug, n.skey = row.skey, n.analyzed_at = row.analyzed_at", [
    { vertex: repoId, slug: opts.repoSlug, skey: skey(repoId), analyzed_at: Date.now() },
  ]);

  const hasVersionRows = [...rows.values()].map((r) => {
    const pid = nodeId(pkgKey(ECOSYSTEM, r.name));
    return { src: pid, dst: r.id, rel_id: relId("HAS_VERSION", pid, r.id), placeholder: 1 };
  });
  await opts.hydra.upsertEdges("HAS_VERSION", "Package", "Version", "r.n = row.placeholder", hasVersionRows);
  report({ stage: "write:has_version", done: hasVersionRows.length, total: hasVersionRows.length });

  const dependsRows = [...edges.values()].flatMap((e) => {
    const from = rows.get(e.from);
    const to = rows.get(e.to);
    if (from === undefined || to === undefined) return [];
    return [
      {
        src: from.id,
        dst: to.id,
        rel_id: relId("DEPENDS_ON", from.id, to.id),
        dep_type: "prod",
        range: e.range,
      },
    ];
  });
  await opts.hydra.upsertEdges(
    "DEPENDS_ON",
    "Version",
    "Version",
    "r.dep_type = row.dep_type, r.range = row.range",
    dependsRows,
  );
  report({ stage: "write:depends_on", done: dependsRows.length, total: dependsRows.length });

  // RESOLVES records what this repo's lockfile actually pinned, with a timestamp —
  // it is what makes the exposure-window query answerable.
  const resolvedAt = Date.now();
  const resolvesRows = seeds.flatMap((s) => {
    const row = rows.get(versionMapKey(s.name, s.version));
    if (row === undefined) return [];
    return [
      {
        src: repoId,
        dst: row.id,
        rel_id: relId("RESOLVES", repoId, row.id),
        resolved_at: resolvedAt,
        direct: s.direct,
      },
    ];
  });
  await opts.hydra.upsertEdges(
    "RESOLVES",
    "Repo",
    "Version",
    "r.resolved_at = row.resolved_at, r.direct = row.direct",
    resolvesRows,
  );
  report({ stage: "write:resolves", done: resolvesRows.length, total: resolvesRows.length });

  const writeMs = performance.now() - writeStart;
  opts.sidecar.setCheckpoint(`npm:${opts.repoSlug}`, new Date().toISOString());

  return {
    repoSlug: opts.repoSlug,
    seeds: seeds.length,
    packages: packageRows.length,
    versions: versionRows.length,
    dependsOnEdges: dependsRows.length,
    resolvesEdges: resolvesRows.length,
    advisoryRefs,
    unresolvedSeeds,
    writeMs,
    totalMs: performance.now() - started,
  };
};
