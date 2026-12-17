import type { Def } from "../catalog/dsl.ts";

/**
 * Dependency-free 5-field cron matcher (minute hour day-of-month month day-of-week) with
 * time-zone support through Intl. Supports *, lists, ranges, steps (*\/n, a-b/n, a/n), and
 * 0 or 7 for Sunday. As in Vixie cron, when both day fields are restricted a date matches
 * either of them.
 */

export interface CronSpec {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

const RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function parseField(field: string, [min, max]: [number, number]): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) throw new Error(`invalid cron field "${field}"`);
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) throw new Error(`invalid cron step in "${field}"`);
    let lo: number;
    let hi: number;
    if (m[1] === "*") [lo, hi] = [min, max];
    else if (m[1]!.includes("-")) [lo, hi] = m[1]!.split("-").map(Number) as [number, number];
    else [lo, hi] = [Number(m[1]), m[2] ? max : Number(m[1])];
    if (lo < min || hi > max || lo > hi) throw new Error(`cron value out of range in "${field}"`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): CronSpec {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`cron expression needs 5 fields: "${expr}"`);
  const [minute, hour, dom, month, dow] = fields.map((f, i) => parseField(f, RANGES[i]!)) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  if (dow.has(7)) dow.add(0);
  return { minute, hour, dom, month, dow, domAny: fields[2] === "*", dowAny: fields[4] === "*" };
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const formatters = new Map<string, Intl.DateTimeFormat>();

function partsIn(date: Date, timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", minute: "numeric", hour: "numeric", day: "numeric", month: "numeric", weekday: "short" });
    formatters.set(timeZone, f);
  }
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { minute: Number(p.minute), hour: Number(p.hour) % 24, day: Number(p.day), month: Number(p.month), weekday: WEEKDAYS.indexOf(String(p.weekday)) };
}

/** Does the cron expression fire in the minute containing `date`, read in `timeZone`? */
export function cronMatches(expr: string | CronSpec, date: Date, timeZone = "UTC"): boolean {
  const c = typeof expr === "string" ? parseCron(expr) : expr;
  const t = partsIn(date, timeZone);
  if (!c.minute.has(t.minute) || !c.hour.has(t.hour) || !c.month.has(t.month)) return false;
  const domOk = c.dom.has(t.day);
  const dowOk = c.dow.has(t.weekday);
  if (c.domAny || c.dowAny) return domOk && dowOk;
  return domOk || dowOk;
}

/** Cron-triggered definitions due in the minute containing `date` (brand time zone). */
export function dueWorkflows(defs: Def[], date: Date, timeZone = "UTC"): Def[] {
  return defs.filter((d) => d.trigger.type === "cron" && cronMatches(d.trigger.detail, date, timeZone));
}
