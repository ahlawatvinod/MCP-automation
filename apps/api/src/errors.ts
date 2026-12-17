export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string, details?: unknown) => new HttpError(400, "bad_request", msg, details);
export const unauthorized = (msg = "Authentication required") => new HttpError(401, "unauthorized", msg);
export const forbidden = (msg = "Not allowed") => new HttpError(403, "forbidden", msg);
export const notFound = (what = "Resource") => new HttpError(404, "not_found", `${what} not found`);
export const conflict = (msg: string, details?: unknown) => new HttpError(409, "conflict", msg, details);
/** Policy refused the action (consent, window, template, budget...). */
export const policyDenied = (code: string, msg: string, details?: unknown) => new HttpError(422, `policy.${code}`, msg, details);
