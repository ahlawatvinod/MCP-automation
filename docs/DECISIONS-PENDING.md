# Decisions and inputs only the owner can provide

Work on these items is built and waiting; nothing below was guessed or activated.

| # | Needed | Why it blocks | Unblocks |
|---|---|---|---|
| 1 | Meta Business account with Business Verification, one Meta app (App ID + secret) | Graph, WhatsApp and Marketing API calls need it | Phases 2, 3, 4, 9, 10, 11 live tests |
| 2 | Per brand: WABA ID, phone number ID, system-user token, test phone numbers | Live WhatsApp verification | Phase 3, 7, 8 |
| 3 | Per brand: Facebook Page ID, Instagram business account ID, ad account ID | Publishing and ads verification | Phases 10, 11 |
| 4 | Network access for this build environment to `graph.facebook.com` (currently refused by the session proxy) **or** run `scripts/verify-integrations.ts` on your server | Live tests cannot run from here | All live verification |
| 5 | Anthropic API key (Console account) for the platform | Claude support replies; without it every conversation goes to a person | Phase 7 live test |
| 6 | Ad spend caps per brand (daily, monthly, max % change) | Caps are 0, so no spend is possible | Phase 11 |
| 7 | Consent wording shown on website and lead forms, and which lead-form question records marketing consent | Marketing consent is never assumed | Phases 8, 9 |
| 8 | Which brands/websites to onboard first, their display names and default language | Brand records | Onboarding |
| 9 | Hosting server, domain names and backup location | Production deployment | Phase 17 |
| 10 | Second superadmin person | Live mode and critical approvals need two people | Phase 17 |
| 11 | Whether to add MFA for dashboard sign-in before launch (recommended) | Security hardening | Phase 14 |
| 12 | Whether to ingest daily ad spend from Meta Insights (read-only, scheduled) | `ad.spend_updated` has no emitter, so budget-guard workflows only run manually or on cron | Phase 11 budget alerts |
| 13 | Whether to subscribe to Page/Instagram comment webhooks | `comment.received` has no emitter; comment-reply workflows only run manually | Phase 10 comment handling |
| 14 | How Claude connects in production: claude.ai custom connectors need OAuth, the MCP server uses brand-scoped bearer keys (works today in Claude Desktop / Claude Code) | Remote connector in claude.ai | Phase 5 on claude.ai |
