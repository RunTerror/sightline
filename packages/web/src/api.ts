/** Typed client for the Sightline API. Every response carries `queryMs`. */

export type Stats = {
  nodes: Record<string, number>;
  sidecar: Record<string, number>;
  queryMs: number;
};

export type SearchResult = { id: string; label: string; kind: string };

export type BlastRadius = {
  target: string;
  depth: number;
  directDependents: number;
  totalDependents: number;
  depthHistogram: Record<string, number>;
  dependents: { id: string; label: string; depth: number; chain: string[] }[];
  pathCount: number;
  truncated: boolean;
  queryMs: number;
};

export type PathStepView = { label: string; path?: string; line?: number; kind?: string };
export type ReachPath = { steps: PathStepView[]; depth: number };

export type ReachedFinding = {
  advisory: string;
  title: string;
  severity: string;
  cvss: number;
  package: string;
  version: string;
  symbols: string[];
  paths: ReachPath[];
  pathCount: number;
};

export type NotReachedFinding = {
  advisory: string;
  title: string;
  severity: string;
  cvss: number;
  package: string;
  version: string;
  reason: "no-symbols-imported" | "imported-but-unreachable";
  orphanSymbols: string[];
};

export type ReachabilityReport = {
  repo: string;
  entrypoints: number;
  advisoriesConsidered: number;
  reached: ReachedFinding[];
  notReached: NotReachedFinding[];
  truncated: boolean;
  queryMs: number;
  caveats: string[];
  summary: { reached: number; notReached: number; total: number };
};

export type Vulnerabilities = {
  repo: string;
  versionsChecked: number;
  count: number;
  bySeverity: Record<string, number>;
  vulnerabilities: {
    version: string;
    advisory: string;
    title: string;
    severity: string;
    cvss: number;
  }[];
  queryMs: number;
};

const get = async <T>(path: string): Promise<T> => {
  const res = await fetch(path);
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `${res.status} ${res.statusText}`);
  }
  return (await res.json()) as T;
};

export const api = {
  stats: () => get<Stats>("/api/stats"),
  search: (q: string, kind = "pkg") =>
    get<{ results: SearchResult[]; queryMs: number }>(
      `/api/search?q=${encodeURIComponent(q)}&kind=${kind}&limit=20`,
    ),
  blastRadius: (name: string, version: string, depth: number) =>
    get<BlastRadius>(
      `/api/blast-radius?name=${encodeURIComponent(name)}&version=${encodeURIComponent(version)}&depth=${depth}&limit=60`,
    ),
  reachability: (repo: string) =>
    get<ReachabilityReport>(`/api/reachability?repo=${encodeURIComponent(repo)}`),
  vulnerabilities: (repo: string) =>
    get<Vulnerabilities>(`/api/vulnerabilities?repo=${encodeURIComponent(repo)}`),
};
