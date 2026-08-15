import { openSidecar } from "@sightline/core";
import { connect } from "@sightline/hydra-client";
import { createDepsDevClient } from "./depsdev.ts";
import { ingestAdvisories } from "./advisory.ts";
import { ingestMaintainers } from "./maintainer.ts";

/**
 * Enrich the existing graph with advisories and maintainers.
 *
 *   node packages/ingest-npm/src/enrich-cli.ts [--skip-maintainers]
 *
 * Operates on whatever versions are already registered, so it is re-runnable and
 * independent of which lockfiles were ingested.
 */

const skipMaintainers = process.argv.includes("--skip-maintainers");

const sidecar = openSidecar();
const hydra = connect();
const depsdev = createDepsDevClient();

/** `ver:npm/@scope/name@1.2.3` -> `{ name: "@scope/name", version: "1.2.3" }` */
const parseVersionKey = (key: string): { name: string; version: string } | undefined => {
  const prefix = "ver:npm/";
  if (!key.startsWith(prefix)) return undefined;
  const body = key.slice(prefix.length);
  const at = body.lastIndexOf("@");
  if (at <= 0) return undefined;
  return { name: body.slice(0, at), version: body.slice(at + 1) };
};

const versions = sidecar
  .allOfKind("ver")
  .map((r) => parseVersionKey(r.key))
  .filter((v): v is { name: string; version: string } => v !== undefined);

console.log(`graph holds ${versions.length} versions\n`);

let lastStage = "";
const progress = (p: { stage: string; done: number; total: number }): void => {
  if (p.stage !== lastStage) {
    lastStage = p.stage;
    console.log(`  ${p.stage}`);
  }
};

console.log("=== advisories ===");
const adv = await ingestAdvisories({ versions, sidecar, hydra, depsdev, onProgress: progress });
console.log(`  advisories        ${adv.advisories}`);
console.log(`  AFFECTS edges     ${adv.affectsEdges}`);
console.log(`  vulnerable vers   ${adv.vulnerableVersions}`);
console.log(`  time              ${(adv.totalMs / 1000).toFixed(1)}s`);

if (!skipMaintainers) {
  const versionsByPackage = new Map<string, { name: string; version: string }[]>();
  for (const v of versions) {
    const list = versionsByPackage.get(v.name);
    if (list === undefined) versionsByPackage.set(v.name, [v]);
    else list.push(v);
  }

  console.log("\n=== maintainers ===");
  lastStage = "";
  const mnt = await ingestMaintainers({
    packages: [...versionsByPackage.keys()],
    versionsByPackage,
    sidecar,
    hydra,
    onProgress: progress,
  });
  console.log(`  maintainers       ${mnt.maintainers}`);
  console.log(`  PUBLISHED_BY      ${mnt.publishedByEdges}`);
  console.log(`  packages resolved ${mnt.packagesResolved} (${mnt.packagesMissing} missing)`);
  console.log(`  time              ${(mnt.totalMs / 1000).toFixed(1)}s`);
}

console.log(`\nsidecar: ${JSON.stringify(sidecar.counts())}`);
await hydra.close();
sidecar.close();
