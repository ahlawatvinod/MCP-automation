import Anthropic from "@anthropic-ai/sdk";

/**
 * Normalised AI call failures. The SDK already retries 429/5xx/timeouts (maxRetries); what
 * reaches here is final. Messages are redacted before they are stored or shown.
 */
export type AiErrorCode =
  | "auth" // 401: key invalid or revoked
  | "permission" // 403: key lacks access (e.g. model not enabled for the org)
  | "billing" // 402
  | "not_found" // 404: unknown model id
  | "bad_request" // 400/413/422
  | "rate_limited" // 429
  | "overloaded" // 529 / 503
  | "server_error" // other 5xx
  | "timeout"
  | "connection"
  | "no_key"
  | "unknown";

export class AiError extends Error {
  constructor(
    readonly code: AiErrorCode,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "AiError";
  }
}

export interface ClassifiedError {
  code: AiErrorCode;
  status: number | null;
  /** Worth trying again later (the breaker / a person decides when). */
  transient: boolean;
  message: string;
}

const TRANSIENT = new Set<AiErrorCode>(["rate_limited", "overloaded", "server_error", "timeout", "connection"]);

export function classifyAiError(e: unknown, secrets: (string | null | undefined)[] = []): ClassifiedError {
  let code: AiErrorCode = "unknown";
  let status: number | null = null;
  if (e instanceof AiError) {
    code = e.code;
    status = e.status;
  } else if (e instanceof Anthropic.APIConnectionTimeoutError) code = "timeout";
  else if (e instanceof Anthropic.APIConnectionError) code = "connection";
  else if (e instanceof Anthropic.APIError) {
    status = typeof e.status === "number" ? e.status : null;
    if (e instanceof Anthropic.AuthenticationError) code = "auth";
    else if (e instanceof Anthropic.PermissionDeniedError) code = "permission";
    else if (e instanceof Anthropic.PaymentRequiredError) code = "billing";
    else if (e instanceof Anthropic.NotFoundError) code = "not_found";
    else if (e instanceof Anthropic.RateLimitError) code = "rate_limited";
    else if (e instanceof Anthropic.OverloadedError || e instanceof Anthropic.ServiceUnavailableError) code = "overloaded";
    else if (e instanceof Anthropic.GatewayTimeoutError || e instanceof Anthropic.RequestTimeoutError) code = "timeout";
    else if (e instanceof Anthropic.InternalServerError) code = "server_error";
    else if (status !== null && status >= 400 && status < 500) code = "bad_request";
  } else {
    // Plain errors (e.g. from a test double): use an explicit status/code if present.
    const x = e as { status?: unknown; code?: unknown };
    if (typeof x?.status === "number") status = x.status;
    if (typeof x?.code === "string" && isCode(x.code)) code = x.code;
    else if (status === 401) code = "auth";
    else if (status === 429) code = "rate_limited";
    else if (status !== null && status >= 500) code = "server_error";
  }
  const raw = e instanceof Error ? e.message : String(e);
  return { code, status, transient: TRANSIENT.has(code), message: redact(raw, secrets) };
}

function isCode(s: string): s is AiErrorCode {
  return ["auth", "permission", "billing", "not_found", "bad_request", "rate_limited", "overloaded", "server_error", "timeout", "connection", "no_key", "unknown"].includes(s);
}

/** Removes secrets and anything that looks like an Anthropic key from a message. */
export function redact(msg: string, secrets: (string | null | undefined)[] = []): string {
  let out = msg;
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("[redacted]");
  return out.replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]").slice(0, 300);
}
