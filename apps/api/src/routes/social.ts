import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, authorize } from "../auth.ts";
import { audit, many, one } from "../db.ts";
import { conflict, notFound, policyDenied } from "../errors.ts";
import { BrandParams, IdParams, Paging, doc, parse } from "../http.ts";
import { registerExecutor } from "../services/approvals.ts";
import { syncWithApproval } from "../services/campaigns.ts";
import type { ChannelRow } from "../services/credentials.ts";
import { onPublishApproved, requestPublish, type SocialPostRow } from "../services/social.ts";

const Media = z.object({ type: z.enum(["image", "link"]).default("image"), url: z.string().url().startsWith("https://") }).strict();
const NewPost = z.object({
  channel_account_id: z.string().uuid(),
  content: z.string().min(1).max(63206),
  media: z.array(Media).max(10).default([]),
  scheduled_at: z.string().datetime().optional(),
});
const PostQuery = Paging.extend({ status: z.string().optional() });

registerExecutor("social.publish", (payload, { tx, deps, approval }) => onPublishApproved(tx, deps, approval.brand_id, payload));

export default async function socialRoutes(app: FastifyInstance): Promise<void> {
  const deps = app.deps;
  const { db } = deps;

  app.register(async (s) => {
    s.addHook("preHandler", app.authenticate);

    s.get("/v1/brands/:brandId/social/posts", { schema: doc("social", "List posts", { params: BrandParams, query: PostQuery }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      const q = parse(PostQuery, req.query);
      authorize(req, brandId, "social.read");
      const items = await db.brand(brandId, async (tx) => {
        const rows = await many<SocialPostRow>(
          tx,
          "SELECT * FROM social_posts WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC LIMIT $2 OFFSET $3",
          [q.status ?? null, q.limit, q.offset],
        );
        for (const r of rows) r.status = await syncWithApproval(tx, "social_posts", r, deps.now());
        return rows;
      });
      return { items };
    });

    s.post("/v1/brands/:brandId/social/posts", { schema: doc("social", "Create a draft post", { params: BrandParams, body: NewPost }) }, async (req, reply) => {
      const { brandId } = parse(BrandParams, req.params);
      const body = parse(NewPost, req.body);
      const p = authorize(req, brandId, "social.write");
      const actor = actorOf(p);
      const row = await db.brand(brandId, async (tx) => {
        const ch = await one<ChannelRow>(tx, "SELECT * FROM channel_accounts WHERE id = $1", [body.channel_account_id]);
        if (!ch) throw notFound("Channel");
        if (ch.kind !== "facebook_page" && ch.kind !== "instagram_account") throw policyDenied("wrong_channel", "Posts go to a facebook_page or instagram_account channel");
        const platform = ch.kind === "facebook_page" ? "facebook" : "instagram";
        if (platform === "instagram" && !body.media.some((m) => m.type === "image")) throw policyDenied("media_required", "Instagram posts need an image");
        const post = await one<{ id: string }>(
          tx,
          `INSERT INTO social_posts (brand_id, channel_account_id, platform, content, media, scheduled_at, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [brandId, ch.id, platform, body.content, JSON.stringify(body.media), body.scheduled_at ?? null, `${actor.kind}:${actor.id}`],
        );
        await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "social.draft_created", targetType: "social_post", targetId: post!.id, metadata: { platform } });
        return post;
      });
      return reply.status(201).send(row);
    });

    s.get("/v1/brands/:brandId/social/posts/:id", { schema: doc("social", "One post", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      authorize(req, brandId, "social.read");
      return db.brand(brandId, async (tx) => {
        const post = await one<SocialPostRow>(tx, "SELECT * FROM social_posts WHERE id = $1", [id]);
        if (!post) throw notFound("Post");
        post.status = await syncWithApproval(tx, "social_posts", post, deps.now());
        return post;
      });
    });

    s.post("/v1/brands/:brandId/social/posts/:id/request-publish", { schema: doc("social", "Ask for approval to publish", { params: IdParams }) }, async (req, reply) => {
      const { brandId, id } = parse(IdParams, req.params);
      const p = authorize(req, brandId, "social.write");
      const out = await db.brand(brandId, (tx) => requestPublish(tx, deps, brandId, id, p));
      return reply.status(202).send({ approval_required: true, approval_id: out.approval_id });
    });

    // Not in the contract table: withdraw a draft or a scheduled post before it goes out.
    s.post("/v1/brands/:brandId/social/posts/:id/cancel", { schema: doc("social", "Cancel a draft or scheduled post", { params: IdParams }) }, async (req) => {
      const { brandId, id } = parse(IdParams, req.params);
      const p = authorize(req, brandId, "social.write");
      const actor = actorOf(p);
      return db.brand(brandId, async (tx) => {
        const post = await one<SocialPostRow>(tx, "SELECT * FROM social_posts WHERE id = $1 FOR UPDATE", [id]);
        if (!post) throw notFound("Post");
        if (!["draft", "scheduled", "approved", "rejected", "failed"].includes(post.status)) throw conflict(`Post is ${post.status}`);
        await tx.query("UPDATE social_posts SET status = 'cancelled' WHERE id = $1", [id]);
        await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "social.cancelled", targetType: "social_post", targetId: id });
        return { id, status: "cancelled" };
      });
    });
  });
}
