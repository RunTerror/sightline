import { openSidecar } from "@sightline/core";
import { connect } from "@sightline/hydra-client";
import { createDepsDevClient } from "./depsdev.ts";
import { ingestLockfile } from "./ingest.ts";

/**
 * Ingest a lockfile into the graph.
 *
 *   node packages/ingest-npm/src/cli.ts <lockfile> <repo-slug> [--max-seeds N]
 */

const args = process.argv.slice(2);
const lockfilePath = args[0];
const repoSlug = args[1];

if (lockfilePath === undefined || repoSlug === undefined) {
  console.error("usage: cli.ts <lockfile-path> <repo-slug> [--max-seeds N]");
  process.exit(2);
}

const maxSeedsFlag = args.indexOf("--max-seeds");
const maxSeeds =
  maxSeedsFlag === -1 ? undefined : Number.parseInt(args[maxSeedsFlag + 1] ?? "", 10);

const sidecar = openSidecar();
const hydra = connect();
const depsdev = createDepsDevClient();

// Carriage-return progress only makes sense on a terminal; piped to a file or another
// process it produces one line per update, which buries the summary.
const isTty = process.stdout.isTTY === true;
let lastStage = "";
const result = await ingestLockfile({
  lockfilePath,
  repoSlug,
  sidecar,
  hydra,
  depsdev,
  ...(maxSeeds === undefined || Number.isNaN(maxSeeds) ? {} : { maxSeeds }),
  onProgress: (p) => {
    if (isTty) {
      if (p.stage !== lastStage) {
        if (lastStage !== "") process.stdout.write("\n");
        lastStage = p.stage;
      }
      process.stdout.write(`\r  ${p.stage.padEnd(20)} ${p.done}/${p.total}   `);
      return;
    }
    if (p.stage !== lastStage) {
      lastStage = p.stage;
      console.log(`  ${p.stage}`);
    }
  },
});
process.stdout.write(isTty ? "\n\n" : "\n");

const cache = depsdev.stats();
console.log(`repo             ${result.repoSlug}`);
console.log(`seeds            ${result.seeds}${result.unresolvedSeeds > 0 ? `  (${result.unresolvedSeeds} unknown to deps.dev)` : ""}`);
console.log(`packages         ${result.packages}`);
console.log(`versions         ${result.versions}`);
console.log(`DEPENDS_ON       ${result.dependsOnEdges}`);
console.log(`RESOLVES         ${result.resolvesEdges}`);
console.log(`advisory refs    ${result.advisoryRefs}`);
console.log(`cache            ${cache.hits} hits, ${cache.misses} fetched, ${cache.notFound} absent`);
console.log(`write time       ${result.writeMs.toFixed(0)}ms`);
console.log(`total            ${(result.totalMs / 1000).toFixed(1)}s`);

await hydra.close();
sidecar.close();
