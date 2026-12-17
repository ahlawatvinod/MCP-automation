import { branch, call, code, cron, type Def, each, event, gate, manual, sub, wait, webhook } from "./dsl.ts";
import { alert, block, brandTimezone, countBy, done, hoursSince, list, num, obj, zonedParts } from "./lib.ts";

const notify = (purpose: string) => sub("SW-008", purpose);

/** Phases 7-10: AI knowledge base, customer support, marketing campaigns, lead generation. */
export const ENGAGEMENT: Def[] = [
  // Phase 7 — AI knowledge base ------------------------------------------------------------
  {
    id: "MX-043", name: "KB Document Ingest", phase: 7, category: "knowledge",
    description: "Adds a document to the brand knowledge base; the API chunks and indexes it.",
    trigger: manual("Dashboard or MCP client with {title, content, source_url?, tags?}"),
    inputs: { title: "string!", content: "string!", source_url: "string", tags: "string[]" },
    flow: [
      code("Validate size and strip markup", (c) => {
        const content = String(c.input.content ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
        if (content.length < 20) block("kb.content_too_short");
        if (content.length > num(c.config.max_chars, 200000)) block("kb.content_too_long");
        return { title: String(c.input.title ?? "Untitled").slice(0, 300), content, source_url: c.input.source_url, tags: list(c.input.tags) };
      }),
      call("kbCreate", "Create the document"),
      code("Return the document id", (c) => ({ document_id: c.last?.id })),
    ],
    outputs: { document_id: "uuid" },
    integrations: ["internal"], mcp: ["mikxx_kb_upsert"], config: { max_chars: 200000 },
  },
  {
    id: "MX-044", name: "KB Document Update", phase: 7, category: "knowledge",
    description: "Replaces a document's content; the API bumps its version and re-chunks it. Unchanged content is skipped.",
    trigger: manual("Dashboard or MCP client with {document_id, title, content}"),
    inputs: { document_id: "uuid!", title: "string", content: "string!" },
    flow: [
      call("kbGet", "Load the current version", (c) => ({ params: { id: c.input.document_id } })),
      code("Skip when content is unchanged", (c) => {
        if (String(c.last?.content ?? "").trim() === String(c.input.content ?? "").trim()) done("content unchanged");
        return { title: c.input.title ?? c.last?.title, content: c.input.content, tags: c.last?.tags };
      }),
      call("kbUpdate", "Save the new version", (c) => ({ params: { id: c.input.document_id } })),
    ],
    depends: ["MX-043"],
    integrations: ["internal"], mcp: ["mikxx_kb_upsert"],
  },
  {
    id: "MX-045", name: "KB Stale Content Review", phase: 7, category: "knowledge",
    description: "Monthly list of KB documents not updated within max_age_days for an owner to review.",
    trigger: cron("0 9 3 * *"),
    flow: [
      call("kbList", "List documents with updated_at"),
      code("Pick stale documents", (c) => {
        const stale = list(c.last).filter((d: any) => hoursSince(d?.updated_at ?? d?.created_at, c.now()) > num(c.config.max_age_days, 120) * 24);
        return { stale: stale.length, ...alert("Knowledge base documents to review", stale.slice(0, 50).map((d: any) => d?.title), "low") };
      }),
      branch("any stale", (c) => c.last.stale > 0, notify("Ask the owner to review")),
    ],
    integrations: ["internal"], mcp: ["mikxx_kb_list"], config: { max_age_days: 120 },
  },
  {
    id: "MX-046", name: "KB Gap Finder from Escalations", phase: 7, category: "knowledge",
    description: "Weekly: reads resolved escalations caused by low AI confidence and proposes missing KB topics.",
    trigger: cron("0 10 * * 1"),
    flow: [
      call("escalationsList", "Resolved escalations", () => ({ query: { status: "resolved" } })),
      code("Collect questions the AI could not answer", (c) => {
        const gaps = list(c.last)
          .filter((e: any) => /confidence|needs_human|ai_unavailable/.test(String(e?.reason)) && hoursSince(e?.created_at, c.now()) <= 168)
          .map((e: any) => String(e?.question ?? e?.message ?? e?.title ?? "").slice(0, 200))
          .filter(Boolean);
        return { gaps: gaps.length, ...alert("Topics missing from the knowledge base", gaps.slice(0, 30), "low") };
      }),
      branch("gaps found", (c) => c.last.gaps > 0, notify("Propose KB topics to write")),
    ],
    depends: ["MX-052"],
    integrations: ["internal"], mcp: ["mikxx_escalations_list", "mikxx_kb_search"],
  },
  {
    id: "MX-047", name: "FAQ Builder from Conversations", phase: 7, category: "knowledge",
    description: "Drafts an FAQ document from frequent first questions in closed conversations, tagged draft for a person to check.",
    trigger: cron("0 4 * * 0"),
    flow: [
      call("conversationsList", "Closed conversations", () => ({ query: { status: "closed" } })),
      code("Find frequent first questions", (c) => {
        const counts = countBy(
          list(c.last).map((x: any) => String(x?.first_message ?? x?.summary ?? "").toLowerCase().replace(/[^a-z0-9 ?]/g, "").trim()).filter((q) => q.endsWith("?")),
          (q) => q,
        );
        const frequent = Object.entries(counts).filter(([, n]) => n >= num(c.config.min_occurrences, 3)).map(([q, n]) => `- ${q} (${n})`);
        if (frequent.length === 0) done("no frequent questions");
        return { title: `FAQ draft ${c.now().toISOString().slice(0, 10)}`, content: `Frequent questions to answer:\n${frequent.join("\n")}`, tags: ["faq", "draft"] };
      }),
      call("kbCreate", "Save the FAQ draft"),
    ],
    depends: ["MX-043"],
    integrations: ["internal"], mcp: ["mikxx_conversations_list", "mikxx_kb_upsert"], config: { min_occurrences: 3 },
  },
  {
    id: "MX-048", name: "KB Archive Cleanup", phase: 7, category: "knowledge",
    description: "Deletes KB documents an admin tagged archive once the retention period has passed.",
    trigger: cron("0 3 1 * *"),
    flow: [
      call("kbList", "Documents tagged archive", () => ({ query: { tag: "archive" } })),
      code("Pick archived documents past retention", (c) =>
        list(c.last)
          .filter((d: any) => list(d?.tags).includes("archive") && hoursSince(d?.updated_at, c.now()) > num(c.config.retention_days, 30) * 24)
          .map((d: any) => d?.id)
          .filter(Boolean),
      ),
      each("archived document", (c) => c.last, call("kbDelete", "Delete the document", (c) => ({ params: { id: c.vars.item } }))),
      code("Count deletions", (c) => ({ deleted: list(c.last).length })),
    ],
    integrations: ["internal"], mcp: ["mikxx_kb_list"], config: { retention_days: 30 },
  },
  {
    id: "MX-049", name: "KB Search Quality Probe", phase: 7, category: "knowledge",
    description: "Runs the brand's test questions through KB search and reports questions with no result.",
    trigger: cron("0 5 * * *"),
    flow: [
      code("Load test questions from config", (c) => {
        const qs = list<string>(c.config.questions).filter((q) => typeof q === "string" && q.trim());
        if (qs.length === 0) done("no test questions configured");
        return qs;
      }),
      each("test question", (c) => c.last, call("kbSearch", "Search the question", (c) => ({ query: { q: c.vars.item } }))),
      code("Report questions without results", (c) => {
        const qs = list<string>(c.results["0"]);
        const misses = list(c.last).map((r, i) => (list(r).length === 0 ? qs[i] : null)).filter(Boolean);
        return { asked: qs.length, misses };
      }),
    ],
    integrations: ["internal"], mcp: ["mikxx_kb_search"], config: { questions: [] },
  },

  // Phase 8 — Customer support ---------------------------------------------------------------
  {
    id: "MX-050", name: "AI First Response", phase: 8, category: "support",
    description: "Answers an inbound support message with a KB-grounded Claude draft when confidence is high; otherwise hands off to a human. The reply is a policy-checked session message.",
    trigger: event("message.inbound"),
    inputs: { conversation_id: "uuid!", text: "string" },
    flow: [
      code("Skip keywords handled by the router, and messages the API's built-in support pipeline already answered or escalated", (c) => {
        if (c.input.handled_by) done(`already handled by the built-in pipeline (${String(c.input.handled_by)})`);
        const t = String(c.input.text ?? "").trim().toUpperCase();
        return ["STOP", "UNSUBSCRIBE", "START", "YES"].includes(t) ? done("keyword handled by MX-029/MX-027") : c.input;
      }),
      call("conversationGet", "Load conversation, AI flag and window", (c) => ({ params: { id: c.input.conversation_id } })),
      code("Skip conversations a human owns", (c) => (c.last?.ai_enabled === false || c.last?.status === "pending_human" ? done("a human owns this conversation") : c.last)),
      sub("SW-009", "Generate the draft", (c) => ({ conversation_id: c.input.conversation_id })),
      branch("needs a human", (c) => c.last.needs_human === true, sub("SW-010", "Hand off to a human", (c) => ({ conversation_id: c.input.conversation_id, reason: "low_confidence" }))),
      branch("confident draft", (c) => c.results["3"]?.needs_human === false, call("conversationReply", "Send the reply (policy-checked)", (c) => ({ params: { id: c.input.conversation_id }, body: { text: c.results["3"].reply } }))),
    ],
    depends: ["MX-029", "MX-043"],
    integrations: ["anthropic", "whatsapp", "internal"], mcp: ["mikxx_support_draft_reply", "mikxx_conversations_reply", "mikxx_conversations_handoff"], config: { min_confidence: 0.6 },
  },
  {
    id: "MX-051", name: "Human Handoff Router", phase: 8, category: "support",
    description: "When a conversation is escalated, assigns it to the member with the fewest open conversations and keeps AI off.",
    trigger: event("conversation.escalated"),
    inputs: { conversation_id: "uuid!" },
    flow: [
      call("membersGet", "Available agents"),
      call("conversationsList", "Conversations waiting for a human", () => ({ query: { status: "pending_human" } })),
      code("Pick the least-loaded agent", (c) => {
        const agents = list(c.results.membersGet).filter((m: any) => ["agent", "admin", "owner"].includes(m?.role) && m?.active !== false);
        if (agents.length === 0) block("support.no_agents");
        const load = countBy(list(c.results.conversationsList), (x: any) => x?.assigned_to);
        agents.sort((a: any, b: any) => (load[a.user_id ?? a.id] ?? 0) - (load[b.user_id ?? b.id] ?? 0));
        return { ai_enabled: false, assign_to: agents[0]?.user_id ?? agents[0]?.id };
      }),
      call("conversationHandoff", "Assign with ai_enabled=false", (c) => ({ params: { id: c.input.conversation_id } })),
    ],
    depends: ["MX-050"],
    integrations: ["internal"], mcp: ["mikxx_conversations_list", "mikxx_conversations_handoff"],
  },
  {
    id: "MX-052", name: "Escalation SLA Monitor", phase: 8, category: "support",
    description: "Alerts admins when escalations stay open past the SLA.",
    trigger: cron("*/15 * * * *"),
    flow: [
      call("escalationsList", "Open escalations", () => ({ query: { status: "open" } })),
      code("Find SLA breaches", (c) => {
        const breaches = list(c.last).filter((e: any) => hoursSince(e?.created_at, c.now()) * 60 > num(c.config.sla_minutes, 60));
        return { breaches: breaches.length, ...alert("Escalations past SLA", breaches.slice(0, 30).map((e: any) => ({ id: e?.id, since: e?.created_at })), "urgent") };
      }),
      branch("any breach", (c) => c.last.breaches > 0, notify("Alert admins")),
    ],
    integrations: ["internal"], mcp: ["mikxx_escalations_list"], config: { sla_minutes: 60 },
  },
  {
    id: "MX-053", name: "Conversation Auto-Close", phase: 8, category: "support",
    description: "Resolves open escalations on conversations idle longer than idle_hours so queues stay accurate.",
    trigger: cron("0 * * * *"),
    flow: [
      call("escalationsList", "Open escalations", () => ({ query: { status: "open" } })),
      code("Pick escalations idle too long", (c) => list(c.last).filter((e: any) => hoursSince(e?.updated_at ?? e?.created_at, c.now()) > num(c.config.idle_hours, 48)).map((e: any) => e?.id).filter(Boolean)),
      each("idle escalation", (c) => c.last, call("escalationResolve", "Resolve it", (c) => ({ params: { id: c.vars.item }, body: { resolution: "auto_closed_idle" } }))),
      code("Count resolutions", (c) => ({ resolved: list(c.last).length })),
    ],
    integrations: ["internal"], mcp: ["mikxx_conversations_list", "mikxx_escalations_resolve"], config: { idle_hours: 48 },
  },
  {
    id: "MX-054", name: "Order Status Lookup Reply", phase: 8, category: "support",
    description: "Answers an order-status question from order facts the brand's system sends in, as a session reply. No external store API is called.",
    trigger: webhook("Brand system sends {conversation_id, order: {id, status, eta}} to the run endpoint"),
    inputs: { conversation_id: "uuid!", order: "object!" },
    flow: [
      code("Format the order status message", (c) => {
        const o = obj(c.input.order);
        if (!o.id || !o.status) block("order.incomplete");
        return { text: `Order ${o.id}: ${o.status}${o.eta ? `, expected ${o.eta}` : ""}.` };
      }),
      call("conversationReply", "Reply in the session window (policy-checked)", (c) => ({ params: { id: c.input.conversation_id } })),
    ],
    depends: ["MX-050"],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_conversations_reply"],
  },
  {
    id: "MX-055", name: "After-Hours Responder", phase: 8, category: "support",
    description: "For brands that answer with people only (AI off), replies once outside support hours with the expected response time.",
    trigger: event("message.inbound"),
    inputs: { conversation_id: "uuid!" },
    flow: [
      code("Continue only outside support hours", (c) => {
        const { hour, weekday } = zonedParts(c.now(), brandTimezone(c));
        const open = weekday >= 1 && weekday <= 6 && hour >= num(c.config.open_hour, 9) && hour < num(c.config.close_hour, 19);
        return open ? done("within support hours") : { after_hours: true };
      }),
      call("conversationGet", "Check the AI flag and earlier notices", (c) => ({ params: { id: c.input.conversation_id } })),
      code("Reply only when AI is off and no notice was sent in 12 hours", (c) => {
        if (c.last?.ai_enabled !== false) done("AI answers this conversation");
        if (hoursSince(c.last?.after_hours_notice_at, c.now()) < 12) done("notice already sent");
        return { text: String(c.config.text) };
      }),
      call("conversationReply", "Send the after-hours notice (policy-checked)", (c) => ({ params: { id: c.input.conversation_id } })),
    ],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_conversations_reply"],
    config: { open_hour: 9, close_hour: 19, text: "Thanks for your message. Our team is offline now and will reply in the morning." },
  },
  {
    id: "MX-056", name: "CSAT Survey Request", phase: 8, category: "support",
    description: "After an escalation is resolved, asks for a rating while the session window is open (support purpose, no marketing).",
    trigger: event("escalation.resolved"),
    inputs: { conversation_id: "uuid!", contactId: "uuid!" },
    flow: [
      wait(600, "Give the customer a moment"),
      call("conversationGet", "Check the session window is still open", (c) => ({ params: { id: c.input.conversation_id } })),
      branch("window open", (c) => new Date(c.last?.window_expires_at ?? 0).getTime() > c.now().getTime(), sub("SW-006", "Send the rating question", (c) => ({ contactId: c.input.contactId, kind: "session", purpose: "support", text: String(c.config.question) }))),
    ],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_messages_send"], config: { question: "How did we do? Reply 1 (poor) to 5 (great)." },
  },
  {
    id: "MX-057", name: "Support Quality Digest", phase: 8, category: "support",
    description: "Weekly support metrics: AI-answered share, handoff rate and escalations.",
    trigger: cron("0 8 * * 1"),
    flow: [
      call("analytics", "Support metrics"),
      call("escalationsList", "Escalations"),
      code("Compute rates", (c) => {
        const a = obj(c.results.analytics);
        const conversations = num(a.conversations?.total ?? a.messages?.conversations);
        const escalations = list(c.results.escalationsList).filter((e: any) => hoursSince(e?.created_at, c.now()) <= 168).length;
        return alert("Weekly support quality", { conversations, escalations, handoff_rate: conversations ? +(escalations / conversations).toFixed(3) : null, ai_replies: num(a.messages?.ai_replies) }, "low");
      }),
      notify("Send the digest"),
    ],
    integrations: ["internal"], mcp: ["mikxx_analytics_summary", "mikxx_escalations_list"],
  },

  // Phase 9 — Marketing campaigns ------------------------------------------------------------
  {
    id: "MX-058", name: "Campaign Draft Builder", phase: 9, category: "campaigns",
    description: "Creates a campaign draft from an approved template and an audience filter, then previews the eligible audience after consent and opt-out filtering. Sends nothing.",
    trigger: manual("Name, template_id, audience filter"),
    inputs: { name: "string!", template_id: "uuid!", audience_filter: "object!", scheduled_at: "date-time" },
    flow: [
      call("templatesList", "Confirm the template is APPROVED"),
      code("Block unless the template is approved", (c) => {
        const t = list(c.last).find((x: any) => x?.id === c.input.template_id);
        if (!t || t.status !== "APPROVED") block("template.not_approved");
        return { name: c.input.name, template_id: c.input.template_id, audience_filter: obj(c.input.audience_filter), scheduled_at: c.input.scheduled_at };
      }),
      call("campaignsCreate", "Create the draft"),
      call("campaignPreview", "Preview eligible and excluded counts", (c) => ({ params: { id: c.results.campaignsCreate?.id }, body: {} })),
      code("Return the draft and audience", (c) => ({ campaign_id: c.results.campaignsCreate?.id, eligible: num(c.last?.eligible), excluded: obj(c.last?.excluded) })),
    ],
    outputs: { campaign_id: "uuid", eligible: "integer" },
    depends: ["MX-022"],
    integrations: ["internal"], mcp: ["mikxx_campaigns_create", "mikxx_campaigns_preview_audience", "mikxx_templates_list"],
  },
  {
    id: "MX-059", name: "Campaign Launch Request", phase: 9, category: "campaigns",
    description: "Requests launch of a draft campaign. Launch is approval-gated (campaign.launch, or campaign.launch_large above the size threshold); nothing is sent until people approve, and every send still passes consent, opt-out and live-mode checks.",
    trigger: manual("campaign_id"),
    inputs: { campaign_id: "uuid!" },
    flow: [
      call("campaignGet", "Load the draft and audience size", (c) => ({ params: { id: c.input.campaign_id } })),
      code("Only drafts can be launched", (c) => (["draft", undefined].includes(c.last?.status) ? c.last : block(`campaign.${c.last?.status}`))),
      sub("SW-013", "Respect the sending window", () => ({})),
      call("campaignRequestLaunch", "Request launch (202 approval)", (c) => ({ params: { id: c.input.campaign_id }, body: {} })),
      gate("Wait for campaign.launch approval"),
    ],
    depends: ["MX-058"],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_campaigns_get", "mikxx_campaigns_request_launch", "mikxx_approvals_get"], approvals: ["campaign.launch", "campaign.launch_large"],
  },
  {
    id: "MX-060", name: "Scheduled Campaign Dispatcher Watch", phase: 9, category: "campaigns",
    description: "Watches approved scheduled campaigns and reports any that missed their start time. Dispatch happens in the API worker.",
    trigger: cron("*/10 * * * *"),
    flow: [
      call("campaignsList", "Scheduled campaigns", () => ({ query: { status: "scheduled" } })),
      code("Find campaigns past scheduled_at that did not start", (c) => {
        const missed = list(c.last).filter((x: any) => x?.scheduled_at && hoursSince(x.scheduled_at, c.now()) * 60 > 15);
        return { missed: missed.length, ...alert("Campaigns missed their start", missed.map((x: any) => ({ id: x?.id, scheduled_at: x?.scheduled_at })), "high") };
      }),
      branch("missed start", (c) => c.last.missed > 0, notify("Alert admins")),
    ],
    depends: ["MX-059"],
    integrations: ["internal"], mcp: ["mikxx_campaigns_list"],
  },
  {
    id: "MX-061", name: "Campaign Performance Report", phase: 9, category: "campaigns",
    description: "When a campaign completes, reports delivery, read, reply and opt-out rates.",
    trigger: event("campaign.completed"),
    inputs: { campaign_id: "uuid!" },
    flow: [
      call("campaignGet", "Final stats", (c) => ({ params: { id: c.input.campaign_id } })),
      code("Compute rates", (c) => {
        const s = obj(c.last?.stats);
        const sent = num(s.sent);
        const rate = (n: unknown) => (sent ? +(num(n) / sent).toFixed(3) : null);
        return alert(`Campaign finished: ${c.last?.name ?? c.input.campaign_id}`, { sent, delivered: rate(s.delivered), read: rate(s.read), replied: rate(s.replied), opted_out: rate(s.opted_out), blocked_by_policy: num(s.blocked) }, "low");
      }),
      notify("Send the report"),
    ],
    depends: ["MX-059"],
    integrations: ["internal"], mcp: ["mikxx_campaigns_list", "mikxx_campaigns_get"],
  },
  {
    id: "MX-062", name: "Campaign Auto-Pause on Complaints", phase: 9, category: "campaigns",
    description: "Pauses a running campaign at once when its opt-out rate passes the threshold. Pausing never needs approval.",
    trigger: cron("*/5 * * * *"),
    flow: [
      call("campaignsList", "Running campaigns", () => ({ query: { status: "running" } })),
      code("Find campaigns over the opt-out threshold", (c) =>
        list(c.last)
          .filter((x: any) => {
            const s = obj(x?.stats);
            return num(s.sent) >= 50 && num(s.opted_out) / num(s.sent, 1) > num(c.config.max_opt_out_rate, 0.02);
          })
          .map((x: any) => x?.id)
          .filter(Boolean),
      ),
      each("campaign over threshold", (c) => c.last, call("campaignPause", "Pause the campaign", (c) => ({ params: { id: c.vars.item }, body: { reason: "opt_out_rate" } }))),
      code("Prepare the notice", (c) => ({ paused: list(c.last).length, ...alert("Campaigns paused for opt-outs", c.results["0"], "high") })),
      branch("any paused", (c) => c.last.paused > 0, notify("Tell admins why")),
    ],
    depends: ["MX-059"],
    integrations: ["internal"], mcp: ["mikxx_campaigns_get", "mikxx_campaigns_pause"], config: { max_opt_out_rate: 0.02 },
  },
  {
    id: "MX-063", name: "Abandoned Cart Recovery", phase: 9, category: "campaigns",
    description: "On a cart-abandoned event from the brand's store, waits, checks marketing consent and sends one approved template inside the sending window.",
    trigger: webhook("Brand store sends {phone, cart_url, items} to the run endpoint"),
    inputs: { phone: "string!", cart_url: "string!", items: "array" },
    flow: [
      wait(3600, "Give the shopper time to come back", (c) => num(c.config.delay_minutes, 60) * 60),
      call("contactsList", "Find the contact by phone", (c) => ({ query: { phone: c.input.phone } })),
      code("Stop when the shopper is not a contact", (c) => list(c.last)[0] ?? done("unknown shopper")),
      sub("SW-005", "Check marketing consent", (c) => ({ contactId: c.last.id, purpose: "marketing" })),
      code("Stop without consent", (c) => (c.last.allowed ? c.last : done(`no marketing consent (${c.last.reason})`))),
      sub("SW-013", "Respect the sending window", () => ({})),
      call("templatesList", "Find the recovery template"),
      code("Pick the approved template", (c) => {
        const t = list(c.last).find((x: any) => x?.name === c.config.template_name && x?.status === "APPROVED");
        return t ?? block("template.not_approved");
      }),
      sub("SW-006", "Send the recovery template", (c) => ({ contactId: c.results["2"].id, kind: "template", purpose: "marketing", template_id: c.last.id, components: [{ type: "body", parameters: [{ type: "text", text: c.input.cart_url }] }] })),
    ],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_contacts_search", "mikxx_messages_send"], config: { delay_minutes: 60, template_name: "cart_reminder" },
  },
  {
    id: "MX-064", name: "Festival Campaign Planner", phase: 9, category: "campaigns",
    description: "Ahead of configured festival dates, creates campaign drafts for review. Launch still goes through MX-059 approvals.",
    trigger: cron("0 9 * * *"),
    flow: [
      code("Find festivals starting within lead_days", (c) => {
        const now = c.now().getTime();
        const upcoming = list(c.config.festivals).filter((f: any) => {
          const days = (new Date(f?.date).getTime() - now) / 86_400_000;
          return f?.template_id && days >= 0 && days <= num(c.config.lead_days, 10);
        });
        if (upcoming.length === 0) done("no festival coming up");
        return upcoming;
      }),
      each("upcoming festival", (c) => c.last, call("campaignsCreate", "Create a draft", (c) => ({ body: { name: `${c.vars.item.name} ${String(c.vars.item.date).slice(0, 4)}`, template_id: c.vars.item.template_id, audience_filter: obj(c.vars.item.audience_filter), scheduled_at: c.vars.item.date } }))),
      code("Prepare the review request", (c) => alert("Festival campaign drafts to review", list(c.last).map((x: any) => x?.id))),
      notify("Ask marketers to review the drafts"),
    ],
    depends: ["MX-058"],
    integrations: ["internal"], mcp: ["mikxx_campaigns_create"], config: { lead_days: 10, festivals: [] },
  },
  {
    id: "MX-065", name: "Re-engagement Audience Builder", phase: 9, category: "campaigns",
    description: "Builds a draft campaign for consented contacts inactive for inactive_days and previews the audience.",
    trigger: cron("0 6 1 * *"),
    flow: [
      code("Require a re-engagement template", (c) => (c.config.template_id ? { name: `Re-engagement ${c.now().toISOString().slice(0, 7)}`, template_id: c.config.template_id, audience_filter: { inactive_days: num(c.config.inactive_days, 90) } } : done("no template configured"))),
      call("campaignsCreate", "Draft with an inactivity audience filter"),
      call("campaignPreview", "Preview eligible contacts", (c) => ({ params: { id: c.last?.id }, body: {} })),
    ],
    depends: ["MX-058"],
    integrations: ["internal"], mcp: ["mikxx_campaigns_create", "mikxx_campaigns_preview_audience"], config: { inactive_days: 90, template_id: null },
  },

  // Phase 10 — Lead generation ------------------------------------------------------------------
  {
    id: "MX-066", name: "Meta Lead Ads Follow-up", phase: 10, category: "leads",
    description: "After a Lead Ads lead arrives, scores it and sends the follow-up template when consent allows.",
    trigger: event("lead.created"),
    inputs: { lead_id: "uuid!", contactId: "uuid", source: "string" },
    flow: [
      code("Only Lead Ads leads with a contact", (c) => (c.input.source === "lead_ads" && c.input.contactId ? c.input : done("not a Lead Ads lead with a contact"))),
      call("leadScore", "Score the lead", (c) => ({ params: { id: c.input.lead_id }, body: {} })),
      sub("SW-005", "Check consent for the follow-up", (c) => ({ contactId: c.input.contactId, purpose: "marketing" })),
      branch("allowed and template configured", (c) => c.last.allowed === true && Boolean(c.config.template_id), sub("SW-006", "Send the follow-up template", (c) => ({ contactId: c.input.contactId, kind: "template", purpose: "marketing", template_id: c.config.template_id }))),
    ],
    depends: ["MX-033"],
    integrations: ["whatsapp", "meta_marketing", "internal"], mcp: ["mikxx_leads_score", "mikxx_messages_send"], config: { template_id: null },
  },
  {
    id: "MX-067", name: "Website Form Lead Capture", phase: 10, category: "leads",
    description: "Creates a lead from a website form; consent is recorded only when the visitor ticked an opt-in box that was unticked by default.",
    trigger: webhook("Website form posts {name, phone, email, opt_in, page_url} to the run endpoint"),
    inputs: { phone: "string", email: "string", name: "string", opt_in: "boolean", page_url: "string" },
    flow: [
      code("Build the lead and consent evidence", (c) => {
        if (!c.input.phone && !c.input.email) block("lead.no_contact_details");
        const consent = c.input.opt_in === true ? { marketing: true, evidence: { page_url: c.input.page_url ?? null, at: c.now().toISOString(), checkbox: "opt_in_unticked_by_default" } } : undefined;
        return { source: "website_form", contact: { phone: c.input.phone, email: c.input.email, name: c.input.name }, payload: { page_url: c.input.page_url }, consent };
      }),
      call("leadsCreate", "Create the lead"),
      call("leadScore", "Score it", (c) => ({ params: { id: c.last?.id }, body: {} })),
    ],
    integrations: ["internal"], mcp: ["mikxx_leads_create", "mikxx_leads_score"],
  },
  {
    id: "MX-068", name: "WhatsApp Click-to-Chat Lead", phase: 10, category: "leads",
    description: "When a first message arrives from a click-to-WhatsApp ad, creates a lead tagged with the ad referral.",
    trigger: event("message.inbound"),
    inputs: { contactId: "uuid!", referral: "object" },
    flow: [
      code("Only messages carrying an ad referral", (c) => (c.input.referral && typeof c.input.referral === "object" ? c.input.referral : done("no ad referral"))),
      call("leadsCreate", "Create the lead with source click_to_whatsapp", (c) => ({ body: { source: "click_to_whatsapp", contact_id: c.input.contactId, payload: { referral: c.last } } })),
      call("activitiesCreate", "Log the ad referral on the contact", (c) => ({ params: { id: c.input.contactId }, body: { kind: "note", summary: `Came from ad ${c.input.referral?.source_id ?? ""}`.trim() } })),
    ],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_leads_create", "mikxx_crm_add_activity"],
  },
  {
    id: "MX-069", name: "Lead Scoring Refresh", phase: 10, category: "leads",
    description: "Nightly re-score of open leads with the rule-based scorer.",
    trigger: cron("0 2 * * *"),
    flow: [
      call("leadsList", "Open leads", () => ({ query: { status: "open" } })),
      code("Plan the batch", (c) => ({ items: list(c.last).map((l: any) => l?.id).filter(Boolean), max_items: 5000 })),
      sub("SW-015", "Check the batch size"),
      each("open lead", (c) => list(c.last.items), call("leadScore", "Re-score the lead", (c) => ({ params: { id: c.vars.item }, body: {} })), 50),
      code("Count re-scored leads", (c) => ({ rescored: list(c.last).length })),
    ],
    integrations: ["internal"], mcp: ["mikxx_leads_list", "mikxx_leads_score"],
  },
  {
    id: "MX-070", name: "Lead Assignment Router", phase: 10, category: "leads",
    description: "Assigns each new lead to a sales member round-robin and logs a follow-up task for them.",
    trigger: event("lead.created"),
    inputs: { lead_id: "uuid!", contactId: "uuid" },
    flow: [
      code("Need a contact to attach the task to", (c) => (c.input.contactId ? c.input : done("lead has no contact yet"))),
      call("membersGet", "Sales members"),
      code("Pick an owner round-robin by lead id", (c) => {
        const sales = list(c.last).filter((m: any) => ["sales", "agent", "admin", "owner"].includes(m?.role));
        if (sales.length === 0) done("no sales members");
        const h = [...String(c.input.lead_id)].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7);
        const owner = sales[h % sales.length];
        return { kind: "task", summary: "Follow up new lead", assigned_to: owner?.user_id ?? owner?.id, due_at: new Date(c.now().getTime() + 4 * 3_600_000).toISOString() };
      }),
      call("activitiesCreate", "Create the follow-up task", (c) => ({ params: { id: c.input.contactId } })),
    ],
    integrations: ["internal"], mcp: ["mikxx_crm_add_activity"],
  },
  {
    id: "MX-071", name: "Hot Lead Alert", phase: 10, category: "leads",
    description: "Alerts the team when a lead's score passes the hot threshold.",
    trigger: event("lead.scored"),
    inputs: { lead_id: "uuid!", score: "number!" },
    flow: [
      code("Continue only for hot leads", (c) => (num(c.input.score) >= num(c.config.hot_score, 80) ? alert("Hot lead", { lead_id: c.input.lead_id, score: c.input.score }, "high") : done("not hot"))),
      notify("Alert the sales team"),
    ],
    depends: ["MX-069"],
    integrations: ["internal"], mcp: ["mikxx_leads_list"], config: { hot_score: 80 },
  },
  {
    id: "MX-072", name: "Lead Nurture Sequence", phase: 10, category: "leads",
    description: "Two-step nurture for leads with marketing consent: each step is a policy-checked template inside the sending window, re-checking consent before the second step.",
    trigger: event("lead.created"),
    inputs: { contactId: "uuid!" },
    flow: [
      code("Need nurture templates", (c) => (list(c.config.template_ids).length >= 2 && c.input.contactId ? c.input : done("nurture not configured"))),
      sub("SW-005", "Check marketing consent", (c) => ({ contactId: c.input.contactId, purpose: "marketing" })),
      code("Stop without consent", (c) => (c.last.allowed ? c.last : done("no marketing consent"))),
      sub("SW-013", "Sending window", () => ({})),
      sub("SW-006", "Step 1 template", (c) => ({ contactId: c.input.contactId, kind: "template", purpose: "marketing", template_id: list(c.config.template_ids)[0] })),
      wait(172800, "Gap between steps", (c) => num(c.config.gap_hours, 48) * 3600),
      sub("SW-005", "Re-check consent", (c) => ({ contactId: c.input.contactId, purpose: "marketing" })),
      branch("still consented", (c) => c.last.allowed === true, sub("SW-006", "Step 2 template", (c) => ({ contactId: c.input.contactId, kind: "template", purpose: "marketing", template_id: list(c.config.template_ids)[1] }))),
    ],
    depends: ["MX-066"],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_messages_send", "mikxx_contacts_get"], config: { template_ids: [], gap_hours: 48 },
  },
];
