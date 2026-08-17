import {
  repoKey,
  fileKey,
  symKey,
  extSymKey,
  verKey,
  nodeId,
  relId,
  skey,
  type Sidecar,
  type NodeInput,
} from "@sightline/core";
import type { HydraClient } from "@sightline/hydra-client";
import { parseLockfile } from "@sightline/ingest-npm";
import { openTarget, manifestEntrypoints } from "./program.ts";
import { extract, type Coverage, type ExtractedSymbol } from "./extract.ts";

/**
 * Code graph ingest, and the join to the ecosystem graph.
 *
 * The two graphs meet at the import boundary. An `ExtSymbol` is a symbol *inside* a
 * dependency; linking an internal `Symbol` to one is what turns "this app depends on
 * better-auth" into "this line of this function calls into better-auth".
 *
 * Both internal calls and external references are written as a single `REACHES` type
 * carrying `kind`. Multi-type `relTypes` does work in `algo.MSpaths` — Day 0 confirmed
 * it — but a single type makes the traversal unambiguous, and `CALLS`/`REFERENCES`
 * remain available as a semantic reading of `kind`.
 */

export type CodeIngestOptions = {
  readonly repoRoot: string;
  readonly repoSlug: string;
  readonly lockfilePath: string;
  readonly sidecar: Sidecar;
  readonly hydra: HydraClient;
  readonly onProgress?: (p: { stage: string; done: number; total: number }) => void;
};

export type CodeIngestResult = {
  readonly repoSlug: string;
  readonly files: number;
  readonly symbols: number;
  readonly extSymbols: number;
  readonly reachesEdges: number;
  readonly importsEdges: number;
  readonly entrypoints: number;
  readonly linkedPackages: number;
  readonly unlinkedPackages: readonly string[];
  readonly coverage: Coverage;
  readonly usedTsconfig: boolean;
  readonly totalMs: number;
};

const ECOSYSTEM = "npm";

/**
 * Entrypoint detection.
 *
 * Reachability only means something if paths start where execution actually starts.
 * Three signals, in order of confidence: the manifest's declared entry files, module-level
 * code in any file (Express apps register routes at module scope), and exported symbols
 * in files nothing else imports.
 */
const markEntrypoints = (
  symbols: readonly ExtractedSymbol[],
  manifestPaths: readonly string[],
  importedInternally: ReadonlySet<string>,
): number => {
  let count = 0;
  const manifestSet = new Set(manifestPaths.map((p) => p.replace(/\.(js|ts)$/, "")));

  for (const sym of symbols) {
    const withoutExt = sym.path.replace(/\.(ts|tsx|js|jsx)$/, "");
    const isManifestEntry = manifestSet.has(withoutExt) || manifestSet.has(sym.path);
    // Nothing internal reaches this file, so if execution starts anywhere it is here.
    const isOrphan = !importedInternally.has(sym.path);

    // Deliberately narrow. Marking every module as an entrypoint would make every path
    // one hop long and quietly inflate what "reachable from an entry point" means —
    // module-init edges now carry execution from the real entry to everything it pulls
    // in, so the entry set should be the places execution genuinely begins.
    if (sym.kind === "module" && (isManifestEntry || isOrphan)) {
      sym.entrypoint = true;
      count++;
    } else if (isManifestEntry) {
      sym.entrypoint = true;
      count++;
    }
  }
  return count;
};

export const ingestCode = async (opts: CodeIngestOptions): Promise<CodeIngestResult> => {
  const started = performance.now();
  const report = (stage: string, done: number, total: number): void =>
    opts.onProgress?.({ stage, done, total });

  // --- parse -------------------------------------------------------------------
  const target = openTarget(opts.repoRoot);
  report("parse", target.sourceFiles.length, target.sourceFiles.length);

  const result = extract(target.program, target.rootDir, target.sourceFiles);
  report("extract", result.symbols.length, result.symbols.length);

  // --- entrypoints ---------------------------------------------------------------
  const importedInternally = new Set<string>();
  for (const edge of result.edges) {
    if (edge.kind === "reference") continue;
    const path = edge.to.split("#")[0];
    if (path !== undefined) importedInternally.add(path);
  }
  const entrypoints = markEntrypoints(
    result.symbols,
    manifestEntrypoints(opts.repoRoot),
    importedInternally,
  );

  // --- map packages to the versions this repo actually resolved -------------------
  // The lockfile is the authority: an ExtSymbol must attach to the exact version
  // installed here, not to whatever is newest.
  const seeds = parseLockfile(opts.lockfilePath);
  const versionForPackage = new Map<string, string>();
  for (const seed of seeds) {
    const existing = versionForPackage.get(seed.name.toLowerCase());
    if (existing === undefined || seed.direct) {
      versionForPackage.set(seed.name.toLowerCase(), seed.version);
    }
  }

  const linked = new Map<string, string>();
  const unlinked = new Set<string>();
  for (const ext of result.extSymbols) {
    const version = versionForPackage.get(ext.pkg.toLowerCase());
    if (version === undefined) unlinked.add(ext.pkg);
    else linked.set(ext.pkg, version);
  }

  // --- identities ------------------------------------------------------------------
  const repoId = nodeId(repoKey(opts.repoSlug));
  const identities: NodeInput[] = [
    { key: repoKey(opts.repoSlug), kind: "repo", label: opts.repoSlug },
    ...result.files.map((f): NodeInput => ({
      key: fileKey(opts.repoSlug, f.path),
      kind: "file",
      label: f.path,
    })),
    ...result.symbols.map((s): NodeInput => ({
      key: symKey(opts.repoSlug, s.path, s.name),
      kind: "sym",
      label: `${s.path}#${s.name}`,
    })),
    ...result.extSymbols.flatMap((x): NodeInput[] => {
      const version = linked.get(x.pkg);
      if (version === undefined) return [];
      return [
        {
          key: extSymKey(ECOSYSTEM, x.pkg, version, x.name),
          kind: "extsym",
          label: `${x.pkg}@${version}#${x.name}`,
        },
      ];
    }),
  ];
  opts.sidecar.registerMany(identities);
  report("identities", identities.length, identities.length);

  // --- write vertices ---------------------------------------------------------------
  // Write the Repo vertex here rather than assuming the ecosystem ingest ran first.
  // CONTAINS edges MATCH it, so a missing Repo fails the whole stage — and depending on
  // stage order across two separate commands is exactly the kind of coupling that breaks
  // when someone runs one of them on its own.
  await opts.hydra.upsertVertices(
    "Repo",
    "n.slug = row.slug, n.skey = row.skey, n.analyzed_at = row.analyzed_at",
    [{ vertex: repoId, slug: opts.repoSlug, skey: skey(repoId), analyzed_at: Date.now() }],
  );

  const fileRows = result.files.map((f) => {
    const id = nodeId(fileKey(opts.repoSlug, f.path));
    return { vertex: id, path: f.path, repo: opts.repoSlug, loc: f.loc, skey: skey(id) };
  });
  await opts.hydra.upsertVertices(
    "File",
    "n.path = row.path, n.repo = row.repo, n.loc = row.loc, n.skey = row.skey",
    fileRows,
  );
  report("write:files", fileRows.length, fileRows.length);

  const symbolRows = result.symbols.map((s) => {
    const id = nodeId(symKey(opts.repoSlug, s.path, s.name));
    return {
      vertex: id,
      name: s.name,
      path: s.path,
      line: s.line,
      kind: s.kind,
      exported: s.exported,
      entrypoint: s.entrypoint,
      skey: skey(id),
    };
  });
  await opts.hydra.upsertVertices(
    "Symbol",
    "n.name = row.name, n.path = row.path, n.line = row.line, n.kind = row.kind, " +
      "n.exported = row.exported, n.entrypoint = row.entrypoint, n.skey = row.skey",
    symbolRows,
  );
  report("write:symbols", symbolRows.length, symbolRows.length);

  const extRows = result.extSymbols.flatMap((x) => {
    const version = linked.get(x.pkg);
    if (version === undefined) return [];
    const id = nodeId(extSymKey(ECOSYSTEM, x.pkg, version, x.name));
    return [
      {
        vertex: id,
        name: x.name,
        pkg: x.pkg,
        version,
        compromised: false,
        skey: skey(id),
      },
    ];
  });
  await opts.hydra.upsertVertices(
    "ExtSymbol",
    "n.name = row.name, n.pkg = row.pkg, n.version = row.version, " +
      "n.compromised = row.compromised, n.skey = row.skey",
    extRows,
  );
  report("write:extsymbols", extRows.length, extRows.length);

  // --- write edges --------------------------------------------------------------------
  const containsRows = result.files.map((f) => {
    const fid = nodeId(fileKey(opts.repoSlug, f.path));
    return { src: repoId, dst: fid, rel_id: relId("CONTAINS", repoId, fid), n: 1 };
  });
  await opts.hydra.upsertEdges("CONTAINS", "Repo", "File", "r.n = row.n", containsRows);

  const definesRows = result.symbols.map((s) => {
    const fid = nodeId(fileKey(opts.repoSlug, s.path));
    const sid = nodeId(symKey(opts.repoSlug, s.path, s.name));
    return { src: fid, dst: sid, rel_id: relId("DEFINES", fid, sid), n: 1 };
  });
  await opts.hydra.upsertEdges("DEFINES", "File", "Symbol", "r.n = row.n", definesRows);
  report("write:defines", definesRows.length, definesRows.length);

  // The coarse join: File -> Version. Independent of call resolution, so it survives
  // even where the call graph gives up.
  //
  // Folded by (file, package), because one file commonly imports one package through
  // several specifiers — auth.ts pulls in `better-auth`, `better-auth/plugins`, and
  // `better-auth/adapters/drizzle`. Those are one dependency relationship, and the
  // schema does not model multi-edges between the same pair, so the specifiers collapse
  // into one edge with a count. Same folding decision as repeated call sites.
  const foldedImports = new Map<string, { fid: bigint; vid: bigint; specifiers: string[] }>();
  for (const imp of result.imports) {
    const version = versionForPackage.get(imp.pkg.toLowerCase());
    if (version === undefined) continue;
    const fid = nodeId(fileKey(opts.repoSlug, imp.filePath));
    const vid = nodeId(verKey(ECOSYSTEM, imp.pkg, version));
    if (opts.sidecar.byId(vid) === undefined) continue;
    const key = `${fid.toString()}->${vid.toString()}`;
    const existing = foldedImports.get(key);
    if (existing === undefined) foldedImports.set(key, { fid, vid, specifiers: [imp.specifier] });
    else if (!existing.specifiers.includes(imp.specifier)) existing.specifiers.push(imp.specifier);
  }

  const importRows = [...foldedImports.values()].map((f) => ({
    src: f.fid,
    dst: f.vid,
    rel_id: relId("IMPORTS", f.fid, f.vid),
    // No list properties in the subset, so the specifiers are joined for display.
    specifier: f.specifiers.sort().join(", "),
    specifier_count: f.specifiers.length,
  }));
  await opts.hydra.upsertEdges(
    "IMPORTS",
    "File",
    "Version",
    "r.specifier = row.specifier, r.specifier_count = row.specifier_count",
    importRows,
  );
  report("write:imports", importRows.length, importRows.length);

  // The fine join. Internal calls (Symbol -> Symbol) and external references
  // (Symbol -> ExtSymbol) share one relationship type so traversal is unambiguous.
  const symbolIdFor = (localId: string): bigint | undefined => {
    const hash = localId.lastIndexOf("#");
    if (hash === -1) return undefined;
    const path = localId.slice(0, hash);
    const name = localId.slice(hash + 1);
    return nodeId(symKey(opts.repoSlug, path, name));
  };

  const extIdFor = (localId: string): bigint | undefined => {
    const hash = localId.lastIndexOf("#");
    if (hash === -1) return undefined;
    const pkg = localId.slice(0, hash);
    const name = localId.slice(hash + 1);
    const version = linked.get(pkg);
    if (version === undefined) return undefined;
    return nodeId(extSymKey(ECOSYSTEM, pkg, version, name));
  };

  const internalEdges = result.edges.flatMap((e) => {
    // Both direct calls and module-init count as internal reach: importing a module
    // runs its top-level code, which is how route registration actually executes.
    if (e.kind !== "call" && e.kind !== "module-init") return [];
    const src = symbolIdFor(e.from);
    const dst = symbolIdFor(e.to);
    if (src === undefined || dst === undefined || src === dst) return [];
    return [
      {
        src,
        dst,
        rel_id: relId("REACHES", src, dst),
        kind: "call",
        line: e.line,
        call_count: e.callCount,
      },
    ];
  });
  await opts.hydra.upsertEdges(
    "REACHES",
    "Symbol",
    "Symbol",
    "r.kind = row.kind, r.line = row.line, r.call_count = row.call_count",
    internalEdges,
  );

  const externalEdges = result.edges.flatMap((e) => {
    if (e.kind !== "reference") return [];
    const src = symbolIdFor(e.from);
    const dst = extIdFor(e.to);
    if (src === undefined || dst === undefined) return [];
    return [
      {
        src,
        dst,
        rel_id: relId("REACHES", src, dst),
        kind: "reference",
        line: e.line,
        call_count: e.callCount,
      },
    ];
  });
  await opts.hydra.upsertEdges(
    "REACHES",
    "Symbol",
    "ExtSymbol",
    "r.kind = row.kind, r.line = row.line, r.call_count = row.call_count",
    externalEdges,
  );
  report("write:reaches", internalEdges.length + externalEdges.length, internalEdges.length + externalEdges.length);

  opts.sidecar.setCheckpoint(`code:${opts.repoSlug}`, new Date().toISOString());

  return {
    repoSlug: opts.repoSlug,
    files: fileRows.length,
    symbols: symbolRows.length,
    extSymbols: extRows.length,
    reachesEdges: internalEdges.length + externalEdges.length,
    importsEdges: importRows.length,
    entrypoints,
    linkedPackages: linked.size,
    unlinkedPackages: [...unlinked].sort(),
    coverage: result.coverage,
    usedTsconfig: target.usedTsconfig,
    totalMs: performance.now() - started,
  };
};
