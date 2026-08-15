import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import pLimit from "p-limit";
import { mntKey, pkgKey, verKey, nodeId, relId, skey, type Sidecar, type NodeInput } from "@sightline/core";
import type { HydraClient } from "@sightline/hydra-client";

/**
 * Maintainer ingest.
 *
 * The one thing deps.dev does not carry, so the npm registry stays in the pipeline for
 * this alone. It feeds shared-maintainer attribution: when a package is compromised,
 * which other packages does the same person publish?
 *
 * The registry's abbreviated packument omits `maintainers`, so the full document is
 * required — 48 to 350 KB each. We cache only the extracted names rather than the
 * payload, which keeps re-runs instant without spending hundreds of megabytes of disk on
 * data we read once and discard.
 *
 * Known imprecision, stated in the README: the registry reports *current* maintainers,
 * not who published a particular version. `PUBLISHED_BY` therefore means "currently
 * maintains". That is the right signal for the attribution question, but it is not
 * publication history, and it should not be presented as though it were.
 */

export type MaintainerIngestOptions = {
  readonly packages: readonly string[];
  readonly versionsByPackage: ReadonlyMap<string, readonly { readonly name: string; readonly version: string }[]>;
  readonly sidecar: Sidecar;
  readonly hydra: HydraClient;
  readonly cacheDir?: string;
  readonly concurrency?: number;
  readonly onProgress?: (p: { stage: string; done: number; total: number }) => void;
};

export type MaintainerIngestResult = {
  readonly maintainers: number;
  readonly publishedByEdges: number;
  readonly packagesResolved: number;
  readonly packagesMissing: number;
  readonly totalMs: number;
};

const ECOSYSTEM = "npm";

export const ingestMaintainers = async (
  opts: MaintainerIngestOptions,
): Promise<MaintainerIngestResult> => {
  const started = performance.now();
  const cacheDir = opts.cacheDir ?? ".cache/npm-maintainers";
  mkdirSync(cacheDir, { recursive: true });
  const limit = pLimit(opts.concurrency ?? 10);

  const cachePath = (name: string): string =>
    join(cacheDir, `${createHash("sha256").update(name).digest("hex")}.json`);

  /** Returns maintainer usernames for a package, caching only the extracted list. */
  const maintainersFor = async (name: string): Promise<string[] | undefined> => {
    const path = cachePath(name);
    if (existsSync(path)) {
      const raw = readFileSync(path, "utf8");
      return raw === "null" ? undefined : (JSON.parse(raw) as string[]);
    }
    return limit(async () => {
      if (existsSync(path)) {
        const raw = readFileSync(path, "utf8");
        return raw === "null" ? undefined : (JSON.parse(raw) as string[]);
      }
      const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, {
        headers: { accept: "application/json" },
      });
      if (!res.ok) {
        writeFileSync(path, "null");
        return undefined;
      }
      const body = (await res.json()) as { maintainers?: { name?: string }[] };
      const names = (body.maintainers ?? [])
        .map((m) => m.name)
        .filter((n): n is string => typeof n === "string" && n.length > 0);
      writeFileSync(path, JSON.stringify(names));
      return names;
    });
  };

  const byPackage = new Map<string, string[]>();
  let done = 0;
  let missing = 0;

  await Promise.all(
    opts.packages.map(async (name) => {
      const names = await maintainersFor(name);
      done++;
      if (done % 100 === 0 || done === opts.packages.length) {
        opts.onProgress?.({ stage: "registry", done, total: opts.packages.length });
      }
      if (names === undefined || names.length === 0) {
        missing++;
        return;
      }
      byPackage.set(name, names);
    }),
  );

  const allMaintainers = new Set<string>();
  for (const names of byPackage.values()) for (const n of names) allMaintainers.add(n);

  if (allMaintainers.size === 0) {
    return {
      maintainers: 0,
      publishedByEdges: 0,
      packagesResolved: 0,
      packagesMissing: missing,
      totalMs: performance.now() - started,
    };
  }

  const identities: NodeInput[] = [...allMaintainers].map((username) => ({
    key: mntKey(ECOSYSTEM, username),
    kind: "mnt",
    label: username,
  }));
  opts.sidecar.registerMany(identities);

  const maintainerRows = [...allMaintainers].map((username) => {
    const id = nodeId(mntKey(ECOSYSTEM, username));
    return { vertex: id, username, ecosystem: ECOSYSTEM, skey: skey(id) };
  });
  await opts.hydra.upsertVertices(
    "Maintainer",
    "n.username = row.username, n.ecosystem = row.ecosystem, n.skey = row.skey",
    maintainerRows,
  );
  opts.onProgress?.({ stage: "write:maintainers", done: maintainerRows.length, total: maintainerRows.length });

  // PUBLISHED_BY is (Version)->(Maintainer): the schema attaches maintainers to
  // versions, so a package's current maintainers fan out across all of its versions.
  const seen = new Set<string>();
  const edgeRows: { src: bigint; dst: bigint; rel_id: bigint; n: number }[] = [];
  for (const [pkgName, usernames] of byPackage) {
    const versions = opts.versionsByPackage.get(pkgName) ?? [];
    for (const v of versions) {
      const vid = nodeId(verKey(ECOSYSTEM, v.name, v.version));
      for (const username of usernames) {
        const mid = nodeId(mntKey(ECOSYSTEM, username));
        const rid = relId("PUBLISHED_BY", vid, mid);
        const dedupe = rid.toString();
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        edgeRows.push({ src: vid, dst: mid, rel_id: rid, n: 1 });
      }
    }
  }
  await opts.hydra.upsertEdges("PUBLISHED_BY", "Version", "Maintainer", "r.n = row.n", edgeRows);
  opts.onProgress?.({ stage: "write:published_by", done: edgeRows.length, total: edgeRows.length });

  // Also link Package -> Maintainer directly? Not modelled: the schema routes
  // attribution through versions, and a second path would make counts ambiguous.

  return {
    maintainers: maintainerRows.length,
    publishedByEdges: edgeRows.length,
    packagesResolved: byPackage.size,
    packagesMissing: missing,
    totalMs: performance.now() - started,
  };
};
