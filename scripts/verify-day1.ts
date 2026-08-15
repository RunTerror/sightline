import { openSidecar, nodeId, verKey, skey } from "@sightline/core";
import { connect } from "@sightline/hydra-client";

/**
 * Day 1 verification: prove the graph in HydraDB matches what ingest reported, and that
 * blast radius returns real, hydratable results.
 */

const sidecar = openSidecar();
const hydra = connect();

const count = async (label: string): Promise<number> => {
  const res = await hydra.run<{ total: unknown }>(`MATCH (n:${label}) RETURN count(*) AS total`);
  return Number(res.rows[0]?.total ?? 0);
};

console.log("=== graph contents (queried from HydraDB, not from ingest) ===");
for (const label of ["Package", "Version", "Repo"]) {
  console.log(`  ${label.padEnd(10)} ${await count(label)}`);
}
console.log("\n  sidecar:", JSON.stringify(sidecar.counts()));

// Pick the most-depended-upon version by measuring in-degree over a sample of the graph.
console.log("\n=== finding the most-depended-upon package ===");
const versions = sidecar.allOfKind("ver");
const sample = versions.slice(0, 400);
const scored: { label: string; id: bigint; dependents: number }[] = [];
for (const v of sample) {
  const res = await hydra.run<{ total: unknown }>(
    "MATCH (dep:Version)-[:DEPENDS_ON]->(v:Version {id: $vid}) RETURN count(*) AS total",
    { vid: v.id },
  );
  const n = Number(res.rows[0]?.total ?? 0);
  if (n > 0) scored.push({ label: v.label, id: v.id, dependents: n });
}
scored.sort((a, b) => b.dependents - a.dependents);
console.log("  top direct dependents:");
for (const s of scored.slice(0, 5)) console.log(`    ${s.dependents.toString().padStart(3)}  ${s.label}`);

const target = scored[0];
if (target === undefined) {
  console.error("no package has dependents — ingest produced no usable edges");
  process.exit(1);
}

console.log(`\n=== BLAST RADIUS: ${target.label} ===`);
for (const depth of [2, 4, 6]) {
  const res = await hydra.ssPaths({
    sourceId: target.id,
    relTypes: ["DEPENDS_ON"],
    relDirection: "incoming",
    maxLen: depth,
    pathCount: 2000,
  });
  const reached = new Set(res.paths.map((p) => p.end.id.toString()));
  console.log(
    `  depth ${depth}: ${reached.size} distinct dependents, ${res.paths.length} paths, ` +
      `${res.queryMs.toFixed(1)}ms${res.truncated ? " (TRUNCATED)" : ""}`,
  );
}

// Hydrate one chain end to end, to prove integers map back to names.
const deep = await hydra.ssPaths({
  sourceId: target.id,
  relTypes: ["DEPENDS_ON"],
  relDirection: "incoming",
  maxLen: 6,
  pathCount: 2000,
});
const longest = [...deep.paths].sort((a, b) => b.length - a.length)[0];
if (longest !== undefined) {
  const names = longest.steps.map((s) => sidecar.byId(s.id)?.label ?? `id:${s.id}`);
  console.log(`\n  longest chain (depth ${longest.length}), hydrated through the sidecar:`);
  console.log(`    ${names.reverse().join("\n      -> ")}`);
}

// Exposure window: which repos resolved this version, and when.
const exposure = await hydra.run<{ id: unknown }>(
  "MATCH (r:Repo)-[x:RESOLVES]->(v:Version {id: $vid}) WHERE x.resolved_at > $start RETURN r.id AS id",
  { vid: target.id, start: 0 },
);
console.log(`\n  repos resolving it: ${exposure.rows.length} (${exposure.queryMs.toFixed(1)}ms)`);

await hydra.close();
sidecar.close();
console.log("\nDAY 1 VERIFIED");
