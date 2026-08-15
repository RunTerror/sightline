import { openSidecar } from "@sightline/core";
import { connect } from "@sightline/hydra-client";
import { ingestCode } from "./ingest.ts";

/** node packages/ingest-code/src/cli.ts <repo-root> <repo-slug> <lockfile> */
const [repoRoot, repoSlug, lockfilePath] = process.argv.slice(2);
if (repoRoot === undefined || repoSlug === undefined || lockfilePath === undefined) {
  console.error("usage: cli.ts <repo-root> <repo-slug> <lockfile-path>");
  process.exit(2);
}

const sidecar = openSidecar();
const hydra = connect();

let last = "";
const r = await ingestCode({
  repoRoot,
  repoSlug,
  lockfilePath,
  sidecar,
  hydra,
  onProgress: (p) => {
    if (p.stage !== last) { last = p.stage; console.log(`  ${p.stage}`); }
  },
});

const resolved = r.coverage.resolvedInternal + r.coverage.resolvedExternal;

console.log(`\nrepo             ${r.repoSlug}`);
console.log(`tsconfig used    ${r.usedTsconfig}`);
console.log(`files            ${r.files}`);
console.log(`symbols          ${r.symbols}  (${r.entrypoints} entrypoints)`);
console.log(`ExtSymbols       ${r.extSymbols}  (${r.linkedPackages} packages linked)`);
console.log(`REACHES edges    ${r.reachesEdges}`);
console.log(`IMPORTS edges    ${r.importsEdges}`);
console.log(`\ncall-edge coverage`);
console.log(`  calls seen     ${r.coverage.callsSeen}`);
console.log(`  builtins       ${r.coverage.builtins}  (excluded by design)`);
console.log(`  resolvable     ${r.coverage.resolvable}`);
console.log(`    internal     ${r.coverage.resolvedInternal}`);
console.log(`    external     ${r.coverage.resolvedExternal}`);
console.log(`    failed       ${r.coverage.failed}  ${JSON.stringify(r.coverage.failedByReason)}`);
console.log(`  RESOLUTION     ${resolved}/${r.coverage.resolvable}  (${r.coverage.resolutionRate.toFixed(1)}%)`);
if (r.unlinkedPackages.length > 0) {
  console.log(`\nnot in lockfile  ${r.unlinkedPackages.slice(0, 8).join(", ")}`);
}
console.log(`\ntime             ${(r.totalMs / 1000).toFixed(1)}s`);

await hydra.close();
sidecar.close();
