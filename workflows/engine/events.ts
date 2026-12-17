import { EVENT_NAMES, type Def } from "../catalog/dsl.ts";
import { getDef, MX_DEFS } from "../catalog/index.ts";

export { EVENT_NAMES };

/** MX workflow ids started by a platform event, in catalog order. */
export function workflowsForEvent(name: string, defs: Def[] = MX_DEFS): string[] {
  return defs.filter((d) => d.trigger.type === "event" && d.trigger.detail === name).map((d) => d.id);
}

/** Trigger of a workflow: { type, detail }. For event triggers, detail is the event name. */
export function triggerOf(id: string): { type: Def["trigger"]["type"]; detail: string } | undefined {
  const d = getDef(id);
  return d ? { type: d.trigger.type, detail: d.trigger.detail } : undefined;
}
