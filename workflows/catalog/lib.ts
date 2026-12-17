import type { Ctx } from "./dsl.ts";

/**
 * Small helpers for step functions. Step functions get API bodies of unknown shape, so the
 * helpers are defensive: a missing list is an empty list, a missing number is the default.
 */

/** Thrown by a step function to end the whole workflow early. */
export class StopWorkflow extends Error {
  constructor(
    readonly status: "succeeded" | "blocked",
    readonly reason: string,
    readonly output?: unknown,
  ) {
    super(reason);
    this.name = "StopWorkflow";
  }
}

/** End the workflow successfully (nothing to do). */
export function done(reason: string, output?: unknown): never {
  throw new StopWorkflow("succeeded", reason, output ?? { reason });
}

/** End the workflow as blocked (a rule or a person said no). */
export function block(reason: string, output?: unknown): never {
  throw new StopWorkflow("blocked", reason, output ?? { reason });
}

/** The list inside an API body: the body itself, .items or .data. */
export function list<T = any>(body: unknown): T[] {
  if (Array.isArray(body)) return body as T[];
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    if (Array.isArray(b.items)) return b.items as T[];
    if (Array.isArray(b.data)) return b.data as T[];
  }
  return [];
}

export function num(v: unknown, fallback = 0): number {
  const n = typeof v === "string" && v.trim() === "" ? NaN : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function obj(v: unknown): Record<string, any> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {};
}

/** Hours between an ISO date and now (Infinity when the date is missing or invalid). */
export function hoursSince(iso: unknown, now: Date): number {
  const t = typeof iso === "string" || iso instanceof Date ? new Date(iso).getTime() : NaN;
  return Number.isFinite(t) ? (now.getTime() - t) / 3_600_000 : Infinity;
}

export function countBy<T>(items: T[], key: (t: T) => unknown): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of items) {
    const k = String(key(i) ?? "unknown");
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

/** Hour (0-23), minute and weekday (0=Sunday) of a date in a time zone. */
export function zonedParts(date: Date, timeZone: string): { hour: number; minute: number; weekday: number; day: number; month: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
    day: "numeric",
    month: "numeric",
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "0";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { hour: Number(get("hour")) % 24, minute: Number(get("minute")), weekday, day: Number(get("day")), month: Number(get("month")) };
}

export function brandTimezone(c: Ctx): string {
  const tz = c.vars.brand?.timezone ?? c.input.timezone ?? c.config.timezone;
  return typeof tz === "string" && tz ? tz : "UTC";
}

/** Inbox item for SW-008. */
export function alert(title: string, message: unknown, priority: "low" | "normal" | "high" | "urgent" = "normal") {
  return { title, message: typeof message === "string" ? message : JSON.stringify(message).slice(0, 4000), priority };
}

/** First value that is a non-empty string. */
export function firstId(...vals: unknown[]): string | undefined {
  for (const v of vals) if (typeof v === "string" && v) return v;
  return undefined;
}
