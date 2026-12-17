import { z } from "zod";
import { badRequest } from "./errors.ts";

/**
 * Request validation uses zod inside handlers (one source of truth); the same schemas are
 * converted to JSON Schema for the OpenAPI document. Fastify's own validator is disabled
 * in app.ts, so the JSON Schema here is documentation only.
 */
export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw badRequest(
      "Invalid request",
      r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    );
  }
  return r.data;
}

export function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const js = z.toJSONSchema(schema, { unrepresentable: "any", io: "input" }) as Record<string, unknown>;
  delete js.$schema;
  return js;
}

export const Uuid = z.string().uuid();
export const BrandParams = z.object({ brandId: Uuid });
export const IdParams = z.object({ brandId: Uuid, id: Uuid });
export const Paging = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

/** Route documentation shorthand. */
export function doc(tag: string, summary: string, parts: { body?: z.ZodType; query?: z.ZodType; params?: z.ZodType } = {}) {
  return {
    tags: [tag],
    summary,
    security: [{ bearer: [] }],
    ...(parts.body ? { body: jsonSchema(parts.body) } : {}),
    ...(parts.query ? { querystring: jsonSchema(parts.query) } : {}),
    ...(parts.params ? { params: jsonSchema(parts.params) } : {}),
  };
}
