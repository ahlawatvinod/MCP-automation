import { branch, call, code, cron, type Def, each, event, gate, manual, sub, webhook } from "./dsl.ts";
import { alert, block, done, hoursSince, list, num, obj } from "./lib.ts";

const notify = (purpose: string) => sub("SW-008", purpose);

/** Phases 11-13: social media, advertising, CRM. */
export const GROWTH: Def[] = [
  // Phase 11 — Social media ------------------------------------------------------------------
  {
    id: "MX-073", name: "Social Post Draft from Brief", phase: 11, category: "social",
    description: "Turns a content brief into a draft post for a connected Page or Instagram account, citing brand facts from the KB. Drafts are never published here.",
    trigger: manual("Brief, channel_account_id, optional scheduled_at"),
    inputs: { brief: "string!", channel_account_id: "uuid!", scheduled_at: "date-time" },
    flow: [
      call("kbSearch", "Pull brand facts for the brief", (c) => ({ query: { q: c.input.brief } })),
      code("Compose the draft from the brief and the top facts", (c) => {
        const facts = list(c.last).slice(0, 2).map((r: any) => String(r?.content ?? r?.text ?? "").slice(0, 200)).filter(Boolean);
        const content = [String(c.input.brief).trim(), ...facts].join("\n\n").slice(0, num(c.config.max_chars, 2000));
        return { channel_account_id: c.input.channel_account_id, content, scheduled_at: c.input.scheduled_at };
      }),
      call("socialCreate", "Save as a draft post"),
      code("Return the post id", (c) => ({ post_id: c.last?.id })),
    ],
    outputs: { post_id: "uuid" },
    integrations: ["internal"], mcp: ["mikxx_social_create_post", "mikxx_kb_search"], config: { max_chars: 2000 },
  },
  {
    id: "MX-074", name: "Social Publish Request", phase: 11, category: "social",
    description: "Requests publishing a draft post. Publishing is approval-gated (social.publish); the API publishes through Meta only after approval and only with a live-verified Page integration.",
    trigger: manual("post_id"),
    inputs: { post_id: "uuid!" },
    flow: [
      call("socialList", "Load the draft", (c) => ({ query: { id: c.input.post_id } })),
      code("Only drafts can be published", (c) => {
        const p = list(c.last).find((x: any) => x?.id === c.input.post_id) ?? list(c.last)[0];
        if (p && p.status && p.status !== "draft") block(`social.${p.status}`);
        return p ?? {};
      }),
      call("socialRequestPublish", "Request publish (202 approval)", (c) => ({ params: { id: c.input.post_id }, body: {} })),
      gate("Wait for social.publish approval"),
    ],
    depends: ["MX-073"],
    integrations: ["meta_graph", "internal"], mcp: ["mikxx_social_request_publish", "mikxx_approvals_get"], approvals: ["social.publish"],
  },
  {
    id: "MX-075", name: "Content Calendar Scheduler", phase: 11, category: "social",
    description: "Creates draft posts for the week from the brand's content calendar config and asks for review; publishing still needs MX-074 approvals.",
    trigger: cron("0 7 * * 1"),
    flow: [
      code("Expand calendar slots for the coming week", (c) => {
        const monday = new Date(c.now());
        const slots = list(c.config.slots).filter((s: any) => s?.channel_account_id && s?.content);
        if (slots.length === 0) done("no calendar slots");
        return slots.map((s: any) => ({
          channel_account_id: s.channel_account_id,
          content: s.content,
          scheduled_at: new Date(monday.getTime() + num(s.day_offset, 0) * 86_400_000 + num(s.hour, 10) * 3_600_000).toISOString(),
        }));
      }),
      each("calendar slot", (c) => c.last, call("socialCreate", "Create a draft", (c) => ({ body: c.vars.item }))),
      code("Prepare the review request", (c) => alert("Drafts for this week's calendar", { drafts: list(c.last).length }, "low")),
      notify("Ask the content owner to review"),
    ],
    depends: ["MX-073"],
    integrations: ["internal"], mcp: ["mikxx_social_create_post"], config: { slots: [] },
  },
  {
    id: "MX-076", name: "Instagram Comment Responder", phase: 11, category: "social",
    description: "Suggests replies to questions in comments using the KB. Suggestions go to the inbox for a person; nothing is posted automatically.",
    trigger: event("comment.received"),
    inputs: { comment_id: "string!", text: "string!" },
    flow: [
      code("Only questions", (c) => (String(c.input.text ?? "").includes("?") ? c.input : done("not a question"))),
      call("kbSearch", "Find the answer", (c) => ({ query: { q: c.input.text } })),
      code("Draft a short public reply", (c) => {
        const top = list(c.last)[0];
        if (!top) done("no KB answer");
        return { title: "Suggested comment reply", message: `Q: ${c.input.text}\nSuggested: ${String(top.content ?? top.text ?? "").slice(0, 280)}`, priority: "low", external_ref: c.input.comment_id };
      }),
      call("escalationsCreate", "Put the suggested reply in the inbox"),
    ],
    depends: ["MX-034"],
    integrations: ["meta_graph", "internal"], mcp: ["mikxx_kb_search", "mikxx_escalations_create"],
  },
  {
    id: "MX-077", name: "Social Publish Failure Handler", phase: 11, category: "social",
    description: "When a publish fails at Meta, classifies why and alerts the owner. It does not retry publishing without a fresh approval.",
    trigger: event("social.publish_failed"),
    inputs: { post_id: "uuid!", error: "string" },
    flow: [
      code("Classify the Meta error", (c) => {
        const e = String(c.input.error ?? "").toLowerCase();
        const cause = /token|session|oauth/.test(e) ? "reconnect the Page" : /media|image|video/.test(e) ? "fix the media" : /permission/.test(e) ? "re-grant permissions" : "check the post";
        return alert("Social post failed to publish", { post_id: c.input.post_id, cause, error: c.input.error }, "high");
      }),
      notify("Alert the owner"),
    ],
    depends: ["MX-074"],
    integrations: ["meta_graph", "internal"], mcp: ["mikxx_social_list_posts"],
  },
  {
    id: "MX-078", name: "Social Performance Digest", phase: 11, category: "social",
    description: "Weekly digest of published posts ranked by engagement recorded by the API.",
    trigger: cron("0 9 * * 1"),
    flow: [
      call("socialList", "Published posts", () => ({ query: { status: "published" } })),
      code("Rank the week's posts", (c) => {
        const week = list(c.last).filter((p: any) => hoursSince(p?.published_at, c.now()) <= 168);
        const score = (p: any) => num(p?.metrics?.likes) + 2 * num(p?.metrics?.comments) + 3 * num(p?.metrics?.shares);
        const top = [...week].sort((a, b) => score(b) - score(a)).slice(0, 5).map((p: any) => ({ id: p?.id, score: score(p) }));
        return alert("Weekly social digest", { posts: week.length, top }, "low");
      }),
      notify("Send the digest"),
    ],
    integrations: ["internal", "meta_graph"], mcp: ["mikxx_social_list_posts", "mikxx_analytics_summary"],
  },
  {
    id: "MX-079", name: "Cross-Post Repurposer", phase: 11, category: "social",
    description: "Adapts a published Facebook post into an Instagram draft (length, hashtags). The draft needs its own publish approval.",
    trigger: event("social.published"),
    inputs: { post_id: "uuid!", channel: "string" },
    flow: [
      code("Only when a cross-post target is configured", (c) => (c.config.target_channel_account_id && c.input.channel !== "instagram" ? c.input : done("no cross-post target"))),
      call("socialList", "Load the source post", (c) => ({ query: { id: c.input.post_id } })),
      code("Adapt the text for Instagram", (c) => {
        const src = list(c.last).find((p: any) => p?.id === c.input.post_id) ?? list(c.last)[0];
        if (!src?.content) done("source post not found");
        const tags = list<string>(c.config.hashtags).map((t) => (t.startsWith("#") ? t : `#${t}`)).join(" ");
        return { channel_account_id: c.config.target_channel_account_id, content: `${String(src.content).replace(/https?:\/\/\S+/g, "").trim().slice(0, 2000)}\n\n${tags}`.trim(), media: src.media };
      }),
      call("socialCreate", "Create the Instagram draft"),
    ],
    depends: ["MX-074"],
    integrations: ["internal"], mcp: ["mikxx_social_list_posts", "mikxx_social_create_post"], config: { target_channel_account_id: null, hashtags: [] },
  },

  // Phase 12 — Advertising --------------------------------------------------------------------
  {
    id: "MX-080", name: "Ad Campaign Draft", phase: 12, category: "ads",
    description: "Creates an ad campaign draft in Mikxx (not on Meta) with objective, targeting and daily budget in minor units, refused when above the brand's per-campaign cap.",
    trigger: manual("ad_account_id, name, objective, daily_budget_minor, targeting, creative"),
    inputs: { ad_account_id: "string!", name: "string!", objective: "string!", daily_budget_minor: "integer!", targeting: "object", creative: "object" },
    flow: [
      call("adsBudgetGet", "Read budget caps"),
      code("Refuse drafts above the per-campaign cap", (c) => {
        const cap = num(c.last?.per_campaign_daily_cap_minor ?? c.last?.daily_cap_minor, 0);
        const budget = num(c.input.daily_budget_minor);
        if (budget <= 0) block("ads.invalid_budget");
        if (cap > 0 && budget > cap) block("ads.over_campaign_cap", { budget, cap });
        return { ad_account_id: c.input.ad_account_id, name: c.input.name, objective: c.input.objective, daily_budget_minor: budget, targeting: obj(c.input.targeting), creative: obj(c.input.creative) };
      }),
      call("adsCreate", "Save the draft"),
      code("Return the draft id", (c) => ({ ad_campaign_id: c.last?.id })),
    ],
    outputs: { ad_campaign_id: "uuid" },
    integrations: ["internal"], mcp: ["mikxx_ads_get_budget", "mikxx_ads_create_draft"],
  },
  {
    id: "MX-081", name: "Ad Creation Request", phase: 12, category: "ads",
    description: "Requests creating the drafted campaign on Meta. Approval-gated (ads.create_campaign); once approved the API creates it PAUSED, so no spend starts.",
    trigger: manual("ad_campaign_id"),
    inputs: { ad_campaign_id: "uuid!" },
    flow: [
      call("adsList", "Load the draft", (c) => ({ query: { id: c.input.ad_campaign_id } })),
      code("Only drafts", (c) => {
        const a = list(c.last).find((x: any) => x?.id === c.input.ad_campaign_id) ?? list(c.last)[0];
        if (a?.status && a.status !== "draft") block(`ads.${a.status}`);
        return a ?? {};
      }),
      call("adsRequestCreate", "Request creation (202 approval)", (c) => ({ params: { id: c.input.ad_campaign_id }, body: {} })),
      gate("Wait for ads.create_campaign approval"),
    ],
    depends: ["MX-080"],
    integrations: ["meta_marketing", "internal"], mcp: ["mikxx_ads_request_create", "mikxx_approvals_get"], approvals: ["ads.create_campaign"],
  },
  {
    id: "MX-082", name: "Ad Activation Request", phase: 12, category: "ads",
    description: "Requests activating a paused campaign on Meta. Approval-gated with two approvers (ads.activate); spend starts only after both approve.",
    trigger: manual("ad_campaign_id"),
    inputs: { ad_campaign_id: "uuid!" },
    flow: [
      call("adsBudgetGet", "Confirm remaining budget"),
      code("Block when today's cap is already used", (c) => {
        const cap = num(c.last?.daily_cap_minor);
        if (cap > 0 && num(c.last?.spent_today_minor) >= cap) block("ads.daily_cap_reached");
        return {};
      }),
      call("adsRequestActivate", "Request activation (202 approval)", (c) => ({ params: { id: c.input.ad_campaign_id } })),
      gate("Wait for ads.activate approval"),
    ],
    depends: ["MX-081"],
    integrations: ["meta_marketing", "internal"], mcp: ["mikxx_ads_request_activate", "mikxx_approvals_get"], approvals: ["ads.activate"],
  },
  {
    id: "MX-083", name: "Budget Change Request", phase: 12, category: "ads",
    description: "Requests a daily budget change. The API's budget guard answers 422 above hard caps (blocked), or 202 for approval (ads.set_budget, ads.set_budget_over_cap).",
    trigger: manual("ad_campaign_id, daily_budget_minor"),
    inputs: { ad_campaign_id: "uuid!", daily_budget_minor: "integer!" },
    flow: [
      code("Validate the amount", (c) => (num(c.input.daily_budget_minor) > 0 ? { daily_budget_minor: num(c.input.daily_budget_minor) } : block("ads.invalid_budget"))),
      call("adsRequestBudget", "Request the change (202 or 422)", (c) => ({ params: { id: c.input.ad_campaign_id } })),
      gate("Wait for the budget approval"),
    ],
    depends: ["MX-080"],
    integrations: ["meta_marketing", "internal"], mcp: ["mikxx_ads_request_budget", "mikxx_ads_get_budget", "mikxx_approvals_get"], approvals: ["ads.set_budget", "ads.set_budget_over_cap"],
  },
  {
    id: "MX-084", name: "Spend Cap Guard", phase: 12, category: "ads",
    description: "On every spend update, compares today's spend with the brand's daily cap and pauses active campaigns at the cap. Pausing never needs approval.",
    trigger: event("ad.spend_updated"),
    flow: [
      call("adsBudgetGet", "Caps and spend so far"),
      code("Stop while under the cap", (c) => {
        const cap = num(c.last?.daily_cap_minor);
        const spent = num(c.last?.spent_today_minor);
        return cap > 0 && spent >= cap * num(c.config.pause_at_ratio, 1) ? { cap, spent } : done("under the daily cap");
      }),
      call("adsList", "Active campaigns", () => ({ query: { status: "active" } })),
      each("active campaign", (c) => list(c.last).map((a: any) => a?.id).filter(Boolean), call("adsPause", "Pause the campaign", (c) => ({ params: { id: c.vars.item }, body: { reason: "daily_cap" } }))),
      code("Prepare the notice", (c) => alert("Ads paused at the daily cap", { ...c.results["1"], paused: list(c.last).length }, "urgent")),
      notify("Tell admins"),
    ],
    depends: ["MX-082"],
    integrations: ["meta_marketing", "internal"], mcp: ["mikxx_ads_get_budget", "mikxx_ads_pause"], config: { pause_at_ratio: 1 },
  },
  {
    id: "MX-085", name: "Ad Performance Report", phase: 12, category: "ads",
    description: "Daily spend, results and cost per result per campaign from the API's synced insights.",
    trigger: cron("0 8 * * *"),
    flow: [
      call("adsList", "Campaigns with insights"),
      code("Compute cost per result", (c) => {
        const rows = list(c.last).map((a: any) => {
          const spend = num(a?.insights?.spend_minor);
          const results = num(a?.insights?.results);
          return { id: a?.id, name: a?.name, spend_minor: spend, results, cost_per_result_minor: results ? Math.round(spend / results) : null };
        });
        return alert("Daily ads report", rows.slice(0, 30), "low");
      }),
      notify("Send the report"),
    ],
    integrations: ["meta_marketing", "internal"], mcp: ["mikxx_ads_list", "mikxx_analytics_summary"],
  },
  {
    id: "MX-086", name: "Underperforming Ad Pause Suggestion", phase: 12, category: "ads",
    description: "Finds campaigns whose cost per result is far above target and suggests pausing them; pauses only when auto_pause is on (pausing is always safe).",
    trigger: cron("0 */6 * * *"),
    flow: [
      call("adsList", "Active campaigns with insights", () => ({ query: { status: "active" } })),
      code("Compare with the target cost per result", (c) => {
        const target = num(c.config.target_cost_per_result_minor);
        if (target <= 0) done("no target configured");
        return list(c.last)
          .filter((a: any) => num(a?.insights?.results) > 0 && num(a?.insights?.spend_minor) / num(a?.insights?.results, 1) > target * num(c.config.max_cost_ratio, 2))
          .map((a: any) => a?.id)
          .filter(Boolean);
      }),
      each("campaign to pause", (c) => (c.config.auto_pause === true ? list(c.results["1"]) : []), call("adsPause", "Pause", (c) => ({ params: { id: c.vars.item }, body: { reason: "cost_per_result" } }))),
      code("Prepare the suggestion", (c) => alert(c.config.auto_pause ? "Underperforming ads paused" : "Consider pausing these ads", list(c.results["1"]))),
      branch("anything to report", (c) => list(c.results["1"]).length > 0, notify("Suggest actions")),
    ],
    depends: ["MX-085"],
    integrations: ["meta_marketing", "internal"], mcp: ["mikxx_ads_list", "mikxx_ads_pause"], config: { target_cost_per_result_minor: 0, max_cost_ratio: 2, auto_pause: false },
  },
  {
    id: "MX-087", name: "Lead Ad Cost Monitor", phase: 12, category: "ads",
    description: "Joins Lead Ads lead counts with campaign spend to report cost per lead.",
    trigger: cron("30 8 * * *"),
    flow: [
      call("leadsList", "Leads from lead ads", () => ({ query: { source: "lead_ads" } })),
      call("adsList", "Spend per campaign"),
      code("Cost per lead per campaign", (c) => {
        const leads = list(c.results.leadsList).filter((l: any) => hoursSince(l?.created_at, c.now()) <= 24);
        const per: Record<string, number> = {};
        for (const l of leads) {
          const k = String(l?.payload?.campaign_id ?? "unknown");
          per[k] = (per[k] ?? 0) + 1;
        }
        return { rows: list(c.results.adsList).map((a: any) => ({ id: a?.id, leads: per[a?.external_id ?? a?.id] ?? 0, spend_minor: num(a?.insights?.spend_minor), cost_per_lead_minor: per[a?.external_id ?? a?.id] ? Math.round(num(a?.insights?.spend_minor) / per[a?.external_id ?? a?.id]!) : null })) };
      }),
    ],
    depends: ["MX-033"],
    integrations: ["meta_marketing", "internal"], mcp: ["mikxx_leads_list", "mikxx_ads_list"],
  },

  // Phase 13 — CRM -------------------------------------------------------------------------------
  {
    id: "MX-088", name: "Contact Upsert from Any Source", phase: 13, category: "crm",
    description: "Single entry point for other systems to create or update contacts, with consent recorded only with evidence.",
    trigger: webhook("Other systems send {phone, name, email, source, consent_marketing, evidence} to the run endpoint"),
    inputs: { phone: "string!", name: "string", email: "string", source: "string!", consent_marketing: "boolean", evidence: "object" },
    flow: [sub("SW-016", "Upsert the contact with consent handling", (c) => c.input)],
    outputs: { contact_id: "uuid" },
    integrations: ["internal"], mcp: ["mikxx_contacts_upsert", "mikxx_consent_record"],
  },
  {
    id: "MX-089", name: "Stage Change Automation", phase: 13, category: "crm",
    description: "When a contact's CRM stage changes, creates the stage's follow-up task from the brand's playbook.",
    trigger: event("contact.stage_changed"),
    inputs: { contactId: "uuid!", crm_stage: "string!" },
    flow: [
      code("Look up the playbook for the new stage", (c) => {
        const step = obj(obj(c.config.playbook)[c.input.crm_stage]);
        if (!step.task) done("no playbook step for this stage");
        return { kind: "task", summary: String(step.task), due_at: new Date(c.now().getTime() + num(step.due_hours, 24) * 3_600_000).toISOString() };
      }),
      call("activitiesCreate", "Create the follow-up task", (c) => ({ params: { id: c.input.contactId } })),
    ],
    integrations: ["internal"], mcp: ["mikxx_crm_add_activity", "mikxx_crm_set_stage"], config: { playbook: {} },
  },
  {
    id: "MX-090", name: "Follow-up Task Creator", phase: 13, category: "crm",
    description: "When a contact replies to a campaign, creates a follow-up task and moves them to contacted.",
    trigger: event("campaign.replied"),
    inputs: { contactId: "uuid!", campaign_id: "uuid" },
    flow: [
      call("activitiesCreate", "Create a follow-up task", (c) => ({ params: { id: c.input.contactId }, body: { kind: "task", summary: `Replied to campaign ${c.input.campaign_id ?? ""}`.trim(), due_at: new Date(c.now().getTime() + 86_400_000).toISOString() } })),
      call("contactStage", "Move to contacted", (c) => ({ params: { id: c.input.contactId }, body: { crm_stage: "contacted" } })),
    ],
    integrations: ["internal"], mcp: ["mikxx_crm_add_activity", "mikxx_crm_set_stage"],
  },
  {
    id: "MX-091", name: "Overdue Task Reminder", phase: 13, category: "crm",
    description: "Weekday reminder of overdue CRM tasks.",
    trigger: cron("30 9 * * 1-5"),
    flow: [
      call("contactsList", "Contacts with open tasks", () => ({ query: { has_open_tasks: true } })),
      each("contact with open tasks", (c) => list(c.last).map((x: any) => x?.id).filter(Boolean).slice(0, 100), call("activitiesList", "Tasks of the contact", (c) => ({ params: { id: c.vars.item } }))),
      code("Pick overdue tasks", (c) => {
        const overdue = list(c.last).flatMap((r) => list(r)).filter((a: any) => a?.type === "task" && !a?.done && a?.due_at && new Date(a.due_at).getTime() < c.now().getTime());
        return { overdue: overdue.length, ...alert("Overdue CRM tasks", overdue.slice(0, 30).map((a: any) => ({ id: a?.id, text: a?.text, due_at: a?.due_at }))) };
      }),
      branch("any overdue", (c) => c.last.overdue > 0, notify("Remind owners")),
    ],
    integrations: ["internal"], mcp: ["mikxx_crm_list_activities"],
  },
  {
    id: "MX-092", name: "Pipeline Snapshot", phase: 13, category: "crm",
    description: "Weekly counts per pipeline stage, shared with the team.",
    trigger: cron("0 18 * * 5"),
    flow: [
      call("pipeline", "Counts per stage"),
      code("Format the snapshot", (c) => {
        const stages = list(c.last).length ? list(c.last) : Object.entries(obj(c.last?.stages ?? c.last)).map(([stage, count]) => ({ stage, count }));
        return alert("Weekly pipeline", stages, "low");
      }),
      notify("Share the snapshot"),
    ],
    integrations: ["internal"], mcp: ["mikxx_crm_pipeline"],
  },
  {
    id: "MX-093", name: "Duplicate Contact Detector", phase: 13, category: "crm",
    description: "Finds likely duplicate contacts (same email, or same name) and lists them for a person to merge. Never merges or deletes automatically.",
    trigger: cron("0 3 * * 6"),
    flow: [
      call("contactsList", "Contacts", () => ({ query: { limit: 200 } })),
      code("Group likely duplicates", (c) => {
        const groups: Record<string, string[]> = {};
        for (const x of list(c.last)) {
          const key = x?.email ? `email:${String(x.email).toLowerCase()}` : x?.name ? `name:${String(x.name).toLowerCase().trim()}` : null;
          if (key && x?.id) (groups[key] ??= []).push(x.id);
        }
        const dups = Object.entries(groups).filter(([, ids]) => ids.length > 1);
        return { groups: dups.length, ...alert("Possible duplicate contacts", dups.slice(0, 30), "low") };
      }),
      branch("duplicates found", (c) => c.last.groups > 0, notify("List duplicates for review")),
    ],
    integrations: ["internal"], mcp: ["mikxx_contacts_search"],
  },
  {
    id: "MX-094", name: "Won Deal Thank-You", phase: 13, category: "crm",
    description: "When a contact moves to won, sends a transactional thank-you template (consent checked) and logs it.",
    trigger: event("contact.stage_changed"),
    inputs: { contactId: "uuid!", crm_stage: "string!" },
    flow: [
      code("Only for won with a template configured", (c) => (c.input.crm_stage === "won" && c.config.template_id ? c.input : done("not a won stage or no template"))),
      sub("SW-005", "Check consent", (c) => ({ contactId: c.input.contactId, purpose: "transactional" })),
      branch("allowed", (c) => c.last.allowed === true, sub("SW-006", "Send the thank-you template", (c) => ({ contactId: c.input.contactId, kind: "template", purpose: "transactional", template_id: c.config.template_id }))),
      call("activitiesCreate", "Log the outcome", (c) => ({ params: { id: c.input.contactId }, body: { kind: "note", summary: c.results["1"]?.allowed ? "Thank-you message sent" : "Thank-you not sent (no consent)" } })),
    ],
    depends: ["MX-089"],
    integrations: ["whatsapp", "internal"], mcp: ["mikxx_messages_send", "mikxx_crm_add_activity"], config: { template_id: null },
  },
];
