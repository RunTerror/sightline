import type { ReactNode } from "react";

/** Live latency, shown everywhere. It is the most persuasive evidence we have. */
export const Latency = ({ ms, label }: { ms: number; label?: string }) => (
  <span className="mono text-[var(--color-ink-faint)] tabular-nums">
    {label ?? ""}
    {ms < 1 ? ms.toFixed(2) : ms.toFixed(1)} ms
  </span>
);

const SEVERITY_COLOR: Record<string, string> = {
  critical: "var(--color-crit)",
  high: "var(--color-high)",
  moderate: "var(--color-mod)",
  low: "var(--color-low)",
  unknown: "var(--color-ink-faint)",
};

export const Severity = ({ level, cvss }: { level: string; cvss?: number }) => (
  <span className="inline-flex items-center gap-1.5">
    <span
      className="inline-block h-1.5 w-1.5 rounded-full"
      style={{ background: SEVERITY_COLOR[level] ?? "var(--color-ink-faint)" }}
    />
    <span
      className="mono uppercase tracking-wide"
      style={{ color: SEVERITY_COLOR[level] ?? "var(--color-ink-faint)" }}
    >
      {level}
    </span>
    {cvss !== undefined && cvss > 0 && (
      <span className="mono text-[var(--color-ink-faint)]">{cvss.toFixed(1)}</span>
    )}
  </span>
);

export const Panel = ({
  title,
  right,
  children,
  accent,
}: {
  title: ReactNode;
  right?: ReactNode;
  children: ReactNode;
  accent?: string;
}) => (
  <section
    className="flex min-h-0 flex-col overflow-hidden rounded-md border"
    style={{
      borderColor: accent ?? "var(--color-line)",
      background: "var(--color-panel)",
    }}
  >
    <header
      className="flex shrink-0 items-center justify-between border-b px-3 py-2"
      style={{ borderColor: "var(--color-line)" }}
    >
      <div className="flex items-center gap-2 font-medium">{title}</div>
      <div className="flex items-center gap-3">{right}</div>
    </header>
    <div className="min-h-0 flex-1 overflow-auto">{children}</div>
  </section>
);

export const Stat = ({ label, value }: { label: string; value: ReactNode }) => (
  <div
    className="rounded-md border px-3 py-2"
    style={{ borderColor: "var(--color-line)", background: "var(--color-panel)" }}
  >
    <div className="text-[11px] uppercase tracking-wide text-[var(--color-ink-faint)]">
      {label}
    </div>
    <div className="mono mt-0.5 text-lg tabular-nums text-[var(--color-ink)]">{value}</div>
  </div>
);

export const Empty = ({ children }: { children: ReactNode }) => (
  <div className="px-3 py-6 text-center text-[var(--color-ink-faint)]">{children}</div>
);

/**
 * A resolved call path, rendered as an indented trace. This is the evidence, so it shows
 * the file and line at each hop rather than summarising.
 */
export const PathTrace = ({ steps }: { steps: { label: string; line?: number; kind?: string }[] }) => (
  <ol className="reveal mono space-y-0.5 py-1">
    {steps.map((step, i) => {
      const isLast = i === steps.length - 1;
      return (
        <li key={`${step.label}-${i}`} className="flex items-start gap-2 leading-5">
          <span
            className="select-none text-[var(--color-ink-faint)]"
            style={{ paddingLeft: `${i * 12}px` }}
          >
            {i === 0 ? "┌" : isLast ? "└→" : "├→"}
          </span>
          <span className={isLast ? "text-[var(--color-reached)]" : "text-[var(--color-ink)]"}>
            {step.label}
          </span>
          {step.line !== undefined && (
            <span className="text-[var(--color-ink-faint)]">:{step.line}</span>
          )}
          {step.kind === "module-init" && (
            <span className="text-[var(--color-ink-faint)]">(import executes module)</span>
          )}
        </li>
      );
    })}
  </ol>
);
