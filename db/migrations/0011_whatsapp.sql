-- Mikxx 0011: WhatsApp delivery details (Phase 17).
-- status_at: Meta's timestamp of the latest status applied (statuses arrive out of order).
-- delivery: conversation and pricing facts from status webhooks (origin, expiry, billable,
--           pricing category); never message content.
-- messages keeps its RLS policy and grants; new columns inherit both.
ALTER TABLE messages ADD COLUMN status_at timestamptz;
ALTER TABLE messages ADD COLUMN delivery jsonb;

-- Recent delivery failures per brand (status page, alerting).
CREATE INDEX messages_failed_recent ON messages (brand_id, created_at DESC) WHERE status = 'failed';
