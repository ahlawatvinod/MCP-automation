import { randomBytes, timingSafeEqual } from "node:crypto";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, { type FastifyInstance } from "fastify";
import { makeAuthenticate } from "./auth.ts";
import type { Deps } from "./deps.ts";
import { HttpError } from "./errors.ts";
import { ROUTES } from "./routes/index.ts";

declare module "fastify" {
  interface FastifyInstance {
    deps: Deps;
    authenticate: ReturnType<typeof makeAuthenticate>;
    internalSecret: string;
  }
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export interface BuildOptions {
  deps: Deps;
  logger?: boolean;
}

export async function buildApp({ deps, logger = false }: BuildOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: logger
      ? { level: "info", redact: ["req.headers.authorization", "req.headers.cookie", "req.headers['x-hub-signature-256']", "req.body.secret", "req.body.password", "req.body.token", "req.body.client_secret", "req.body.refresh_token", "req.body.code", "req.body.code_verifier", "req.body.api_key", "req.body.input.token", "req.body.input.secret", "req.body.input.api_key", "req.body.input.app_secret", "req.body.input.password", "req.body.input.access_token"] }
      : false,
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: true,
  });

  // Keep the raw body: Meta webhook signatures are computed over the exact bytes.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
    req.rawBody = body as Buffer;
    if ((body as Buffer).length === 0) return done(null, undefined);
    try {
      done(null, JSON.parse((body as Buffer).toString("utf8")));
    } catch {
      done(new HttpError(400, "bad_json", "Body is not valid JSON"), undefined);
    }
  });

  // OAuth token, revocation and registration endpoints take form bodies (RFC 6749); nothing else does.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 64 * 1024 }, (req, body, done) => {
    if (!req.url.startsWith("/oauth/")) return done(new HttpError(415, "unsupported_media_type", "Send JSON"), undefined);
    const out: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(body as string)) if (!(k in out)) out[k] = v;
    done(null, out);
  });

  // zod validates inside handlers; JSON Schemas on routes are for the OpenAPI document only.
  app.setValidatorCompiler(() => (data) => ({ value: data }));

  app.decorate("deps", deps);
  app.decorate("authenticate", makeAuthenticate(deps.db));

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, { origin: deps.config.CORS_ORIGINS.split(",").map((s) => s.trim()), credentials: false });
  // The workflow engine calls the API in-process; its requests carry a per-process secret
  // that never leaves memory, so they skip the per-IP limit (the worker's queue concurrency
  // bounds them). Webhooks are exempt because Meta retries and bursts by design.
  const internalSecret = randomBytes(32).toString("hex");
  app.decorate("internalSecret", internalSecret);
  await app.register(rateLimit, {
    max: 300,
    timeWindow: "1 minute",
    allowList: (req) => req.url.startsWith("/webhooks/") || safeEqual(req.headers["x-mikxx-internal"], internalSecret),
  });
  await app.register(jwt, { secret: deps.config.JWT_SECRET, sign: { expiresIn: deps.config.JWT_TTL } });

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Mikxx Universal MCP Automation Platform API",
        version: "0.1.0",
        description:
          "Multi-tenant API for WhatsApp, Meta, Claude and the built-in workflow engine. Every brand-scoped route lives under /v1/brands/{brandId}. " +
          "Actions that spend money, reach many people, publish, or change administration return 202 with an approval request instead of acting.",
      },
      servers: [{ url: deps.config.PUBLIC_BASE_URL }],
      components: { securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "Dashboard JWT or machine API key (mkx_...)" } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const e = err as { statusCode?: number; code?: string; message?: string };
    if (e.statusCode && e.statusCode < 500) {
      return reply.status(e.statusCode).send({ error: { code: e.code ?? "error", message: e.message ?? "Request failed" } });
    }
    req.log.error({ err }, "unhandled error");
    return reply.status(500).send({ error: { code: "internal", message: "Internal error" } });
  });

  for (const route of ROUTES) await app.register(route);
  return app;
}

function safeEqual(header: string | string[] | undefined, secret: string): boolean {
  if (typeof header !== "string" || header.length !== secret.length) return false;
  return timingSafeEqual(Buffer.from(header), Buffer.from(secret));
}
