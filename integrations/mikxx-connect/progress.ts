/*
 * MIKXX progress contract, schema 1: the `progress` report category.
 *
 * One file, no dependencies. The website builds a report with it and
 * mikxx.com validates incoming reports with the same `parseProgressReport`,
 * so the two sides can't disagree about the shape.
 *
 * Honesty rules, enforced on both sides:
 * - A status follows from the task counts. EMPTY has nothing done, COMPLETED
 *   has nothing pending, UNDER_PROCESS is everything in between.
 * - FINALIZED is COMPLETED plus proof: at least one passing test, no failing
 *   test, at least one piece of evidence and a finalizedAt date. A report that
 *   claims FINALIZED without all four is refused, not quietly downgraded.
 * - Anything not measured is null. Never 0.
 * - Aggregates only: IDs, counts, statuses, dates and evidence references.
 *   No customer, medical or financial records and no credentials.
 */

export const PROGRESS_SCHEMA_VERSION = 1;

export const STATUSES = ["EMPTY", "UNDER_PROCESS", "COMPLETED", "FINALIZED"] as const;
export type Status = (typeof STATUSES)[number];

/**
 * The universal modules. A website enables the ones that apply. The list is
 * advice, not a gate: any lowercase id is accepted, so a future module needs
 * no new SDK or server release, only a label here when it's convenient.
 */
export const UNIVERSAL_MODULES: Record<string, string> = {
  "website-development": "Website development",
  "master-data": "Master data management",
  seo: "SEO",
  "testing-qa": "Testing and QA",
  "mobile-android": "Android development",
  "mobile-ios": "iOS development",
  "mobile-apps": "Mobile apps (Android and iOS, shared code)",
  "ads-media": "Image and video advertisements",
  "social-media": "Social media",
  content: "Content management",
  "crm-leads": "Lead generation and CRM",
  "sales-marketing": "Sales and marketing",
  "call-centre": "Call centre",
  support: "Customer support",
  "legal-compliance": "Legal and compliance",
  "finance-accounting": "Finance and accounting",
  "billing-payments": "Billing, subscriptions and payments",
  hr: "HR and employee management",
  "dev-tooling": "APIs, plugins, libraries, repositories, tools, skills and MCP servers",
  "ai-automation": "AI agents and automation",
  "security-performance": "Security and performance",
  "backup-dr": "Backup and disaster recovery",
};

export const moduleLabel = (id: string) => UNIVERSAL_MODULES[id] ?? id;

export type Tasks = { total: number; completed: number; pending: number };
export type Tests = { passed: number; failed: number; skipped: number; ranAt: string | null };
export type Money = { amount: number; currency: string };

export type FeatureProgress = {
  id: string;
  status: Status;
  tasks: Tasks;
};

export type ModuleProgress = {
  id: string;
  enabled: boolean;
  status: Status;
  tasks: Tasks;
  features: FeatureProgress[];
  /** Task IDs still open, so mikxx.com can show what is left. Capped at 200. */
  pendingTaskIds: string[];
  lastModified: string | null;
  lastChecked: string | null;
  finalizedAt: string | null;
  tests: Tests | null;
  /** References only: a commit, a log path, a test report URL. Never the data itself. */
  evidence: string[];
  blockers: string[];
  nextActions: string[];
};

export type ProgressData = {
  progressSchemaVersion: 1;
  sdkVersion: string;
  status: Status;
  tasks: Tasks;
  modules: ModuleProgress[];
  tests: Tests | null;
  repository: { url: string | null; branch: string | null; commit: string | null; dirty: boolean | null };
  build: { status: "passed" | "failed" | "unknown"; at: string | null };
  deployment: { status: "deployed" | "not-deployed" | "failed" | "unknown"; environment: string | null; at: string | null };
  integration: { installed: boolean; verified: boolean; verifiedAt: string | null };
  /** Spend that actually happened, per currency. Empty when unknown. */
  costs: Money[];
  /** Business KPIs by name; null where unmeasured. */
  kpis: Record<string, number | null>;
  errors: string[];
  blockers: string[];
  nextActions: string[];
  lastModified: string | null;
  lastChecked: string;
};

/* ---------- Deriving honest statuses ---------- */

export function tasksOf(total: number, completed: number): Tasks {
  return { total, completed, pending: total - completed };
}

export function sumTasks(list: Tasks[]): Tasks {
  return list.reduce((a, t) => tasksOf(a.total + t.total, a.completed + t.completed), tasksOf(0, 0));
}

/** True when the proof needed for FINALIZED is all there. */
export function canFinalize(tasks: Tasks, tests: Tests | null, evidence: string[], finalizedAt: string | null) {
  return (
    tasks.total > 0 &&
    tasks.pending === 0 &&
    !!tests &&
    tests.passed > 0 &&
    tests.failed === 0 &&
    evidence.length > 0 &&
    !!finalizedAt
  );
}

/**
 * The status the counts and proof support. Asking for FINALIZED without the
 * proof gives COMPLETED: the website never has to guess.
 */
export function deriveStatus(
  tasks: Tasks,
  finalize?: { tests: Tests | null; evidence: string[]; finalizedAt: string | null },
): Status {
  if (tasks.completed === 0) return "EMPTY";
  if (tasks.pending > 0) return "UNDER_PROCESS";
  if (finalize && canFinalize(tasks, finalize.tests, finalize.evidence, finalize.finalizedAt)) return "FINALIZED";
  return "COMPLETED";
}

/* ---------- Validation (both sides) ---------- */

const ID = /^[a-z0-9][a-z0-9._:-]{0,79}$/i;
const MODULE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const MAX_MODULES = 60;
const MAX_FEATURES = 400;
const MAX_LIST = 50;
const MAX_TASK_IDS = 200;
const MAX_TEXT = 300;

type Out<T> = { ok: true; data: T } | { ok: false; errors: string[] };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isDate = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v));
const isDateOrNull = (v: unknown) => v === null || isDate(v);

function texts(v: unknown, where: string, errors: string[], max = MAX_LIST): string[] {
  if (!Array.isArray(v)) {
    errors.push(`${where} must be a list.`);
    return [];
  }
  if (v.length > max) errors.push(`${where} has more than ${max} entries.`);
  if (v.some((s) => typeof s !== "string" || s.length > MAX_TEXT)) errors.push(`${where} entries must be text up to ${MAX_TEXT} characters.`);
  return v as string[];
}

function tasks(v: unknown, where: string, errors: string[]): Tasks | null {
  if (!isObj(v) || !isInt(v.total) || !isInt(v.completed) || !isInt(v.pending)) {
    errors.push(`${where} must be { total, completed, pending } whole numbers.`);
    return null;
  }
  if (v.completed + v.pending !== v.total) errors.push(`${where}: completed + pending must equal total.`);
  return v as Tasks;
}

function tests(v: unknown, where: string, errors: string[]): Tests | null {
  if (v === null) return null;
  if (!isObj(v) || !isInt(v.passed) || !isInt(v.failed) || !isInt(v.skipped) || !isDateOrNull(v.ranAt)) {
    errors.push(`${where} must be null or { passed, failed, skipped, ranAt }.`);
    return null;
  }
  return v as Tests;
}

/** Checks a status against the counts and, for FINALIZED, the proof. */
function statusFits(
  status: unknown,
  t: Tasks | null,
  where: string,
  errors: string[],
  proof?: { tests: Tests | null; evidence: string[]; finalizedAt: string | null },
) {
  if (!STATUSES.includes(status as Status)) {
    errors.push(`${where}.status must be one of ${STATUSES.join(", ")}.`);
    return;
  }
  if (!t) return;
  const s = status as Status;
  if (s === "EMPTY" && t.completed > 0) errors.push(`${where}: EMPTY but ${t.completed} tasks are completed.`);
  if (s === "UNDER_PROCESS" && (t.completed === 0 || t.pending === 0)) errors.push(`${where}: UNDER_PROCESS needs some tasks done and some pending.`);
  if ((s === "COMPLETED" || s === "FINALIZED") && (t.total === 0 || t.pending > 0)) errors.push(`${where}: ${s} with ${t.pending} of ${t.total} tasks pending.`);
  if (s === "FINALIZED") {
    if (!proof) errors.push(`${where}: FINALIZED isn't allowed here.`);
    else if (!canFinalize(t, proof.tests, proof.evidence, proof.finalizedAt)) {
      errors.push(`${where}: FINALIZED needs passing tests with no failures, evidence and finalizedAt.`);
    }
  }
}

export function parseProgressReport(input: unknown): Out<ProgressData> {
  const errors: string[] = [];
  if (!isObj(input)) return { ok: false, errors: ["data must be an object."] };
  const d = input;
  if (d.progressSchemaVersion !== PROGRESS_SCHEMA_VERSION) errors.push(`progressSchemaVersion must be ${PROGRESS_SCHEMA_VERSION}.`);
  if (typeof d.sdkVersion !== "string" || !/^\d+\.\d+\.\d+/.test(d.sdkVersion)) errors.push("sdkVersion must be a version like 2.0.0.");
  if (!isDate(d.lastChecked)) errors.push("lastChecked must be an ISO date.");
  if (!isDateOrNull(d.lastModified)) errors.push("lastModified must be an ISO date or null.");

  const total = tasks(d.tasks, "tasks", errors);
  const projectTests = tests(d.tests, "tests", errors);

  if (!Array.isArray(d.modules)) errors.push("modules must be a list.");
  const modules = Array.isArray(d.modules) ? d.modules : [];
  if (modules.length > MAX_MODULES) errors.push(`At most ${MAX_MODULES} modules.`);
  const seen = new Set<string>();
  let featureCount = 0;
  const enabledTasks: Tasks[] = [];
  modules.forEach((m, i) => {
    const where = `modules[${i}]`;
    if (!isObj(m)) return void errors.push(`${where} must be an object.`);
    if (typeof m.id !== "string" || !MODULE_ID.test(m.id)) errors.push(`${where}.id must be lowercase letters, digits and hyphens.`);
    else if (seen.has(m.id)) errors.push(`${where}.id ${m.id} appears twice.`);
    else seen.add(m.id);
    if (typeof m.enabled !== "boolean") errors.push(`${where}.enabled must be true or false.`);
    const t = tasks(m.tasks, `${where}.tasks`, errors);
    if (t && m.enabled === true) enabledTasks.push(t);
    const mt = tests(m.tests, `${where}.tests`, errors);
    const evidence = texts(m.evidence, `${where}.evidence`, errors);
    texts(m.blockers, `${where}.blockers`, errors);
    texts(m.nextActions, `${where}.nextActions`, errors);
    const ids = texts(m.pendingTaskIds, `${where}.pendingTaskIds`, errors, MAX_TASK_IDS);
    if (ids.some((x) => !ID.test(x))) errors.push(`${where}.pendingTaskIds must be short identifiers.`);
    for (const k of ["lastModified", "lastChecked", "finalizedAt"]) if (!isDateOrNull(m[k])) errors.push(`${where}.${k} must be an ISO date or null.`);
    statusFits(m.status, t, where, errors, { tests: mt, evidence, finalizedAt: (m.finalizedAt as string | null) ?? null });
    if (!Array.isArray(m.features)) return void errors.push(`${where}.features must be a list.`);
    featureCount += m.features.length;
    m.features.forEach((f, j) => {
      const fw = `${where}.features[${j}]`;
      if (!isObj(f)) return void errors.push(`${fw} must be an object.`);
      if (typeof f.id !== "string" || !ID.test(f.id)) errors.push(`${fw}.id must be a short identifier.`);
      const ft = tasks(f.tasks, `${fw}.tasks`, errors);
      // A feature can't be finalized on its own: only a module carries the proof.
      statusFits(f.status, ft, fw, errors);
    });
  });
  if (featureCount > MAX_FEATURES) errors.push(`At most ${MAX_FEATURES} features in all.`);

  if (total && enabledTasks.length) {
    const s = sumTasks(enabledTasks);
    if (s.total !== total.total || s.completed !== total.completed) {
      errors.push(`tasks must equal the sum over enabled modules (${s.completed}/${s.total}).`);
    }
  }
  // The project is FINALIZED only when every enabled module is.
  const enabled = modules.filter((m) => isObj(m) && m.enabled === true) as Record<string, unknown>[];
  if (d.status === "FINALIZED") {
    statusFits("COMPLETED", total, "project", errors);
    const proven = !!projectTests && projectTests.passed > 0 && projectTests.failed === 0;
    if (!enabled.length || !enabled.every((m) => m.status === "FINALIZED") || !proven) {
      errors.push("project: FINALIZED needs every enabled module FINALIZED and passing project tests with no failures.");
    }
  } else statusFits(d.status, total, "project", errors);

  const repo = d.repository;
  if (!isObj(repo)) errors.push("repository must be { url, branch, commit, dirty }.");
  else {
    if (repo.url !== null && (typeof repo.url !== "string" || !/^https:\/\//.test(repo.url))) errors.push("repository.url must be an https URL or null.");
    if (repo.commit !== null && (typeof repo.commit !== "string" || !/^[0-9a-f]{7,40}$/.test(repo.commit))) errors.push("repository.commit must be a git commit id or null.");
    if (repo.branch !== null && typeof repo.branch !== "string") errors.push("repository.branch must be text or null.");
    if (repo.dirty !== null && typeof repo.dirty !== "boolean") errors.push("repository.dirty must be true, false or null.");
  }
  const build = d.build;
  if (!isObj(build) || !["passed", "failed", "unknown"].includes(build.status as string) || !isDateOrNull(build.at)) errors.push("build must be { status: passed|failed|unknown, at }.");
  const dep = d.deployment;
  if (!isObj(dep) || !["deployed", "not-deployed", "failed", "unknown"].includes(dep.status as string) || !isDateOrNull(dep.at)) {
    errors.push("deployment must be { status: deployed|not-deployed|failed|unknown, environment, at }.");
  }
  const integ = d.integration;
  if (!isObj(integ) || typeof integ.installed !== "boolean" || typeof integ.verified !== "boolean" || !isDateOrNull(integ.verifiedAt)) {
    errors.push("integration must be { installed, verified, verifiedAt }.");
  } else if (integ.verified && (!integ.installed || !integ.verifiedAt)) errors.push("integration can't be verified without being installed and a verifiedAt date.");

  if (!Array.isArray(d.costs) || d.costs.some((c) => !isObj(c) || typeof c.amount !== "number" || !Number.isFinite(c.amount) || typeof c.currency !== "string" || !/^[A-Z]{3}$/.test(c.currency))) {
    errors.push("costs must be a list of { amount, currency } with a 3-letter currency.");
  }
  if (!isObj(d.kpis) || Object.values(d.kpis).some((v) => v !== null && (typeof v !== "number" || !Number.isFinite(v)))) errors.push("kpis must map names to numbers or null.");
  else if (Object.keys(d.kpis).length > MAX_LIST) errors.push(`At most ${MAX_LIST} kpis.`);
  texts(d.errors, "errors", errors);
  texts(d.blockers, "blockers", errors);
  texts(d.nextActions, "nextActions", errors);

  return errors.length ? { ok: false, errors } : { ok: true, data: d as unknown as ProgressData };
}

/* ---------- Building a report ---------- */

export type ModuleInput = {
  id: string;
  enabled?: boolean;
  features?: { id: string; total: number; completed: number }[];
  /** Used when there are no features. */
  total?: number;
  completed?: number;
  pendingTaskIds?: string[];
  lastModified?: string | null;
  lastChecked?: string | null;
  tests?: Tests | null;
  evidence?: string[];
  blockers?: string[];
  nextActions?: string[];
  /** Ask for FINALIZED. Granted only if the proof is there. */
  finalize?: { finalizedAt: string };
};

export type ProgressInput = {
  sdkVersion: string;
  modules: ModuleInput[];
  tests?: Tests | null;
  repository?: Partial<ProgressData["repository"]>;
  build?: ProgressData["build"];
  deployment?: ProgressData["deployment"];
  integration?: ProgressData["integration"];
  costs?: Money[];
  kpis?: Record<string, number | null>;
  errors?: string[];
  blockers?: string[];
  nextActions?: string[];
  now?: Date;
};

const cap = (list: string[] | undefined, n = MAX_LIST) => (list ?? []).slice(0, n).map((s) => s.slice(0, MAX_TEXT));

/** Builds a report whose statuses are derived, never claimed. */
export function buildProgress(input: ProgressInput): ProgressData {
  const now = (input.now ?? new Date()).toISOString();
  const modules: ModuleProgress[] = input.modules.map((m) => {
    const features: FeatureProgress[] = (m.features ?? []).map((f) => {
      const t = tasksOf(f.total, f.completed);
      return { id: f.id, status: deriveStatus(t), tasks: t };
    });
    const t = features.length ? sumTasks(features.map((f) => f.tasks)) : tasksOf(m.total ?? 0, m.completed ?? 0);
    const tests = m.tests ?? null;
    const evidence = cap(m.evidence);
    const finalizedAt = m.finalize?.finalizedAt ?? null;
    const status = deriveStatus(t, m.finalize ? { tests, evidence, finalizedAt } : undefined);
    return {
      id: m.id,
      enabled: m.enabled ?? true,
      status,
      tasks: t,
      features,
      pendingTaskIds: cap(m.pendingTaskIds, MAX_TASK_IDS),
      lastModified: m.lastModified ?? null,
      lastChecked: m.lastChecked ?? now,
      finalizedAt: status === "FINALIZED" ? finalizedAt : null,
      tests,
      evidence,
      blockers: cap(m.blockers),
      nextActions: cap(m.nextActions),
    };
  });
  const enabled = modules.filter((m) => m.enabled);
  const total = sumTasks(enabled.map((m) => m.tasks));
  const allFinal = enabled.length > 0 && enabled.every((m) => m.status === "FINALIZED");
  let status = deriveStatus(total);
  if (status === "COMPLETED" && allFinal && input.tests && input.tests.passed > 0 && input.tests.failed === 0) status = "FINALIZED";
  const dates = modules.map((m) => m.lastModified).filter(Boolean) as string[];
  return {
    progressSchemaVersion: 1,
    sdkVersion: input.sdkVersion,
    status,
    tasks: total,
    modules,
    tests: input.tests ?? null,
    repository: { url: null, branch: null, commit: null, dirty: null, ...input.repository },
    build: input.build ?? { status: "unknown", at: null },
    deployment: input.deployment ?? { status: "unknown", environment: null, at: null },
    integration: input.integration ?? { installed: true, verified: false, verifiedAt: null },
    costs: input.costs ?? [],
    kpis: input.kpis ?? {},
    errors: cap(input.errors),
    blockers: cap(input.blockers),
    nextActions: cap(input.nextActions),
    lastModified: dates.length ? dates.sort().at(-1)! : null,
    lastChecked: now,
  };
}
