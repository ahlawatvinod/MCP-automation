import { toE164 } from "@mikxx/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, authorize, requireHuman } from "../auth.ts";
import { audit, many, one } from "../db.ts";
import { badRequest, conflict, notFound } from "../errors.ts";
import { BrandParams, IdParams, doc, parse } from "../http.ts";
import { registerExecutor } from "../services/approvals.ts";
import { storeCredential } from "../services/credentials.ts";
import { activate, assertProvider, listIntegrations, markConfigured, onActivateLiveApproved, testIntegration } from "../services/integrations.ts";

const NewCredential = z.object({
  provider: z.enum(["meta_app", "whatsapp", "meta_marketing", "anthropic", "smtp", "custom"]),
  label: z.string().regex(/^[a-z0-9_-]{1,40}$/).default("default"),
  secret: z.string().min(8).max(8192),
  environment: z.enum(["sandbox", "live"]),
});
const Recipients = z.array(z.string()).max(25).default([]);
const NewChannel = z.object({
  kind: z.enum(["waba", "whatsapp_phone", "facebook_page", "instagram_account", "ad_account", "lead_form"]),
  external_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  display_name: z.string().max(200).optional(),
  credential_id: z.string().uuid().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  test_recipients: Recipients,
});
const ChannelPatch = z
  .object({
    display_name: z.string().max(200).optional(),
    credential_id: z.string().uuid().nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    test_recipients: z.array(z.string()).max(25).optional(),
  })
  .strict();
const ProviderParams = z.object({ brandId: z.string().uuid(), provider: z.string() });
const Activate = z.object({ state: z.enum(["disabled", "sandbox", "live"]), justification: z.string().max(2000).optional() });

function normaliseRecipients(list: string[]): string[] {
  return list.map((r) => {
    const e = toE164(r);
    if (!e) throw badRequest(`Test recipient "${r}" is not a valid phone number`);
    return e;
  });
}

const CHANNEL_COLUMNS = "id, brand_id, kind, external_id, display_name, credential_id, metadata, test_recipients, created_at";

registerExecutor("integration.activate_live", (p, { tx, approval }) => onActivateLiveApproved(tx, approval, p));

export default async function integrationRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  app.register(async (s) => {
    s.addHook("preHandler", app.authenticate);

    s.get("/v1/brands/:brandId/integrations", { schema: doc("integrations", "Status per provider (no secrets)", { params: BrandParams }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      authorize(req, brandId, "brand.read");
      return { items: await db.brand(brandId, (tx) => listIntegrations(tx)) };
    });

    // Credentials: write-only secrets; responses carry the fingerprint only.
    s.post("/v1/brands/:brandId/credentials", { schema: doc("integrations", "Store an encrypted credential", { params: BrandParams, body: NewCredential }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(NewCredential, req.body);
      authorize(req, brandId, "credentials.manage");
      const user = requireHuman(req);
      const out = await db.brand(brandId, async (tx) => {
        const c = await storeCredential(tx, deps, brandId, { provider: body.provider, label: body.label, secret: body.secret, environment: body.environment, actorId: user.id });
        await markConfigured(tx, brandId, body.provider);
        return c;
      });
      return reply.status(201).send({ id: out.id, provider: body.provider, label: body.label, environment: body.environment, fingerprint: out.fingerprint });
    });

    s.get("/v1/brands/:brandId/credentials", { schema: doc("integrations", "List credentials (fingerprints only)", { params: BrandParams }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      authorize(req, brandId, "credentials.manage");
      return {
        items: await db.brand(brandId, (tx) =>
          many(tx, "SELECT id, provider, label, fingerprint, environment, key_version, created_at, rotated_at FROM credentials ORDER BY provider, label"),
        ),
      };
    });

    // Channels --------------------------------------------------------------------------------
    s.get("/v1/brands/:brandId/channels", { schema: doc("integrations", "Connected Meta assets", { params: BrandParams }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      authorize(req, brandId, "integrations.manage");
      return { items: await db.brand(brandId, (tx) => many(tx, `SELECT ${CHANNEL_COLUMNS} FROM channel_accounts ORDER BY kind, created_at`)) };
    });

    s.post("/v1/brands/:brandId/channels", { schema: doc("integrations", "Register a Meta asset for this brand", { params: BrandParams, body: NewChannel }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(NewChannel, req.body);
      const p = authorize(req, brandId, "integrations.manage");
      const actor = actorOf(p);
      const recipients = normaliseRecipients(body.test_recipients);
      const row = await db.brand(brandId, async (tx) => {
        if (body.credential_id && !(await one(tx, "SELECT 1 FROM credentials WHERE id = $1", [body.credential_id]))) throw notFound("Credential");
        try {
          await tx.query("SAVEPOINT ch");
          const r = await one<{ id: string }>(
            tx,
            `INSERT INTO channel_accounts (brand_id, kind, external_id, display_name, credential_id, metadata, test_recipients)
             VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${CHANNEL_COLUMNS}`,
            [brandId, body.kind, body.external_id, body.display_name ?? null, body.credential_id ?? null, body.metadata, recipients],
          );
          await tx.query("RELEASE SAVEPOINT ch");
          await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "channel.created", targetType: "channel_account", targetId: r!.id, metadata: { kind: body.kind, external_id: body.external_id } });
          return r;
        } catch (e) {
          // The (kind, external_id) pair is globally unique: one Meta asset belongs to one brand.
          if ((e as { code?: string }).code === "23505") throw conflict("This asset is already connected to a brand");
          throw e;
        }
      });
      return reply.status(201).send(row);
    });

    s.patch("/v1/brands/:brandId/channels/:id", { schema: doc("integrations", "Update a channel (test recipients, credential, metadata)", { params: IdParams, body: ChannelPatch }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const body = parse(ChannelPatch, req.body);
      const p = authorize(req, brandId, "integrations.manage");
      const actor = actorOf(p);
      const recipients = body.test_recipients ? normaliseRecipients(body.test_recipients) : null;
      return db.brand(brandId, async (tx) => {
        if (body.credential_id && !(await one(tx, "SELECT 1 FROM credentials WHERE id = $1", [body.credential_id]))) throw notFound("Credential");
        const r = await one(
          tx,
          `UPDATE channel_accounts SET display_name = coalesce($2, display_name),
              credential_id = CASE WHEN $3::boolean THEN $4::uuid ELSE credential_id END,
              metadata = coalesce($5, metadata), test_recipients = coalesce($6, test_recipients)
            WHERE id = $1 RETURNING ${CHANNEL_COLUMNS}`,
          [id, body.display_name ?? null, body.credential_id !== undefined, body.credential_id ?? null, body.metadata ?? null, recipients],
        );
        if (!r) throw notFound("Channel");
        await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "channel.updated", targetType: "channel_account", targetId: id, metadata: { fields: Object.keys(body) } });
        return r;
      });
    });

    s.delete("/v1/brands/:brandId/channels/:id", { schema: doc("integrations", "Disconnect a channel", { params: IdParams }) }, async (req, reply) => {
      const { brandId, id } = parse(IdParams, req.params);
      const p = authorize(req, brandId, "integrations.manage");
      const actor = actorOf(p);
      await db.brand(brandId, async (tx) => {
        try {
          await tx.query("SAVEPOINT del");
          const r = await tx.query("DELETE FROM channel_accounts WHERE id = $1", [id]);
          await tx.query("RELEASE SAVEPOINT del");
          if (!r.rowCount) throw notFound("Channel");
        } catch (e) {
          if ((e as { code?: string }).code === "23503") throw conflict("Channel is used by posts or ad campaigns; archive those first");
          throw e;
        }
        await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "channel.deleted", targetType: "channel_account", targetId: id });
      });
      return reply.status(204).send();
    });

    // Tests and activation ---------------------------------------------------------------------
    s.post("/v1/brands/:brandId/integrations/:provider/test", { schema: doc("integrations", "Run a real authenticated test call and record the result", { params: ProviderParams }) }, async (req) => {
      const { brandId, provider } = parse(ProviderParams, req.params);
      const p = authorize(req, brandId, "integrations.manage");
      return testIntegration(deps, brandId, assertProvider(provider), actorOf(p));
    });

    s.post("/v1/brands/:brandId/integrations/:provider/activate", { schema: doc("integrations", "disabled | sandbox | live (live needs a passed test and approval)", { params: ProviderParams, body: Activate }) }, async (req, reply) => {
      const { brandId, provider } = parse(ProviderParams, req.params);
      const body = parse(Activate, req.body);
      const p = authorize(req, brandId, "integrations.manage");
      const out = await db.brand(brandId, (tx) => activate(tx, deps, brandId, assertProvider(provider), body.state, p, actorOf(p), body.justification));
      return reply.status("approval_required" in out ? 202 : 200).send(out);
    });
  });
}
