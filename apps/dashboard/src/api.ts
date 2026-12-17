/**
 * API client. The session token lives in memory and sessionStorage (cleared with the tab),
 * is sent only as a bearer header, and is never logged.
 */
const KEY = "mikxx.session";
let token: string | null = sessionStorage.getItem(KEY);
const listeners = new Set<() => void>();

export function getToken() {
  return token;
}
export function setToken(t: string | null) {
  token = t;
  if (t) sessionStorage.setItem(KEY, t);
  else sessionStorage.removeItem(KEY);
  listeners.forEach((l) => l());
}
export function onAuthChange(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) {
    super(message);
  }
  get isPolicy() {
    return this.status === 422 && this.code.startsWith("policy.");
  }
}

/** 202 answers from approval-gated actions. */
export interface ApprovalPending {
  approval_required: true;
  approval_id: string;
  note?: string;
}
export function isApprovalPending(x: unknown): x is ApprovalPending {
  return typeof x === "object" && x !== null && (x as ApprovalPending).approval_required === true;
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: any = undefined;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (res.status === 401 && token) setToken(null);
  if (!res.ok) {
    const e = data?.error ?? {};
    throw new ApiError(res.status, e.code ?? "error", e.message ?? res.statusText, e.details);
  }
  return data as T;
}

export const get = <T = any>(p: string) => api<T>("GET", p);
export const post = <T = any>(p: string, b: unknown = {}) => api<T>("POST", p, b);
export const put = <T = any>(p: string, b: unknown = {}) => api<T>("PUT", p, b);
export const patch = <T = any>(p: string, b: unknown = {}) => api<T>("PATCH", p, b);
export const del = <T = any>(p: string) => api<T>("DELETE", p);

export const b = (brandId: string, rest: string) => `/v1/brands/${brandId}${rest}`;

/** Readable text for policy deny codes from the API. */
export const POLICY_TEXT: Record<string, string> = {
  "policy.platform_paused": "Outbound paused",
  "policy.brand_inactive": "Brand inactive",
  "policy.integration_disabled": "WhatsApp not activated",
  "policy.sandbox_recipient_not_allowed": "Sandbox: not a test number",
  "policy.missing_phone": "No WhatsApp number",
  "policy.opted_out": "Contact opted out",
  "policy.no_marketing_consent": "No marketing consent",
  "policy.outside_service_window": "24h window closed — use a template",
  "policy.template_required": "Approved template required",
  "policy.template_not_approved": "Template not approved",
  "policy.template_category_mismatch": "Template category mismatch",
  "policy.frequency_cap": "Weekly frequency cap reached",
  "policy.bulk_requires_approval": "Bulk send needs approval",
  "policy.credential_missing": "Credential missing",
};
