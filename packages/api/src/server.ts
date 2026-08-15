import Fastify from "fastify";
import { openSidecar, nodeId, verKey, repoKey, type Sidecar } from "@sightline/core";
import { connect, type HydraClient } from "@sightline/hydra-client";
import { createDepsDevClient, ingestLockfile } from "@sightline/ingest-npm";
import {
  blastRadius,
  directDependentCount,
  repoVulnerabilities,
  sharedMaintainers,
  exposureWindow,
  typosquatCandidates,
  graphStats,
  reachability,
  resolveRepo,
} from "@sightline/query";

/**
 * HTTP API.
 *
 * Two rules hold for every route:
 *
 *  - **Nothing leaves as a bare integer.** HydraDB speaks integer ids; a person needs
 *    `lodash@4.17.21`. Every response is hydrated through the sidecar first.
 *  - **Every response carries `queryMs`.** The UI puts it on screen, because a live
 *    latency number is the most persuasive evidence that the traversal is doing real
 *    work at real speed.
 */

export type ServerDeps = {
  readonly sidecar: Sidecar;
  readonly hydra: HydraClient;
};

const parseVersionRef = (
  q: Record<string, unknown>,
): { name: string; version: string } | undefined => {
  const name = typeof q["name"] === "string" ? q["name"] : undefined;
  const version = typeof q["version"] === "string" ? q["version"] : undefined;
  if (name === undefined || version === undefined) return undefined;
  return { name, version };
};

export const buildServer = (deps: ServerDeps) => {
  const app = Fastify({ logger: false });
  const { sidecar, hydra } = deps;

  app.addHook("onSend", async (_req, reply) => {
    reply.header("access-control-allow-origin", "*");
  });

  /** Node and edge counts, so the UI can establish scale before the payoff. */
  app.get("/api/stats", async () => {
    const stats = await graphStats(hydra, sidecar);
    return { ...stats, checkpoints: { npm: sidecar.getCheckpoint("npm:cattery/server") ?? null } };
  });

  /**
   * Search runs against the sidecar, not HydraDB — the open-source engine has no text
   * index, which is precisely why this layer exists.
   */
  app.get("/api/search", async (req) => {
    const q = req.query as Record<string, unknown>;
    const term = typeof q["q"] === "string" ? q["q"] : "";
    const kind = q["kind"] === "pkg" || q["kind"] === "ver" ? q["kind"] : "pkg";
    const limit = Number(q["limit"] ?? 25);
    const t0 = performance.now();
    const results = sidecar.searchPrefix(kind, term, limit);
    return {
      query: term,
      kind,
      results: results.map((r) => ({ id: r.id.toString(), label: r.label, kind: r.kind })),
      queryMs: performance.now() - t0,
    };
  });

  /** Reverse transitive closure — who is exposed, and through which chains. */
  app.get("/api/blast-radius", async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const ref = parseVersionRef(q);
    if (ref === undefined) {
      return reply.code(400).send({ error: "name and version query parameters are required" });
    }
    const key = verKey("npm", ref.name, ref.version);
    if (sidecar.byKey(key) === undefined) {
      return reply.code(404).send({ error: `${ref.name}@${ref.version} is not in the graph` });
    }
    const versionId = nodeId(key);
    const depth = Math.min(Math.max(Number(q["depth"] ?? 6), 1), 10);
    const limit = q["limit"] === undefined ? undefined : Number(q["limit"]);

    const [radius, direct] = await Promise.all([
      blastRadius({ hydra, sidecar, versionId, depth, ...(limit === undefined ? {} : { limit }) }),
      directDependentCount(hydra, versionId),
    ]);

    return {
      target: radius.target,
      depth: radius.depth,
      directDependents: direct.count,
      totalDependents: Object.values(radius.depthHistogram).reduce((a, b) => a + b, 0),
      depthHistogram: radius.depthHistogram,
      dependents: radius.dependents,
      pathCount: radius.pathCount,
      // Surfaced rather than swallowed: a truncated result presented as complete is a
      // wrong answer, not a slow one.
      truncated: radius.truncated,
      queryMs: radius.queryMs,
    };
  });

  /** Advisories affecting what a repo's lockfile actually resolved. */
  app.get("/api/vulnerabilities", async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const slug = typeof q["repo"] === "string" ? q["repo"] : undefined;
    if (slug === undefined) return reply.code(400).send({ error: "repo query parameter is required" });
    const key = repoKey(slug);
    if (sidecar.byKey(key) === undefined) {
      return reply.code(404).send({ error: `repo ${slug} has not been ingested` });
    }
    const result = await repoVulnerabilities(hydra, sidecar, nodeId(key));
    const bySeverity: Record<string, number> = {};
    for (const v of result.vulnerabilities) {
      bySeverity[v.severity] = (bySeverity[v.severity] ?? 0) + 1;
    }
    return {
      repo: slug,
      versionsChecked: result.versionsChecked,
      count: result.vulnerabilities.length,
      bySeverity,
      vulnerabilities: result.vulnerabilities,
      queryMs: result.queryMs,
    };
  });

  /** Which other packages share a maintainer with this one. */
  app.get("/api/attribution", async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const ref = parseVersionRef(q);
    if (ref === undefined) {
      return reply.code(400).send({ error: "name and version query parameters are required" });
    }
    const key = verKey("npm", ref.name, ref.version);
    if (sidecar.byKey(key) === undefined) {
      return reply.code(404).send({ error: `${ref.name}@${ref.version} is not in the graph` });
    }
    const result = await sharedMaintainers(hydra, sidecar, nodeId(key));
    return {
      target: `${ref.name}@${ref.version}`,
      maintainers: result.shared.length,
      shared: result.shared,
      queryMs: result.queryMs,
    };
  });

  /** Names close enough to be plausible typosquats, ranked by unpopularity. */
  app.get("/api/typosquats", async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const name = typeof q["name"] === "string" ? q["name"] : undefined;
    if (name === undefined) return reply.code(400).send({ error: "name query parameter is required" });
    const maxDistance = Math.min(Math.max(Number(q["maxDistance"] ?? 2), 1), 3);
    const result = await typosquatCandidates(hydra, sidecar, name, maxDistance);
    return {
      target: name,
      scanned: result.scanned,
      count: result.candidates.length,
      candidates: result.candidates,
      queryMs: result.queryMs,
    };
  });

  /** Repos that resolved a bad version inside a time window. */
  app.get("/api/exposure-window", async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const ref = parseVersionRef(q);
    if (ref === undefined) {
      return reply.code(400).send({ error: "name and version query parameters are required" });
    }
    const key = verKey("npm", ref.name, ref.version);
    if (sidecar.byKey(key) === undefined) {
      return reply.code(404).send({ error: `${ref.name}@${ref.version} is not in the graph` });
    }
    const from = Number(q["from"] ?? 0);
    const to = Number(q["to"] ?? Date.now() + 86_400_000);
    const result = await exposureWindow(hydra, sidecar, nodeId(key), from, to);
    return { target: `${ref.name}@${ref.version}`, from, to, ...result };
  });


  /**
   * Reachability — the main event. Which advisories are genuinely reachable from an
   * entry point, and which are provably not.
   */
  app.get("/api/reachability", async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const slug = typeof q["repo"] === "string" ? q["repo"] : undefined;
    if (slug === undefined) return reply.code(400).send({ error: "repo query parameter is required" });
    const repoId = resolveRepo(sidecar, slug);
    if (repoId === undefined) {
      return reply.code(404).send({ error: `repo ${slug} has not been ingested` });
    }
    const maxLen = Math.min(Math.max(Number(q["maxLen"] ?? 10), 1), 15);
    const report = await reachability({ hydra, sidecar, repoId, repoSlug: slug, maxLen });
    return {
      ...report,
      summary: {
        reached: report.reached.length,
        notReached: report.notReached.length,
        total: report.reached.length + report.notReached.length,
      },
    };
  });

  /** Symbols the code graph extracted for a package, for the UI's detail view. */
  app.get("/api/symbols", async (req) => {
    const q = req.query as Record<string, unknown>;
    const pkg = typeof q["package"] === "string" ? q["package"] : "";
    const t0 = performance.now();
    const rows = sidecar
      .allOfKind("extsym")
      .filter((r) => r.label.startsWith(`${pkg}@`))
      .map((r) => ({ id: r.id.toString(), label: r.label }));
    return { package: pkg, count: rows.length, symbols: rows, queryMs: performance.now() - t0 };
  });

  /**
   * Lockfile ingest with progress streamed over SSE. Ingest takes tens of seconds on a
   * real lockfile, so a request that simply blocks would look broken.
   */
  app.post("/api/ingest/lockfile", async (req, reply) => {
    const body = req.body as { lockfilePath?: string; repoSlug?: string } | undefined;
    const lockfilePath = body?.lockfilePath;
    const repoSlug = body?.repoSlug;
    if (lockfilePath === undefined || repoSlug === undefined) {
      return reply.code(400).send({ error: "lockfilePath and repoSlug are required" });
    }

    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const send = (event: string, data: unknown): void => {
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const result = await ingestLockfile({
        lockfilePath,
        repoSlug,
        sidecar,
        hydra,
        depsdev: createDepsDevClient(),
        onProgress: (p) => send("progress", p),
      });
      send("done", result);
    } catch (err) {
      send("error", { message: err instanceof Error ? err.message : String(err) });
    }
    reply.raw.end();
    return reply;
  });

  return app;
};

export const startServer = async (port = 3001): Promise<void> => {
  const sidecar = openSidecar();
  const hydra = connect();
  const app = buildServer({ sidecar, hydra });

  const shutdown = async (): Promise<void> => {
    await app.close();
    await hydra.close();
    sidecar.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  await app.listen({ port, host: "127.0.0.1" });
  console.log(`sightline api listening on http://127.0.0.1:${port}`);
};
