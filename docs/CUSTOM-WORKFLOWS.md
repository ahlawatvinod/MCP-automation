# Custom workflows (dashboard and MCP)

The 136 catalog workflows (MX-001…MX-120, SW-001…SW-016) are TypeScript and change only with a
code release. **Custom workflows** (`CW-0001`, `CW-0002`, … per brand) are created and edited at
runtime from the dashboard (**Workflows → New**, the builder) or by Claude through MCP. Both
appear in one list: **Workflows** (`GET /v1/brands/{brandId}/workflow-dashboard`).

PostgreSQL is the source of truth: `custom_workflows` (current state) and
`custom_workflow_versions` (every version, append-only: updates and deletes are revoked at the
database level). The worker schedules and runs them through the same built-in engine, Redis
queue and `workflow_runs` table as catalog workflows.

## Definition

```json
{
  "trigger": { "type": "cron", "cron": "30 3 * * *" },
  "inputs": { "lead_id": "uuid!" },
  "config": { "days": 1 },
  "steps": [
    { "type": "call", "api": "analytics", "query": { "days": "{{config.days}}" }, "label": "Yesterday" },
    { "type": "approval", "label": "Review before follow-up" },
    { "type": "call", "api": "leadScore", "params": { "id": "{{input.lead_id}}" }, "when": { "path": "input.lead_id", "op": "exists" } },
    { "type": "stop", "status": "succeeded", "reason": "done" }
  ]
}
```

- Triggers: `manual`, `cron` (UTC, 5 fields), `event` (one of the engine's event names,
  including `webhook.received`, `telegram.received` and `payment.event` from the brand's own systems).
- Connector steps: `{"type": "call", "api": "connectorSend", "params": {"id": "smtp"}, "body":
  {"request": {"kind": "email", "to": "…", "subject": "…", "text": "…"}}}` requests one send
  (always an approval); `{"type": "call", "api": "webhookDeliver", "body": {"event": "lead.won",
  "data": {…}}}` queues one signed webhook delivery. `connectorSend` also takes `gmail`, `sms`,
  `google_calendar`, `linkedin`, `razorpay` and `stripe` (each an approval). `sheetAppend`
  (`{"values": [[…]]}`) and `driveFile` (`{"name", "mime_type", "content"}`) write to the
  brand's own Google account without a per-call approval, under a daily limit;
  `analyticsReport` reads GA4.
- Steps (max 50): `call` an allowlisted Mikxx API endpoint, `sub` a catalog sub-workflow,
  `wait` (1 s to 30 days), `approval` (pauses the run until a person approves), `set` a
  variable, `stop`. Any step but `approval` may have a `when` condition.
- Templates: `{{input.x}}`, `{{config.x}}`, `{{vars.x}}`, `{{last.x}}`, `{{results.N.x}}`,
  `{{trigger.x}}`.
- No code, no expressions, no direct network access. Every call goes through the API with the
  same RBAC, consent, 24-hour window, budget and approval checks as any other client. Engine
  bookkeeping, workflow management and destructive endpoints are not callable.

## Lifecycle and statuses

`draft` → (enable) → `pending_approval` → `enabled` ⇄ `disabled` → `archived` (kept, hidden).
Run activity is shown separately: `running`, `succeeded`, `failed` (with duration, retries and
an activity timeline in **Execution history**).

- Each change to the definition or name adds a version (creator, timestamp, channel
  `dashboard`/`mcp`/`api`, change note). Enabling pins the version that runs; later edits show
  "changes not enabled" until enabled again.
- Enabling needs another person's approval (`custom_workflow.enable`) unless the superadmin does
  it in the dashboard. The approval is bound to the definition hash: if the workflow changed
  after the request, the approval does not enable it.
- Duplicating copies the current version into a new draft (`duplicated_from` records the source).
- Failed, blocked or cancelled runs can be retried with the same input.

## From Claude (MCP)

| Tool | Does |
|---|---|
| `mikxx_workflows_dashboard` | list catalog and custom workflows with status and activity |
| `mikxx_workflow_builder_palette` | the allowed API steps, events and sub-workflows |
| `mikxx_custom_workflow_create` / `_update` / `_duplicate` | draft and edit (scope `workflows.manage`) |
| `mikxx_custom_workflow_request_enable` | asks for approval; never enables directly |
| `mikxx_custom_workflow_get`, `mikxx_workflow_run_get` | definition, versions, run detail |
| `mikxx_workflows_run`, `mikxx_workflow_runs_list` | run an enabled workflow, list runs |

Anything created through MCP appears in the dashboard at once (the page refreshes from the live
counters stream), with its creator, time, version history and audit entries.
