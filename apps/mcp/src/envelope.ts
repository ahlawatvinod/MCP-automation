import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ApiResult } from "./client.ts";

/**
 * Every tool answers with the same structured envelope, so a model can branch on
 * `status` without parsing prose:
 *  - ok                 the API did it (or returned the data)
 *  - approval_required  a person must approve in the Mikxx dashboard; poll mikxx_approvals_get
 *  - policy_denied      consent, window, template, budget or similar rule refused it (isError)
 *  - error              anything else (isError)
 */
export const ApprovalInfo = z.object({
  approval_id: z.string().describe("Approval request id"),
  poll_tool: z.literal("mikxx_approvals_get").describe("Tool to check the decision"),
  message: z.string().describe("What happens next"),
});

export const ErrorInfo = z.object({
  code: z.string().describe("Machine code, e.g. outside_service_window"),
  message: z.string(),
  http_status: z.number().int().optional(),
  guidance: z.string().optional().describe("What the model should do instead"),
  details: z.unknown().optional(),
});

export const Status = z.enum(["ok", "approval_required", "policy_denied", "error"]);

export function envelope<T extends z.ZodType>(data: T) {
  return z.object({
    status: Status,
    data: data.optional(),
    approval: ApprovalInfo.optional(),
    error: ErrorInfo.optional(),
  });
}

/** Loose record: API rows can gain columns without breaking the tool contract. */
export const Row = z.record(z.string(), z.unknown());
export const List = z.looseObject({ items: z.array(Row) });

/** Plain-language next steps for each policy refusal code returned by the API. */
export const POLICY_GUIDANCE: Record<string, string> = {
  platform_paused: "All outbound messaging is paused by a superadmin. Do not retry; tell the user.",
  brand_inactive: "This brand is suspended or archived. Do not retry.",
  integration_disabled: "WhatsApp is not activated for this brand. An administrator must configure and activate it.",
  sandbox_recipient_not_allowed: "The platform is in sandbox mode: only registered test numbers can receive messages. Do not retry with another number.",
  missing_phone: "The contact has no WhatsApp number. Add one with mikxx_contacts_create or ask the user.",
  opted_out: "The contact opted out. Do not message them; only customer-triggered utility or authentication templates are allowed.",
  no_marketing_consent: "No marketing opt-in is on record. Do not send marketing. Record consent only if the customer actually gave it, with evidence (mikxx_consent_record).",
  outside_service_window: "The 24-hour customer service window is closed. Use an APPROVED template (mikxx_messages_send with kind=template) instead of free text.",
  template_required: "Marketing content must be sent with an APPROVED MARKETING template, not free text.",
  template_not_approved: "The template is not APPROVED by Meta yet. Check mikxx_templates_list or request submission with mikxx_templates_request_submit.",
  template_category_mismatch: "The template category does not match the purpose. Use a MARKETING template for marketing and UTILITY/AUTHENTICATION otherwise.",
  frequency_cap: "This contact reached the weekly marketing limit. Do not retry this week.",
  bulk_requires_approval: "Bulk marketing needs an approved campaign. Use mikxx_campaigns_create_draft then mikxx_campaigns_request_launch.",
  credential_missing: "The brand has no access token for this integration. An administrator must add it in the dashboard.",
};

const MAX_TEXT = 24_000;

function text(obj: unknown): string {
  const s = JSON.stringify(obj, null, 2);
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}\n… (truncated; narrow the query with limit/filters)` : s;
}

/** Tool data is always an object: arrays become {items}, scalars {value}. */
function asRecord(v: unknown): Record<string, unknown> {
  if (Array.isArray(v)) return { items: v };
  if (v && typeof v === "object") return v as Record<string, unknown>;
  return v === undefined || v === null ? {} : { value: v };
}

export function toToolResult(r: ApiResult): CallToolResult {
  switch (r.kind) {
    case "ok": {
      const structured = { status: "ok" as const, data: asRecord(r.data) };
      return { content: [{ type: "text", text: text(r.data) }], structuredContent: structured };
    }
    case "approval": {
      const structured = {
        status: "approval_required" as const,
        data: asRecord(r.data),
        approval: {
          approval_id: r.approvalId,
          poll_tool: "mikxx_approvals_get" as const,
          message:
            "Nothing has been executed yet. A person with approval rights must approve this request in the Mikxx dashboard. " +
            "Tell the user it is waiting for approval; check later with mikxx_approvals_get. Do not try to work around the approval.",
        },
      };
      return { content: [{ type: "text", text: `APPROVAL REQUIRED (id ${r.approvalId}). ${structured.approval.message}` }], structuredContent: structured };
    }
    case "policy": {
      const structured = {
        status: "policy_denied" as const,
        error: { code: r.code, message: r.message, http_status: 422, guidance: POLICY_GUIDANCE[r.code], details: r.details },
      };
      return {
        isError: true,
        content: [{ type: "text", text: `POLICY DENIED (${r.code}): ${r.message}${structured.error.guidance ? `\nNext step: ${structured.error.guidance}` : ""}` }],
        structuredContent: structured,
      };
    }
    case "error": {
      const structured = { status: "error" as const, error: { code: r.code, message: r.message, http_status: r.status, details: r.details } };
      return { isError: true, content: [{ type: "text", text: `ERROR ${r.status} ${r.code}: ${r.message}` }], structuredContent: structured };
    }
  }
}

export function localError(code: string, message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: `ERROR ${code}: ${message}` }],
    structuredContent: { status: "error", error: { code, message } },
  };
}
