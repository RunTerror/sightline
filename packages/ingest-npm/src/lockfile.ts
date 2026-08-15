import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parse as parseYaml } from "yaml";

/**
 * Lockfile parsing.
 *
 * A lockfile is the one place where dependency versions are *exact* rather than
 * reconstructed — it records what actually got installed. That makes it the seed set for
 * everything else, and the only part of the graph with no resolution guesswork in it.
 */

export type Seed = {
  readonly name: string;
  readonly version: string;
  /** Declared directly in package.json, as opposed to pulled in transitively. */
  readonly direct: boolean;
  readonly dev: boolean;
};

/** `node_modules/a/node_modules/@scope/b` -> `@scope/b` */
const nameFromNodeModulesPath = (path: string): string | undefined => {
  const marker = "node_modules/";
  const at = path.lastIndexOf(marker);
  if (at === -1) return undefined;
  const name = path.slice(at + marker.length);
  return name.length > 0 ? name : undefined;
};

/**
 * npm `package-lock.json` v2/v3.
 *
 * v3 stores a flat `packages` map keyed by install path, each entry carrying a resolved
 * `version` — so no resolution work is needed for seeds at all.
 */
export const parsePackageLock = (content: string): Seed[] => {
  const parsed: unknown = JSON.parse(content);
  if (typeof parsed !== "object" || parsed === null) throw new Error("package-lock.json is not an object");

  const lock = parsed as {
    lockfileVersion?: number;
    packages?: Record<string, { version?: string; dev?: boolean; link?: boolean }>;
    dependencies?: Record<string, { version?: string; dev?: boolean }>;
  };

  const seeds = new Map<string, Seed>();

  if (lock.packages !== undefined) {
    // The root entry has an empty key and names the direct dependencies.
    const root = lock.packages[""] as
      | { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
      | undefined;
    const directNames = new Set([
      ...Object.keys(root?.dependencies ?? {}),
      ...Object.keys(root?.devDependencies ?? {}),
    ]);

    for (const [path, entry] of Object.entries(lock.packages)) {
      if (path === "" || entry.link === true) continue; // root, and workspace symlinks
      const name = nameFromNodeModulesPath(path);
      if (name === undefined || entry.version === undefined) continue;
      const key = `${name}@${entry.version}`;
      if (!seeds.has(key)) {
        seeds.set(key, {
          name,
          version: entry.version,
          direct: directNames.has(name),
          dev: entry.dev === true,
        });
      }
    }
    return [...seeds.values()];
  }

  // v1 fallback: nested `dependencies`.
  const walk = (deps: Record<string, { version?: string; dev?: boolean }>, depth: number): void => {
    for (const [name, entry] of Object.entries(deps)) {
      if (entry.version === undefined) continue;
      const key = `${name}@${entry.version}`;
      if (!seeds.has(key)) {
        seeds.set(key, { name, version: entry.version, direct: depth === 0, dev: entry.dev === true });
      }
    }
  };
  if (lock.dependencies !== undefined) walk(lock.dependencies, 0);
  return [...seeds.values()];
};

/** Split `@scope/name@1.2.3` or `name@1.2.3` at the version separator. */
const splitNameVersion = (spec: string): { name: string; version: string } | undefined => {
  const at = spec.lastIndexOf("@");
  if (at <= 0) return undefined;
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  if (name.length === 0 || version.length === 0) return undefined;
  // pnpm appends peer-dependency context in parentheses: `foo@1.0.0(bar@2.0.0)`.
  const clean = version.split("(")[0] ?? version;
  if (!/^\d/.test(clean)) return undefined;
  return { name, version: clean };
};

/**
 * pnpm `pnpm-lock.yaml`.
 *
 * Parsed directly rather than via `@pnpm/lockfile-file`: the shape we need is two keyed
 * maps, and depending on pnpm's internals would tie us to their release cadence for no
 * gain. v9 keys `packages` as `name@version`; v6 and earlier use `/name/version`.
 */
export const parsePnpmLock = (content: string): Seed[] => {
  const doc: unknown = parseYaml(content);
  if (typeof doc !== "object" || doc === null) throw new Error("pnpm-lock.yaml is not an object");

  const lock = doc as {
    packages?: Record<string, unknown>;
    snapshots?: Record<string, unknown>;
    importers?: Record<string, {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    }>;
    dependencies?: Record<string, unknown>;
    devDependencies?: Record<string, unknown>;
  };

  const directNames = new Set<string>();
  for (const importer of Object.values(lock.importers ?? {})) {
    for (const n of Object.keys(importer.dependencies ?? {})) directNames.add(n);
    for (const n of Object.keys(importer.devDependencies ?? {})) directNames.add(n);
  }
  for (const n of Object.keys(lock.dependencies ?? {})) directNames.add(n);
  for (const n of Object.keys(lock.devDependencies ?? {})) directNames.add(n);

  const seeds = new Map<string, Seed>();
  const keys = Object.keys(lock.packages ?? lock.snapshots ?? {});

  for (const rawKey of keys) {
    let parsed: { name: string; version: string } | undefined;

    if (rawKey.startsWith("/")) {
      // v6: `/name/1.2.3` or `/@scope/name/1.2.3`
      const body = rawKey.slice(1).split("(")[0] ?? "";
      const lastSlash = body.lastIndexOf("/");
      if (lastSlash > 0) {
        const name = body.slice(0, lastSlash);
        const version = body.slice(lastSlash + 1);
        if (/^\d/.test(version)) parsed = { name, version };
      }
    } else {
      parsed = splitNameVersion(rawKey);
    }

    if (parsed === undefined) continue;
    const key = `${parsed.name}@${parsed.version}`;
    if (!seeds.has(key)) {
      seeds.set(key, {
        name: parsed.name,
        version: parsed.version,
        direct: directNames.has(parsed.name),
        dev: false, // pnpm does not mark dev status per package in a usable way
      });
    }
  }

  return [...seeds.values()];
};

/**
 * Dispatch on file extension rather than exact filename, so a lockfile copied into
 * `fixtures/` under a descriptive name still parses.
 */
export const parseLockfile = (path: string): Seed[] => {
  const content = readFileSync(path, "utf8");
  const file = basename(path).toLowerCase();
  if (file.endsWith(".json")) return parsePackageLock(content);
  if (file.endsWith(".yaml") || file.endsWith(".yml")) return parsePnpmLock(content);
  throw new Error(
    `unsupported lockfile ${JSON.stringify(file)} — expected a .json (npm) or .yaml (pnpm) lockfile`,
  );
};
