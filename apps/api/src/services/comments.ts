import { createHash } from "node:crypto";
import { one } from "../db.ts";
import type { Deps } from "../deps.ts";
import { emitEvent } from "../engine/events.ts";

/**
 * Page and Instagram comments from Meta webhooks: object "page" field "feed" with
 * value.item = "comment", and object "instagram" field "comments". Stored per brand, once per
 * comment (redeliveries are no-ops), and announced as comment.received. Nothing is posted,
 * hidden or replied to on Meta from here: those would be public-facing actions.
 * Data minimisation: no profile lookups, text capped at 2000 characters, and a comment the
 * author deletes loses its text.
 */
export interface CommentEvent {
  type: "comment";
  platform: "facebook" | "instagram";
  asset_id: string; // Page id or IG professional account id
  verb: "add" | "edited" | "remove";
  comment_id: string;
  post_id: string | null;
  parent_id: string | null;
  from_id: string | null;
  from_name: string | null;
  text: string | null;
  created_time: string | null; // ISO
}

export interface CommentSplit {
  key: string;
  kind: "facebook_page" | "instagram_account" | null;
  externalId: string | null;
  object: string;
  event: CommentEvent | { type: "unsupported"; field?: string };
}

const MAX_TEXT = 2000;
const shortHash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

function isoFrom(v: unknown): string | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return new Date(v * 1000).toISOString();
  if (typeof v === "string" && v) {
    const d = /^\d+$/.test(v) ? new Date(Number(v) * 1000) : new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

/**
 * Returns the comment event for one webhook change, or null when the change is not a comment
 * (the caller then handles it as before). Comments written by the Page / IG account itself
 * are kept as unsupported records and not processed.
 */
export function splitComment(object: string, entry: { id?: string; time?: number }, change: { field?: string; value?: Record<string, unknown> }): CommentSplit | null {
  const v = change.value ?? {};
  let ev: CommentEvent;
  if (object === "page" && change.field === "feed" && v.item === "comment") {
    const verb = String(v.verb ?? "add");
    if (verb !== "add" && verb !== "edited" && verb !== "remove") return null;
    const commentId = String(v.comment_id ?? "");
    if (!commentId) return null;
    const from = (v.from ?? {}) as { id?: string; name?: string };
    const pageId = String(entry.id ?? String(v.post_id ?? "").split("_")[0] ?? "");
    ev = {
      type: "comment",
      platform: "facebook",
      asset_id: pageId,
      verb,
      comment_id: commentId,
      post_id: v.post_id ? String(v.post_id) : null,
      parent_id: v.parent_id && v.parent_id !== v.post_id ? String(v.parent_id) : null,
      from_id: from.id ? String(from.id) : null,
      from_name: from.name ? String(from.name).slice(0, 200) : null,
      text: typeof v.message === "string" ? v.message.slice(0, MAX_TEXT) : null,
      created_time: isoFrom(v.created_time),
    };
  } else if (object === "instagram" && change.field === "comments") {
    const commentId = String(v.id ?? "");
    if (!commentId) return null;
    const from = (v.from ?? {}) as { id?: string; username?: string };
    const media = (v.media ?? {}) as { id?: string };
    ev = {
      type: "comment",
      platform: "instagram",
      asset_id: String(entry.id ?? ""),
      verb: "add",
      comment_id: commentId,
      post_id: media.id ? String(media.id) : null,
      parent_id: v.parent_id ? String(v.parent_id) : null,
      from_id: from.id ? String(from.id) : null,
      from_name: from.username ? String(from.username).slice(0, 200) : null,
      text: typeof v.text === "string" ? v.text.slice(0, MAX_TEXT) : null,
      created_time: isoFrom(entry.time),
    };
  } else {
    return null;
  }
  const key = `comment:${ev.platform}:${ev.comment_id}:${ev.verb}:${shortHash(JSON.stringify(v))}`;
  if (ev.from_id && ev.from_id === ev.asset_id) {
    return { key, kind: null, externalId: null, object, event: { type: "unsupported", field: `${change.field}:own_comment` } };
  }
  return { key, kind: ev.platform === "facebook" ? "facebook_page" : "instagram_account", externalId: ev.asset_id, object, event: ev };
}

/** Processes one stored comment event in the owning brand's context. */
export async function handleComment(deps: Deps, brandId: string, ev: CommentEvent): Promise<{ handled: string }> {
  return deps.db.brand(brandId, async (tx) => {
    const kind = ev.platform === "facebook" ? "facebook_page" : "instagram_account";
    const ch = await one<{ id: string }>(tx, "SELECT id FROM channel_accounts WHERE kind = $1 AND external_id = $2", [kind, ev.asset_id]);
    if (!ch) return { handled: "comment_unknown_channel" };
    const now = deps.now();
    if (ev.verb === "remove") {
      const r = await tx.query(
        "UPDATE social_comments SET removed_at = $3, text = NULL WHERE platform = $1 AND external_comment_id = $2 AND removed_at IS NULL",
        [ev.platform, ev.comment_id, now],
      );
      return { handled: r.rowCount ? "comment_removed" : "comment_remove_ignored" };
    }
    const row = await one<{ id: string; inserted: boolean }>(
      tx,
      `INSERT INTO social_comments (brand_id, platform, channel_account_id, external_comment_id, external_post_id, parent_comment_id,
          author_external_id, author_name, text, created_at, received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (platform, external_comment_id) DO UPDATE
         SET text = CASE WHEN $12::boolean THEN EXCLUDED.text ELSE social_comments.text END,
             edited_at = CASE WHEN $12::boolean THEN EXCLUDED.received_at ELSE social_comments.edited_at END
         WHERE social_comments.removed_at IS NULL
       RETURNING id, (xmax = 0) AS inserted`,
      [
        brandId, ev.platform, ch.id, ev.comment_id, ev.post_id, ev.parent_id, ev.from_id, ev.from_name,
        ev.text, ev.created_time ? new Date(ev.created_time) : now, now, ev.verb === "edited",
      ],
    );
    if (!row) return { handled: "comment_ignored" };
    if (!row.inserted) return { handled: ev.verb === "edited" ? "comment_edited" : "comment_duplicate" };
    await emitEvent(tx, brandId, "comment.received", {
      comment_id: row.id,
      external_comment_id: ev.comment_id,
      post_id: ev.post_id ?? "",
      platform: ev.platform,
      channel_id: ch.id,
      parent_comment_id: ev.parent_id,
      text: (ev.text ?? "").slice(0, 500),
    });
    return { handled: "comment_received" };
  });
}
