import ts from "typescript";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Build a TypeScript program for a target repository.
 *
 * Prefers the repo's own `tsconfig.json`, because that is what makes module resolution
 * match what actually runs — path aliases, module strategy, JSX, and so on. Falls back to
 * defaults when there is none, which degrades resolution but still parses.
 */

export type TargetProgram = {
  readonly program: ts.Program;
  readonly sourceFiles: readonly ts.SourceFile[];
  readonly rootDir: string;
  readonly usedTsconfig: boolean;
};

const DEFAULT_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  allowJs: true,
  checkJs: false,
  noEmit: true,
  skipLibCheck: true,
};

const SKIP_DIRS = ["/node_modules/", "/dist/", "/build/", "/.git/", "/coverage/"];

export const openTarget = (repoRoot: string): TargetProgram => {
  const rootDir = resolve(repoRoot);
  const tsconfigPath = join(rootDir, "tsconfig.json");
  const usedTsconfig = existsSync(tsconfigPath);

  let fileNames: string[];
  let options: ts.CompilerOptions;

  const scanDirectory = (): string[] =>
    ts.sys.readDirectory(
      rootDir,
      [".ts", ".tsx", ".js", ".jsx"],
      ["node_modules", "dist", "build", "coverage", ".git"],
    );

  if (usedTsconfig) {
    const raw = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(raw.config ?? {}, ts.sys, rootDir);
    options = { ...parsed.options, noEmit: true, skipLibCheck: true };

    // A solution-style tsconfig — `"files": []` plus project references — is the normal
    // shape for a monorepo root, and it resolves to zero files. Falling back to a
    // directory scan keeps the analysis working there instead of silently reporting an
    // empty codebase, which is the worse failure because it looks like a clean result.
    if (parsed.fileNames.length > 0) {
      fileNames = parsed.fileNames;
    } else {
      fileNames = scanDirectory();
      // A solution-style root carries almost no compiler options of its own — they live
      // in the referenced projects. Without a module resolution strategy the checker
      // cannot follow imports, so resolution collapses. Defaults fill the gap.
      options = { ...DEFAULT_OPTIONS, ...options };
    }
  } else {
    fileNames = scanDirectory();
    options = DEFAULT_OPTIONS;
  }

  const program = ts.createProgram(fileNames, options);

  // Only the target's own source is analysed. Declaration files describe dependencies
  // rather than the application, and parsing node_modules would drown the graph.
  const sourceFiles = program
    .getSourceFiles()
    .filter(
      (sf) =>
        !sf.isDeclarationFile &&
        sf.fileName.startsWith(rootDir) &&
        !SKIP_DIRS.some((d) => sf.fileName.includes(d)),
    );

  return { program, sourceFiles, rootDir, usedTsconfig };
};

/**
 * Entry files declared by the package manifest. These seed entrypoint detection: a path
 * that starts anywhere else is not something the running application actually invokes.
 */
export const manifestEntrypoints = (repoRoot: string): string[] => {
  const manifestPath = join(resolve(repoRoot), "package.json");
  if (!existsSync(manifestPath)) return [];
  try {
    const pkg = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      main?: string;
      module?: string;
      bin?: string | Record<string, string>;
      exports?: unknown;
    };
    const out: string[] = [];
    if (typeof pkg.main === "string") out.push(pkg.main);
    if (typeof pkg.module === "string") out.push(pkg.module);
    if (typeof pkg.bin === "string") out.push(pkg.bin);
    else if (pkg.bin !== undefined && typeof pkg.bin === "object") {
      out.push(...Object.values(pkg.bin));
    }
    const collectExports = (value: unknown): void => {
      if (typeof value === "string") out.push(value);
      else if (value !== null && typeof value === "object") {
        for (const v of Object.values(value)) collectExports(v);
      }
    };
    collectExports(pkg.exports);
    return out.map((p) => p.replace(/^\.\//, ""));
  } catch {
    return [];
  }
};
