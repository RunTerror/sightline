import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import pLimit from "p-limit";

/**
 * deps.dev client.
 *
 * The build spec planned a breadth-first crawl of the npm registry with client-side
 * semver resolution. deps.dev makes that unnecessary: one request returns the entire
 * transitive dependency graph for a version, already resolved to exact versions, with
 * the original range preserved on each edge.
 *
 * That removes the crawl loop, the resolution step, and most of the "our deep resolution
 * is reconstructed" caveat — deps.dev resolves centrally, so the remaining caveat is
 * that their resolution reflects their crawl time rather than ours.
 *
 * Every response is cached to disk. Ingest gets re-run constantly during development,
 * and re-fetching is both slow for us and rude to public infrastructure.
 */

const BASE = "https://api.deps.dev/v3";

export type VersionKey = {
  readonly system: string;
  readonly name: string;
  readonly version: string;
};

export type DepNode = {
  readonly versionKey: VersionKey;
  readonly bundled: boolean;
  /** `SELF` for the queried version, then `DIRECT` or `INDIRECT`. */
  readonly relation: "SELF" | "DIRECT" | "INDIRECT";
  readonly errors: readonly string[];
};

export type DepEdge = {
  readonly fromNode: number;
  readonly toNode: number;
  /** The declared range, e.g. `^4.17.0`. Kept for display, never for traversal. */
  readonly requirement?: string;
};

export type DependencyGraph = {
  readonly nodes: readonly DepNode[];
  readonly edges: readonly DepEdge[];
};

export type AdvisoryKey = { readonly id: string };

export type VersionInfo = {
  readonly versionKey: VersionKey;
  readonly publishedAt?: string;
  readonly isDeprecated?: boolean;
  readonly licenses?: readonly string[];
  readonly advisoryKeys?: readonly AdvisoryKey[];
};

export type Advisory = {
  readonly advisoryKey: AdvisoryKey;
  readonly url?: string;
  readonly title?: string;
  readonly aliases?: readonly string[];
  readonly cvss3Score?: number;
  readonly cvss3Vector?: string;
};

export type DepsDevOptions = {
  readonly cacheDir?: string;
  readonly concurrency?: number;
};

export const createDepsDevClient = (options: DepsDevOptions = {}) => {
  const cacheDir = options.cacheDir ?? ".cache/depsdev";
  const limit = pLimit(options.concurrency ?? 15);
  mkdirSync(cacheDir, { recursive: true });

  let hits = 0;
  let misses = 0;
  let notFound = 0;

  const cachePath = (url: string): string =>
    join(cacheDir, `${createHash("sha256").update(url).digest("hex")}.json`);

  /**
   * Fetch and cache. A 404 is cached too — plenty of versions genuinely have no entry,
   * and re-requesting them every run would waste most of the ingest budget.
   */
  const fetchJson = async <T>(url: string): Promise<T | undefined> => {
    const path = cachePath(url);
    if (existsSync(path)) {
      hits++;
      const raw = readFileSync(path, "utf8");
      return raw === "null" ? undefined : (JSON.parse(raw) as T);
    }

    return limit(async () => {
      // Re-check: a concurrent caller may have populated it while we queued.
      if (existsSync(path)) {
        hits++;
        const raw = readFileSync(path, "utf8");
        return raw === "null" ? undefined : (JSON.parse(raw) as T);
      }
      misses++;
      const res = await fetch(url, { headers: { accept: "application/json" } });
      if (res.status === 404) {
        notFound++;
        writeFileSync(path, "null");
        return undefined;
      }
      if (!res.ok) throw new Error(`deps.dev ${res.status} for ${url}`);
      const body = (await res.json()) as T;
      writeFileSync(path, JSON.stringify(body));
      return body;
    });
  };

  const versionUrl = (name: string, version: string): string =>
    `${BASE}/systems/npm/packages/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`;

  return {
    /** The whole resolved transitive graph for one version, in a single request. */
    dependencies: (name: string, version: string): Promise<DependencyGraph | undefined> =>
      fetchJson<DependencyGraph>(`${versionUrl(name, version)}:dependencies`),

    /** Publish time, deprecation, and advisory ids for one version. */
    version: (name: string, version: string): Promise<VersionInfo | undefined> =>
      fetchJson<VersionInfo>(versionUrl(name, version)),

    advisory: (id: string): Promise<Advisory | undefined> =>
      fetchJson<Advisory>(`${BASE}/advisories/${encodeURIComponent(id)}`),

    stats: (): { hits: number; misses: number; notFound: number } => ({
      hits,
      misses,
      notFound,
    }),
  };
};

export type DepsDevClient = ReturnType<typeof createDepsDevClient>;
