import type { Permission } from "@mikxx/core";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { HttpMethod, MikxxClient } from "./client.ts";
import { envelope, localError, toToolResult } from "./envelope.ts";

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ApiCallSpec {
  method: HttpMethod;
  /** Path with {brandId} and {name} placeholders filled from the arguments. */
  path: string;
  body?: Record<string, unknown>;
  query?: Record<string, unknown>;
}

export interface ToolDef<I extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  area: string;
  description: string;
  /** Scope the brand's MCP key needs (see packages/core/src/rbac.ts). */
  scope: Permission;
  /** Approval actions (ACTION_RULES keys) this tool can create. Empty = acts directly. */
  approvalActions: string[];
  annotations: ToolAnnotations;
  input: I;
  data: z.ZodType;
  call: (args: z.infer<I>) => ApiCallSpec;
}

export function defineTool<I extends z.ZodObject>(def: ToolDef<I>): ToolDef<I> {
  return def;
}

export const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
export const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
/** Creates an approval request only; nothing leaves the platform until a person approves. */
export const REQUEST: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
/** Reaches people outside the platform (e.g. sends a WhatsApp message). */
export const OUTBOUND: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const seg = (v: unknown) => encodeURIComponent(String(v));

/** Fills {placeholders}; {brandId} comes from the key, everything else from the arguments. */
export function fillPath(template: string, brandId: string | null, args: Record<string, unknown>): string {
  return template.replace(/\{(\w+)\}/g, (_m, key: string) => {
    if (key === "brandId") {
      if (!brandId) throw new Error("This tool needs a brand-scoped key");
      return seg(brandId);
    }
    const v = args[key];
    if (v === undefined || v === null || v === "") throw new Error(`Missing path parameter ${key}`);
    return seg(v);
  });
}

export function outputSchemaFor(def: ToolDef) {
  return envelope(def.data);
}

export async function runTool(client: MikxxClient, def: ToolDef, args: Record<string, unknown>): Promise<CallToolResult> {
  let spec: ApiCallSpec;
  let path: string;
  try {
    spec = def.call(args as never);
    const brandId = spec.path.includes("{brandId}") ? await client.brandId() : null;
    path = fillPath(spec.path, brandId, args);
  } catch (e) {
    return localError("invalid_call", (e as Error).message);
  }
  const body = spec.body ? Object.fromEntries(Object.entries(spec.body).filter(([, v]) => v !== undefined)) : undefined;
  const result = await client.request(spec.method, path, { body, query: spec.query });
  return toToolResult(result);
}

/** Shared input fragments. */
export const Id = (what: string) => z.string().uuid().describe(`${what} id (UUID)`);
export const Limit = z.number().int().min(1).max(200).default(50).describe("Maximum rows to return (1-200)");
export const Offset = z.number().int().min(0).default(0).describe("Rows to skip, for paging");
