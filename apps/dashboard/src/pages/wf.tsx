import { Clock, CornerDownRight, GitBranch, Hand, Octagon, PenLine, Play, Repeat, Send, Workflow, Zap } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Fragment } from "react";

/** Shared workflow display helpers: trigger text, durations and the execution diagram. */

export function triggerText(t: any): string {
  if (!t) return "manual";
  if (typeof t === "string") return t;
  if (t.type === "cron") return `cron ${t.cron ?? t.detail ?? ""}`.trim();
  if (t.type === "event") return `on ${t.event ?? t.detail ?? ""}`.trim();
  return [t.type, t.detail].filter(Boolean).join(" · ");
}

export function fmtDuration(ms?: number | string | null): string {
  if (ms === null || ms === undefined || ms === "") return "—";
  const n = Number(ms);
  if (!Number.isFinite(n)) return "—";
  if (n < 1000) return `${n} ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(1)} s`;
  if (n < 3_600_000) return `${Math.round(n / 60_000)} min`;
  return `${(n / 3_600_000).toFixed(1)} h`;
}

export const ACTIVITY_TONE: Record<string, "ok" | "danger" | "info" | undefined> = { succeeded: "ok", failed: "danger", running: "info" };

type NodeKind = "trigger" | "call" | "sub" | "wait" | "approval" | "set" | "stop" | "cond" | "each" | "code";
const ICON: Record<NodeKind, LucideIcon> = { trigger: Zap, call: Send, sub: Workflow, wait: Clock, approval: Hand, set: PenLine, stop: Octagon, cond: GitBranch, each: Repeat, code: Play };

export interface FlowNode {
  kind: NodeKind;
  text: string;
  when?: string;
}

/** Nodes for a catalog workflow from its spec (steps are generated descriptions). */
export function catalogNodes(spec: any): FlowNode[] {
  const nodes: FlowNode[] = [{ kind: "trigger", text: triggerText(spec.trigger) }];
  for (const s of (spec.steps ?? []) as string[]) {
    const text = String(s);
    const kind: NodeKind = text.startsWith("Approval gate")
      ? "approval"
      : text.startsWith("If ")
        ? "cond"
        : text.startsWith("For each")
          ? "each"
          : text.startsWith("Wait")
            ? "wait"
            : /^SW-\d{3}/.test(text)
              ? "sub"
              : /^(GET|POST|PUT|PATCH|DELETE) /.test(text)
                ? "call"
                : "code";
    nodes.push({ kind, text });
  }
  return nodes;
}

const condText = (c: any) => (c ? `${c.path} ${c.op}${c.value !== undefined ? ` ${JSON.stringify(c.value)}` : ""}` : undefined);

/** Nodes for a custom workflow straight from its definition. */
export function customNodes(def: any): FlowNode[] {
  const nodes: FlowNode[] = [{ kind: "trigger", text: triggerText(def?.trigger) }];
  for (const s of (def?.steps ?? []) as any[]) {
    const when = condText(s.when);
    switch (s.type) {
      case "call":
        nodes.push({ kind: "call", text: s.label || s.api || "API call", when });
        break;
      case "sub":
        nodes.push({ kind: "sub", text: `${s.workflow ?? "SW-???"}${s.label ? ` · ${s.label}` : ""}`, when });
        break;
      case "wait":
        nodes.push({ kind: "wait", text: `Wait ${fmtDuration((s.seconds ?? 0) * 1000)}${s.label ? ` · ${s.label}` : ""}`, when });
        break;
      case "approval":
        nodes.push({ kind: "approval", text: s.label || "Approval" });
        break;
      case "set":
        nodes.push({ kind: "set", text: `${s.var ?? "var"} = ${JSON.stringify(s.value ?? null).slice(0, 60)}`, when });
        break;
      case "stop":
        nodes.push({ kind: "stop", text: `Stop · ${s.status ?? ""}${s.reason ? ` · ${s.reason}` : ""}`, when });
        break;
      default:
        nodes.push({ kind: "code", text: String(s.type ?? "step") });
    }
  }
  return nodes;
}

export function FlowDiagram({ nodes }: { nodes: FlowNode[] }) {
  return (
    <div className="flow" role="list" aria-label="Execution diagram">
      {nodes.map((n, i) => {
        const Icon = ICON[n.kind];
        const cls = n.kind === "trigger" ? "trigger" : n.kind === "approval" ? "approval" : n.kind === "stop" ? "stop" : n.kind === "cond" ? "cond" : "";
        return (
          <Fragment key={i}>
            {i > 0 && <div className="edge" aria-hidden />}
            {n.when && (
              <div className="if">
                <CornerDownRight size={12} aria-hidden />
                <span className="mono">if {n.when}</span>
              </div>
            )}
            <div className={`node ${cls}`} role="listitem">
              {i > 0 && <span className="n">{i}</span>}
              <Icon size={16} aria-hidden />
              <span className="t">{n.text}</span>
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}
