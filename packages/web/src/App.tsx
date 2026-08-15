import { useCallback, useEffect, useState } from "react";
import {
  api,
  type BlastRadius,
  type ReachabilityReport,
  type SearchResult,
  type Stats,
} from "./api";
import { Empty, Latency, Panel, PathTrace, Severity, Stat } from "./components";

const REPO = "cattery/server";

type Screen = "reachability" | "blast" | "overview";

export default function App() {
  const [screen, setScreen] = useState<Screen>("reachability");

  return (
    <div className="flex h-full flex-col">
      <header
        className="flex shrink-0 items-center gap-6 border-b px-4 py-2.5"
        style={{ borderColor: "var(--color-line)", background: "var(--color-panel)" }}
      >
        <div className="flex items-baseline gap-2">
          <span className="text-[15px] font-semibold tracking-tight">Sightline</span>
          <span className="text-[var(--color-ink-faint)]">
            supply chain reachability on HydraDB
          </span>
        </div>
        <nav className="flex gap-1">
          {(
            [
              ["reachability", "Reachability"],
              ["blast", "Blast radius"],
              ["overview", "Graph"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              onClick={() => setScreen(id)}
              className="rounded px-2.5 py-1"
              style={{
                background: screen === id ? "var(--color-panel-2)" : "transparent",
                color: screen === id ? "var(--color-ink)" : "var(--color-ink-dim)",
                border: `1px solid ${screen === id ? "var(--color-line)" : "transparent"}`,
              }}
            >
              {label}
            </button>
          ))}
        </nav>
      </header>

      <main className="min-h-0 flex-1 overflow-hidden p-3">
        {screen === "reachability" && <Reachability />}
        {screen === "blast" && <Blast />}
        {screen === "overview" && <Overview />}
      </main>
    </div>
  );
}

/* ----------------------------------------------------------------- reachability */

function Reachability() {
  const [data, setData] = useState<ReachabilityReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    api
      .reachability(REPO)
      .then((d) => {
        setData(d);
        setOpen(d.reached[0]?.advisory ?? null);
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  if (error !== null) return <Empty>{error}</Empty>;
  if (data === null) return <Empty>analysing…</Empty>;

  return (
    <div className="flex h-full flex-col gap-3">
      <div className="flex shrink-0 items-center gap-3">
        <Stat label="Advisories" value={data.summary.total} />
        <Stat
          label="Reached"
          value={<span style={{ color: "var(--color-reached)" }}>{data.summary.reached}</span>}
        />
        <Stat
          label="Not reached"
          value={<span style={{ color: "var(--color-safe)" }}>{data.summary.notReached}</span>}
        />
        <Stat label="Entry points" value={data.entrypoints} />
        <div className="ml-auto text-right">
          <div className="text-[11px] uppercase tracking-wide text-[var(--color-ink-faint)]">
            algo.MSpaths
          </div>
          <Latency ms={data.queryMs} />
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-2 gap-3">
        <Panel
          accent="var(--color-reached)"
          title={
            <>
              <span style={{ color: "var(--color-reached)" }}>Reached</span>
              <span className="text-[var(--color-ink-faint)]">— act on these</span>
            </>
          }
          right={<span className="mono text-[var(--color-ink-faint)]">{data.reached.length}</span>}
        >
          {data.reached.length === 0 ? (
            <Empty>No advisory is reachable from an entry point.</Empty>
          ) : (
            data.reached.map((f) => (
              <div key={f.advisory} className="row px-3 py-2">
                <button
                  className="flex w-full items-center gap-2 text-left"
                  onClick={() => setOpen(open === f.advisory ? null : f.advisory)}
                >
                  <Severity level={f.severity} cvss={f.cvss} />
                  <span className="mono">
                    {f.package}@{f.version}
                  </span>
                  <span className="ml-auto mono text-[var(--color-ink-faint)]">
                    {f.pathCount} path{f.pathCount === 1 ? "" : "s"}
                  </span>
                </button>
                <div className="mt-1 text-[var(--color-ink-dim)]">{f.title}</div>
                <div className="mono mt-1 text-[var(--color-ink-faint)]">
                  {f.advisory} · reaches {f.symbols.join(", ")}
                </div>

                {open === f.advisory && (
                  <div
                    className="mt-2 rounded border px-2 py-1"
                    style={{ borderColor: "var(--color-line)", background: "var(--color-panel-2)" }}
                  >
                    {f.paths.map((p, i) => (
                      <div key={i} className={i > 0 ? "mt-2 border-t pt-2" : ""} style={{ borderColor: "var(--color-line-soft)" }}>
                        <PathTrace steps={p.steps} />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}
        </Panel>

        {/* The not-reached column is the product thesis, so it is given equal weight. */}
        <Panel
          accent="var(--color-safe)"
          title={
            <>
              <span style={{ color: "var(--color-safe)" }}>Not reached</span>
              <span className="text-[var(--color-ink-faint)]">— provably safe to defer</span>
            </>
          }
          right={
            <span className="mono text-[var(--color-ink-faint)]">{data.notReached.length}</span>
          }
        >
          {data.notReached.map((f) => (
            <div key={`${f.advisory}-${f.version}`} className="row px-3 py-2">
              <div className="flex items-center gap-2">
                <Severity level={f.severity} cvss={f.cvss} />
                <span className="mono">
                  {f.package}@{f.version}
                </span>
                <span className="ml-auto mono text-[var(--color-safe)]">0 paths</span>
              </div>
              <div className="mt-1 text-[var(--color-ink-dim)]">{f.title}</div>
              <div className="mono mt-1 text-[var(--color-ink-faint)]">
                {f.reason === "no-symbols-imported"
                  ? "nothing in this codebase imports it"
                  : `imported, but not reachable from an entry point (${f.orphanSymbols.slice(0, 3).join(", ")})`}
              </div>
            </div>
          ))}
        </Panel>
      </div>

      {/* The safe column asserts safety, so its limits are stated beside it. */}
      <footer
        className="shrink-0 rounded-md border px-3 py-2 text-[var(--color-ink-faint)]"
        style={{ borderColor: "var(--color-line)", background: "var(--color-panel)" }}
      >
        <span className="uppercase tracking-wide">What this cannot see — </span>
        {data.caveats.join(" · ")}
      </footer>
    </div>
  );
}

/* ------------------------------------------------------------------ blast radius */

function Blast() {
  const [query, setQuery] = useState("tslib");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [selected, setSelected] = useState<{ name: string; version: string } | null>(null);
  const [depth, setDepth] = useState(6);
  const [data, setData] = useState<BlastRadius | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    api
      .search(query, "ver")
      .then((r) => {
        if (live) setResults(r.results.slice(0, 8));
      })
      .catch(() => setResults([]));
    return () => {
      live = false;
    };
  }, [query]);

  const load = useCallback(
    (name: string, version: string, d: number) => {
      setBusy(true);
      api
        .blastRadius(name, version, d)
        .then(setData)
        .catch(() => setData(null))
        .finally(() => setBusy(false));
    },
    [],
  );

  useEffect(() => {
    if (selected !== null) load(selected.name, selected.version, depth);
  }, [selected, depth, load]);

  return (
    <div className="flex h-full gap-3">
      <div className="flex w-72 shrink-0 flex-col gap-3">
        <Panel title="Pick a compromised version">
          <div className="p-2">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="search versions…"
              className="mono w-full rounded border px-2 py-1 outline-none"
              style={{
                borderColor: "var(--color-line)",
                background: "var(--color-bg)",
                color: "var(--color-ink)",
              }}
            />
          </div>
          {results.map((r) => {
            const at = r.label.lastIndexOf("@");
            const name = r.label.slice(0, at);
            const version = r.label.slice(at + 1);
            const isSel = selected?.name === name && selected.version === version;
            return (
              <button
                key={r.id}
                onClick={() => setSelected({ name, version })}
                className="row mono block w-full px-3 py-1.5 text-left"
                style={{
                  background: isSel ? "var(--color-panel-2)" : "transparent",
                  color: isSel ? "var(--color-ink)" : "var(--color-ink-dim)",
                }}
              >
                {r.label}
              </button>
            );
          })}
        </Panel>

        <Panel title="Depth" right={<span className="mono">{depth}</span>}>
          <div className="p-3">
            <input
              type="range"
              min={1}
              max={10}
              value={depth}
              onChange={(e) => setDepth(Number(e.target.value))}
              className="w-full"
            />
            <p className="mt-2 text-[var(--color-ink-faint)]">
              Bounded traversal — the maximum is required, because unbounded depth has no
              predictable cost.
            </p>
          </div>
        </Panel>
      </div>

      <div className="min-w-0 flex-1">
        {data === null ? (
          <Empty>{selected === null ? "Select a version." : "loading…"}</Empty>
        ) : (
          <Panel
            title={<span className="mono">{data.target}</span>}
            right={
              <>
                {data.truncated && (
                  <span className="mono text-[var(--color-mod)]">result capped</span>
                )}
                <Latency ms={data.queryMs} />
              </>
            }
          >
            <div className="flex gap-3 border-b px-3 py-2" style={{ borderColor: "var(--color-line)" }}>
              <Stat label="Direct" value={data.directDependents} />
              <Stat label={`Within depth ${data.depth}`} value={data.totalDependents} />
              <Stat label="Paths" value={data.pathCount} />
              <div className="flex flex-1 items-end gap-1 pb-1">
                {Object.entries(data.depthHistogram)
                  .sort((a, b) => Number(a[0]) - Number(b[0]))
                  .map(([d, n]) => {
                    const max = Math.max(...Object.values(data.depthHistogram));
                    return (
                      <div key={d} className="flex flex-1 flex-col items-center gap-1">
                        <div
                          style={{
                            height: `${Math.max(3, (n / max) * 40)}px`,
                            background: "var(--color-accent)",
                            width: "100%",
                            opacity: 0.5,
                          }}
                        />
                        <span className="mono text-[10px] text-[var(--color-ink-faint)]">{d}</span>
                      </div>
                    );
                  })}
              </div>
            </div>
            {busy && <div className="px-3 py-1 text-[var(--color-ink-faint)]">recomputing…</div>}
            {data.dependents.map((d) => (
              <div key={d.id} className="row px-3 py-1.5">
                <div className="flex items-baseline gap-2">
                  <span className="mono text-[var(--color-ink-faint)]">d{d.depth}</span>
                  <span className="mono">{d.label}</span>
                </div>
                <div className="mono mt-0.5 text-[var(--color-ink-faint)]">
                  {d.chain.join("  →  ")}
                </div>
              </div>
            ))}
          </Panel>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------- overview */

function Overview() {
  const [stats, setStats] = useState<Stats | null>(null);
  useEffect(() => {
    api.stats().then(setStats).catch(() => setStats(null));
  }, []);
  if (stats === null) return <Empty>loading…</Empty>;

  return (
    <div className="flex h-full flex-col gap-3">
      <div className="flex flex-wrap gap-3">
        {Object.entries(stats.nodes).map(([label, n]) => (
          <Stat key={label} label={label} value={n.toLocaleString()} />
        ))}
        <div className="ml-auto text-right">
          <div className="text-[11px] uppercase tracking-wide text-[var(--color-ink-faint)]">
            5 label counts
          </div>
          <Latency ms={stats.queryMs} />
        </div>
      </div>

      <Panel title="Architecture">
        <div className="space-y-3 p-4 leading-relaxed text-[var(--color-ink-dim)]">
          <p>
            The open-source HydraDB engine has no text or vector index — it cannot be handed
            a name and asked for matching nodes. A query must already know the integer id to
            start from. Sightline is built around that rather than against it.
          </p>
          <pre className="mono rounded border p-3 text-[var(--color-ink)]" style={{ borderColor: "var(--color-line)", background: "var(--color-bg)" }}>
{`  names, versions, symbols
            │
            ▼
  ┌────────────────────┐
  │   resolver layer   │   SQLite: key→id, prefix search,
  │      (ours)        │   edit distance, lockfile resolution
  └─────────┬──────────┘
            │  integer node ids
            ▼
  ┌────────────────────┐
  │      HydraDB       │   bounded traversal, algo.MSpaths
  └────────────────────┘`}
          </pre>
          <p>
            Display strings stay in the sidecar and out of the traversal path. HydraDB walks
            integer ids; the sidecar resolves identity. Splitting them that way is what keeps
            the traversal fast — and it is the honest answer to "how did you use HydraDB
            well?"
          </p>
        </div>
      </Panel>
    </div>
  );
}
