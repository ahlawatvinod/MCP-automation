import { emitEvent } from "../engine/events.ts";
import { audit, one, platformSetting, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { conflict, notFound, policyDenied } from "../errors.ts";
import { requestApproval, type NewApproval } from "./approvals.ts";
import { syncWithApproval } from "./campaigns.ts";
import { channelCredentials, getIntegration, type ChannelRow } from "./credentials.ts";

/**
 * Organic Facebook/Instagram publishing. Every post is approved by a person first.
 * Public posting only happens when the brand's meta_graph integration is live AND platform
 * live mode is on; in sandbox the approved post is recorded as a dry run, never published.
 */

export interface SocialPostRow {
  id: string;
  brand_id: string;
  channel_account_id: string;
  platform: "facebook" | "instagram";
  content: string;
  media: { type?: string; url?: string; image_url?: string }[];
  scheduled_at: Date | null;
  status: string;
  approval_id: string | null;
  external_post_id: string | null;
  error: unknown;
  created_by: string;
  published_at: Date | null;
}

export function imageUrlOf(post: Pick<SocialPostRow, "media">): string | null {
  for (const m of post.media ?? []) {
    const url = m.image_url ?? m.url;
    if (typeof url === "string" && /^https:\/\//.test(url) && (m.type === undefined || m.type === "image")) return url;
  }
  return null;
}

export async function requestPublish(
  tx: Tx,
  deps: Deps,
  brandId: string,
  postId: string,
  requestedBy: NewApproval["requestedBy"],
): Promise<{ approval_id: string }> {
  const post = await one<SocialPostRow>(tx, "SELECT * FROM social_posts WHERE id = $1 FOR UPDATE", [postId]);
  if (!post) throw notFound("Post");
  const status = await syncWithApproval(tx, "social_posts", post, deps.now());
  if (!["draft", "rejected", "failed"].includes(status)) throw conflict(`Post is ${status}; only drafts can be submitted`);
  if (post.platform === "instagram" && !imageUrlOf(post)) {
    throw policyDenied("media_required", "Instagram posts need an https image URL in media");
  }
  const integration = await getIntegration(tx, "meta_graph");
  if (integration.activation_state === "disabled") {
    throw policyDenied("integration_disabled", "The Meta Graph integration is disabled for this brand; activate sandbox first");
  }
  const approval = await requestApproval(tx, deps, {
    brandId,
    action: "social.publish",
    title: `Publish ${post.platform} post: ${post.content.slice(0, 60)}`,
    payload: {
      brand_id: brandId,
      post_id: post.id,
      channel_account_id: post.channel_account_id,
      platform: post.platform,
      content: post.content,
      media: post.media,
      scheduled_at: post.scheduled_at ? new Date(post.scheduled_at).toISOString() : null,
    },
    requestedBy,
    targetType: "social_post",
    targetId: post.id,
  });
  await tx.query("UPDATE social_posts SET status = 'pending_approval', approval_id = $2, error = NULL WHERE id = $1", [post.id, approval.id]);
  await audit(tx, { brandId, actorKind: "system", action: "social.publish_requested", targetType: "social_post", targetId: post.id, metadata: { approval_id: approval.id } });
  return { approval_id: approval.id };
}

type PublishOutcome = { published: true; external_post_id: string } | { published: false; dry_run: true; reason: string };

/** Publishes (or dry-runs) one approved post inside the caller's transaction. Throws on Meta errors. */
async function publishNow(tx: Tx, deps: Deps, brandId: string, post: SocialPostRow): Promise<PublishOutcome> {
  const channel = await one<ChannelRow>(tx, "SELECT * FROM channel_accounts WHERE id = $1", [post.channel_account_id]);
  if (!channel) throw policyDenied("channel_missing", "The post's channel no longer exists");
  const integration = await getIntegration(tx, "meta_graph");
  const liveMode = (await platformSetting(tx, "live_mode", false)) === true;
  let reason: string | null = null;
  if (integration.activation_state !== "live") reason = `meta_graph integration is ${integration.activation_state}`;
  else if (!liveMode) reason = "platform live mode is off";
  else if (deps.config.OUTBOUND_TRANSPORT !== "meta") reason = "outbound transport is dry_run";
  if (integration.activation_state === "disabled") throw policyDenied("integration_disabled", "Meta Graph integration is disabled");

  if (reason) {
    await tx.query("UPDATE social_posts SET status = 'approved', error = $2 WHERE id = $1", [post.id, { dry_run: true, reason }]);
    await audit(tx, { brandId, actorKind: "system", action: "social.publish_dry_run", targetType: "social_post", targetId: post.id, metadata: { reason } });
    return { published: false, dry_run: true, reason };
  }

  const creds = await channelCredentials(tx, deps, brandId, channel, "meta_app");
  const res =
    post.platform === "instagram"
      ? await deps.meta.publishInstagramImage(creds, channel.external_id, { imageUrl: imageUrlOf(post)!, caption: post.content })
      : await deps.meta.publishPagePost(creds, channel.external_id, { message: post.content });
  await tx.query("UPDATE social_posts SET status = 'published', external_post_id = $2, published_at = $3, error = NULL WHERE id = $1", [post.id, res.id, deps.now()]);
  await audit(tx, { brandId, actorKind: "system", action: "social.published", targetType: "social_post", targetId: post.id, metadata: { external_post_id: res.id, platform: post.platform } });
  await emitEvent(tx, brandId, "social.published", { post_id: post.id, channel: post.platform, external_post_id: res.id });
  return { published: true, external_post_id: res.id };
}

/** Executor for social.publish. Publishes now, or schedules a publishing job. */
export async function onPublishApproved(tx: Tx, deps: Deps, approvalBrandId: string | null, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const brandId = String(payload.brand_id);
  if (brandId !== approvalBrandId) throw new Error("Approval brand does not match the post");
  const post = await one<SocialPostRow>(tx, "SELECT * FROM social_posts WHERE id = $1 FOR UPDATE", [payload.post_id]);
  if (!post) throw new Error("Post no longer exists");
  if (post.status !== "pending_approval") throw new Error(`Post is ${post.status}, expected pending_approval`);
  if (post.content !== payload.content || JSON.stringify(post.media) !== JSON.stringify(payload.media)) {
    throw new Error("Post changed after approval was requested");
  }
  const when = post.scheduled_at ? new Date(post.scheduled_at).getTime() : 0;
  const delayMs = when - deps.now().getTime();
  if (delayMs > 0) {
    await tx.query("UPDATE social_posts SET status = 'scheduled' WHERE id = $1", [post.id]);
    await deps.queue.enqueue("publishing", "social.publish", { brandId, postId: post.id }, { delayMs, jobId: `post-${post.id}` });
    await audit(tx, { brandId, actorKind: "system", action: "social.scheduled", targetType: "social_post", targetId: post.id, metadata: { scheduled_at: post.scheduled_at } });
    return { scheduled: true, scheduled_at: new Date(when).toISOString() };
  }
  return { ...(await publishNow(tx, deps, brandId, post)) };
}

/**
 * Worker entry for the 'publishing' queue. Idempotent: only a post still 'scheduled' and
 * without an external id is published; the row lock prevents a double publish.
 */
export async function processPublishJob(deps: Deps, data: { brandId: string; postId: string }): Promise<PublishOutcome | { skipped: string }> {
  try {
    return await deps.db.brand(data.brandId, async (tx) => {
      const post = await one<SocialPostRow>(tx, "SELECT * FROM social_posts WHERE id = $1 FOR UPDATE", [data.postId]);
      if (!post) return { skipped: "missing" };
      if (post.status !== "scheduled" || post.external_post_id) return { skipped: post.status };
      return publishNow(tx, deps, data.brandId, post);
    });
  } catch (e) {
    // Record the failure where people can see it; the error message never contains a token.
    await deps.db.brand(data.brandId, async (tx) => {
      await tx.query("UPDATE social_posts SET status = 'failed', error = $2 WHERE id = $1 AND status = 'scheduled'", [data.postId, { message: (e as Error).message }]);
      await audit(tx, { brandId: data.brandId, actorKind: "system", action: "social.publish_failed", targetType: "social_post", targetId: data.postId, metadata: { message: (e as Error).message } });
      await emitEvent(tx, data.brandId, "social.publish_failed", { post_id: data.postId, error: (e as Error).message.slice(0, 300) });
    });
    throw e;
  }
}
