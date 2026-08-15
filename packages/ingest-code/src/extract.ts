import ts from "typescript";
import { relative, sep } from "node:path";
import { normalisePath } from "@sightline/core";

/**
 * Code graph extraction.
 *
 * Uses the TypeScript compiler rather than a syntactic parser, because the hard part of
 * this problem is not reading the code — it is knowing what each name *points at*.
 * `import { toNodeHandler } from "better-auth/node"` has to end up pointing at the
 * `better-auth` package on disk, through a subpath export, a barrel file, and a bundled
 * type declaration. The checker does that; hand-written resolution would approximate it.
 *
 * Everything here is deliberately conservative. A call we cannot resolve is recorded as
 * unresolved with a reason, never guessed at. The coverage number that comes out the
 * other end is the honest one, and it is reported rather than hidden.
 */

export type SymbolKind = "function" | "method" | "class" | "const" | "module";

export type ExtractedSymbol = {
  readonly localId: string;
  readonly name: string;
  readonly path: string;
  readonly line: number;
  readonly kind: SymbolKind;
  readonly exported: boolean;
  entrypoint: boolean;
};

export type ExtractedFile = {
  readonly path: string;
  readonly loc: number;
};

/** A symbol inside a dependency, e.g. `better-auth#toNodeHandler`. */
export type ExtractedExtSymbol = {
  readonly localId: string;
  readonly pkg: string;
  readonly name: string;
};

export type ExtractedEdge = {
  readonly from: string;
  readonly to: string;
  /**
   * `call` — one symbol invokes another.
   * `reference` — a symbol crosses into a dependency.
   * `module-init` — importing a module executes its top-level code.
   *
   * That last one is real control flow, not bookkeeping. Node runs a module body on
   * first import, which is exactly how an Express app wires itself up: `server.ts`
   * imports `auth.routes.ts`, and the router registration inside it runs as a
   * consequence. Without this edge the chain from the process entry point to the
   * dependency is broken, and reachability under-reports.
   */
  readonly kind: "call" | "reference" | "module-init";
  readonly line: number;
  callCount: number;
};

/** `File -> Version`, the coarse join. Independent of call resolution succeeding. */
export type ExtractedImport = {
  readonly filePath: string;
  readonly pkg: string;
  readonly specifier: string;
};

export type UnresolvedReason =
  | "no-symbol"
  | "no-declaration"
  | "ambient-or-builtin"
  | "not-a-known-symbol";

/**
 * Call-edge coverage.
 *
 * Builtins are counted separately from failures, and the distinction matters in both
 * directions. `console.log` and `Array.prototype.map` resolve perfectly well — we
 * exclude them deliberately, because a path through `console.log` is not a supply-chain
 * path. Counting them as failures understates recall; folding them into successes
 * overstates it. So `resolutionRate` is measured over the calls we actually set out to
 * resolve, and both numbers are reported.
 */
export type Coverage = {
  readonly callsSeen: number;
  readonly resolvedInternal: number;
  readonly resolvedExternal: number;
  /** Deliberately excluded: language builtins and ambient declarations. */
  readonly builtins: number;
  /** Calls we tried and failed to resolve. */
  readonly failed: number;
  readonly failedByReason: Readonly<Record<string, number>>;
  /** Resolvable calls = callsSeen - builtins. */
  readonly resolvable: number;
  /** resolved / resolvable, as a percentage. */
  readonly resolutionRate: number;
};

export type ExtractionResult = {
  readonly files: readonly ExtractedFile[];
  readonly symbols: readonly ExtractedSymbol[];
  readonly extSymbols: readonly ExtractedExtSymbol[];
  readonly edges: readonly ExtractedEdge[];
  readonly imports: readonly ExtractedImport[];
  readonly coverage: Coverage;
};

/**
 * `/repo/node_modules/@scope/name/dist/index.d.ts` -> `@scope/name`
 *
 * Takes the *last* `node_modules` segment, so a nested dependency resolves to itself
 * rather than to whichever package happens to contain it.
 */
export const packageFromNodeModulesPath = (fileName: string): string | undefined => {
  const parts = fileName.split("/");
  const at = parts.lastIndexOf("node_modules");
  if (at === -1) return undefined;
  const first = parts[at + 1];
  if (first === undefined) return undefined;
  if (first.startsWith("@")) {
    const second = parts[at + 2];
    return second === undefined ? undefined : `${first}/${second}`;
  }
  return first;
};

/** Bare specifier -> package name. `better-auth/node` -> `better-auth`. */
export const packageFromSpecifier = (specifier: string): string | undefined => {
  if (specifier.startsWith(".") || specifier.startsWith("/")) return undefined;
  if (specifier.startsWith("node:")) return undefined;
  const parts = specifier.split("/");
  const first = parts[0];
  if (first === undefined || first.length === 0) return undefined;
  if (first.startsWith("@")) {
    const second = parts[1];
    return second === undefined ? undefined : `${first}/${second}`;
  }
  return first;
};

const isNodeBuiltin = (specifier: string): boolean =>
  specifier.startsWith("node:") ||
  ["fs", "path", "crypto", "http", "https", "url", "util", "events", "stream", "os", "buffer"].includes(
    specifier,
  );

export const extract = (
  program: ts.Program,
  rootDir: string,
  sourceFiles: readonly ts.SourceFile[],
): ExtractionResult => {
  const checker = program.getTypeChecker();

  const files: ExtractedFile[] = [];
  const symbols = new Map<string, ExtractedSymbol>();
  const extSymbols = new Map<string, ExtractedExtSymbol>();
  const edges = new Map<string, ExtractedEdge>();
  const imports = new Map<string, ExtractedImport>();

  let callsSeen = 0;
  let resolvedInternal = 0;
  let resolvedExternal = 0;
  const unresolvedByReason: Record<string, number> = {};
  const noteUnresolved = (reason: UnresolvedReason): void => {
    unresolvedByReason[reason] = (unresolvedByReason[reason] ?? 0) + 1;
  };

  const rel = (fileName: string): string =>
    normalisePath(relative(rootDir, fileName).split(sep).join("/"));

  const symbolLocalId = (path: string, name: string): string => `${path}#${name}`;
  const lineOf = (sf: ts.SourceFile, node: ts.Node): number =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const isExported = (node: ts.Node): boolean => {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    return mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
  };

  // --- pass 1: files and symbol declarations ------------------------------------
  for (const sf of sourceFiles) {
    const path = rel(sf.fileName);
    files.push({ path, loc: sf.getLineAndCharacterOfPosition(sf.end).line + 1 });

    // Module-level code needs an owner. In Express apps the interesting work often
    // happens at module scope — `authRouter.all("/api/auth/*", toNodeHandler(auth))` is
    // a top-level statement, not a function body. Without this pseudo-symbol those calls
    // would have no source and the most important edges would vanish.
    const moduleId = symbolLocalId(path, "<module>");
    symbols.set(moduleId, {
      localId: moduleId,
      name: "<module>",
      path,
      line: 1,
      kind: "module",
      exported: true,
      entrypoint: false,
    });

    const declare = (name: string, node: ts.Node, kind: SymbolKind): void => {
      const id = symbolLocalId(path, name);
      if (symbols.has(id)) return;
      symbols.set(id, {
        localId: id,
        name,
        path,
        line: lineOf(sf, node),
        kind,
        exported: isExported(node),
        entrypoint: false,
      });
    };

    const walkDecls = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
        declare(node.name.text, node, "function");
      } else if (ts.isClassDeclaration(node) && node.name !== undefined) {
        declare(node.name.text, node, "class");
        for (const member of node.members) {
          if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
            declare(`${node.name.text}.${member.name.text}`, member, "method");
          }
        }
      } else if (ts.isVariableStatement(node)) {
        for (const decl of node.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name)) continue;
          const init = decl.initializer;
          const isFn =
            init !== undefined && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
          declare(decl.name.text, node, isFn ? "function" : "const");
        }
      }
      ts.forEachChild(node, walkDecls);
    };
    ts.forEachChild(sf, walkDecls);
  }

  // --- pass 2: imports (coarse join) ---------------------------------------------
  for (const sf of sourceFiles) {
    const path = rel(sf.fileName);
    const record = (specifier: string): void => {
      if (isNodeBuiltin(specifier)) return;
      const pkg = packageFromSpecifier(specifier);
      if (pkg === undefined) return;
      imports.set(`${path}|${pkg}|${specifier}`, { filePath: path, pkg, specifier });
    };
    const walkImports = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        record(node.moduleSpecifier.text);
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] !== undefined &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        record((node.arguments[0] as ts.StringLiteral).text);
      } else if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments[0] !== undefined &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        record((node.arguments[0] as ts.StringLiteral).text);
      }
      ts.forEachChild(node, walkImports);
    };
    ts.forEachChild(sf, walkImports);
  }

  // --- pass 3: calls -------------------------------------------------------------
  const addEdge = (
    from: string,
    to: string,
    kind: "call" | "reference" | "module-init",
    line: number,
  ): void => {
    const key = `${from}->${to}`;
    const existing = edges.get(key);
    // Repeated call sites are folded rather than modelled as multi-edges: the first line
    // is kept and the rest become a count. Path counts stay meaningful that way.
    if (existing !== undefined) {
      existing.callCount++;
      return;
    }
    edges.set(key, { from, to, kind, line, callCount: 1 });
  };

  // Module-init edges: importing a file runs its top level, so the importer's module
  // scope reaches the importee's module scope.
  const internalFileNames = new Set(sourceFiles.map((sf) => sf.fileName));
  for (const sf of sourceFiles) {
    const path = rel(sf.fileName);
    const walkModuleImports = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const sym = checker.getSymbolAtLocation(node.moduleSpecifier);
        const target = sym?.getDeclarations()?.[0]?.getSourceFile().fileName;
        if (target !== undefined && internalFileNames.has(target) && target !== sf.fileName) {
          addEdge(
            symbolLocalId(path, "<module>"),
            symbolLocalId(rel(target), "<module>"),
            "module-init",
            lineOf(sf, node),
          );
        }
      }
      ts.forEachChild(node, walkModuleImports);
    };
    ts.forEachChild(sf, walkModuleImports);
  }

  for (const sf of sourceFiles) {
    const path = rel(sf.fileName);

    /** The nearest enclosing declared symbol, falling back to module scope. */
    const enclosing = (node: ts.Node): string => {
      let cur: ts.Node | undefined = node.parent;
      while (cur !== undefined) {
        if (ts.isFunctionDeclaration(cur) && cur.name !== undefined) {
          return symbolLocalId(path, cur.name.text);
        }
        if (ts.isMethodDeclaration(cur) && ts.isIdentifier(cur.name)) {
          const cls = cur.parent;
          if (ts.isClassDeclaration(cls) && cls.name !== undefined) {
            return symbolLocalId(path, `${cls.name.text}.${cur.name.text}`);
          }
        }
        if (
          (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) &&
          cur.parent !== undefined &&
          ts.isVariableDeclaration(cur.parent) &&
          ts.isIdentifier(cur.parent.name)
        ) {
          return symbolLocalId(path, cur.parent.name.text);
        }
        cur = cur.parent;
      }
      return symbolLocalId(path, "<module>");
    };

    const walkCalls = (node: ts.Node): void => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = node.expression;
        // `import(...)` is handled as an import, not a call.
        if (callee.kind !== ts.SyntaxKind.ImportKeyword) {
          callsSeen++;
          const from = enclosing(node);
          const line = lineOf(sf, node);

          const target = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
          let symbol = checker.getSymbolAtLocation(target);
          if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
            symbol = checker.getAliasedSymbol(symbol);
          }

          if (symbol === undefined) {
            noteUnresolved("no-symbol");
          } else {
            const decls = symbol.getDeclarations();
            const decl = decls?.[0];
            if (decl === undefined) {
              noteUnresolved("no-declaration");
            } else {
              const declSource = decl.getSourceFile();
              const declFile = declSource.fileName;
              const pkg = packageFromNodeModulesPath(declFile);

              // The default library must be tested *before* the node_modules check:
              // lib.es2022.d.ts ships inside node_modules/typescript/lib/, so `Error`
              // and `Number` would otherwise be attributed to a "typescript" dependency.
              if (declSource.hasNoDefaultLib || /\/lib\.[a-z0-9.]*d\.ts$/.test(declFile)) {
                noteUnresolved("ambient-or-builtin");
              } else if (pkg !== undefined) {
                // Crosses the boundary into a dependency — this is the join.
                const extId = `${pkg}#${symbol.getName()}`;
                if (!extSymbols.has(extId)) {
                  extSymbols.set(extId, { localId: extId, pkg, name: symbol.getName() });
                }
                addEdge(from, extId, "reference", line);
                resolvedExternal++;
              } else {
                const declPath = rel(declFile);
                const name = ts.isIdentifier(target) ? target.text : target.getText(sf);
                const candidate = symbolLocalId(declPath, name);
                if (symbols.has(candidate)) {
                  addEdge(from, candidate, "call", line);
                  resolvedInternal++;
                } else {
                  noteUnresolved("not-a-known-symbol");
                }
              }
            }
          }
        }
      }
      ts.forEachChild(node, walkCalls);
    };
    ts.forEachChild(sf, walkCalls);
  }

  const builtins = unresolvedByReason["ambient-or-builtin"] ?? 0;
  const failedByReason: Record<string, number> = { ...unresolvedByReason };
  delete failedByReason["ambient-or-builtin"];
  const failed = Object.values(failedByReason).reduce((a, b) => a + b, 0);
  const resolved = resolvedInternal + resolvedExternal;
  const resolvable = callsSeen - builtins;

  return {
    files,
    symbols: [...symbols.values()],
    extSymbols: [...extSymbols.values()],
    edges: [...edges.values()],
    imports: [...imports.values()],
    coverage: {
      callsSeen,
      resolvedInternal,
      resolvedExternal,
      builtins,
      failed,
      failedByReason,
      resolvable,
      resolutionRate: resolvable === 0 ? 0 : (resolved / resolvable) * 100,
    },
  };
};
