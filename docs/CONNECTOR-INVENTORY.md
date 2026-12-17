# Connector and integration inventory

Checked 2026-12-17 from the Claude Code cloud session that builds Mikxx. Every "Verified" row
comes from a real read-only call made in that session; nothing was written, sent or published.

## Connected claude.ai connectors

| Connector | Status (verified how) | Tools | Permissions seen | Supported operations | Limitations |
|---|---|---|---|---|---|
| Gmail | Working: `list_labels` returned the mailbox's labels | 26 | Full mailbox (OAuth) | Search/read threads, drafts, send, reply, forward, labels, trash, spam | Personal Gmail, not a WhatsApp/Meta channel; sending email is outward-facing |
| Google Drive | Working: `search_files` returned files | 13 | Read all; change only files the connector made (most files report `canEdit:false`) | Search, read, download, create, copy, share, trash | Cannot edit files it did not create |
| Google Sheets | Working: `get_spreadsheet` + `get_values` on the "Integration" sheet | 9 | Read/write by sheet access | Read/update/append values, formulas, sheets | "Integration" sheet has a Mikxx tab, but it is empty |
| Google Docs | Working: `read_doc` on a shared doc | 2 | Read/update by doc access | Read and update docs | Two operations only |
| Google Slides | Connected, **not verified**: no presentation exists in Drive to read | 4 | n/a | Read, read pages/thumbnails, update | Untested |
| Google Calendar | **Not connected** (installed, not authorised) | 0 | none | none | Connect in claude.ai settings |
| HubSpot | Working: `get_user_details` (portal 248389708) | ~50 | CRM read/write; **no `social.read`** (social call refused); **0 ad accounts** connected | CRM objects, marketing email, landing pages, blog, segments, ads (if linked), social (if permitted) | Portal not onboarded; cannot reach Facebook/Instagram/Meta Ads through it today |
| Shopify | Working: `store_info` → store "Mandiram", Basic plan, INR, IST | ~30 | Admin GraphQL for the connected store | Products, orders, customers, discounts, themes | One store; writes affect the live shop |
| Apollo.io | Working: `apollo_users_api_profile` returned the user profile | ~108 | OAuth user; some tools consume credits or send email | Prospect search, enrichment, sequences, tasks, deals | Credit-consuming; outbound email sequences |
| Canva | Working: `list-brand-kits` (returned 0 brand kits) | ~45 | Design read/write | Create/edit/export designs, assets, brand templates | No brand kit set up |
| Mikxx (forms) | Working: `list_forms` returned 19 forms/apps | 10 | Workspace forms | Create/update/publish forms and mini apps, read responses | A **form builder**, not the Mikxx automation platform; no WhatsApp/Meta tools |
| Claude Docs / Artifacts | Working (`guide`, `list_artifacts`) | ~40 | Own artifacts/docs | Publish pages, docs | Not a Meta channel |
| Claude Code memory | Working (`memory_read`) | 6 | Own notes | Notes | n/a |
| Claude Code remote | Working (`get_environment`) | ~35 | Session/environment control | Sessions, environments, schedules | Environment network is limited (see below) |
| Personal Finance | Not loaded in this chat | 0 | n/a | n/a | n/a |

## Plugin MCP servers that failed to connect

adspirer (Meta/Google ads), asana, atlassian, intercom, linear, ahrefs, amplitude, amplitude-eu,
figma, klaviyo, notion, similarweb, slack, supermetrics, uxkin-ui-review: all failed with
`ERR_PROXY_TUNNEL 403` because this session's network allowlist does not include their hosts.
`ListPlugins` shows no plugins enabled on the claude.ai account, so these come from the local
Claude Code plugin setup, not from claude.ai.

## Required integrations for Mikxx

| Integration | Accessible now? | Evidence | What is missing |
|---|---|---|---|
| WhatsApp Business Cloud API | **No** | No connector exists; `graph.facebook.com` refused by the session proxy (403) | Meta app, WABA ID, phone number ID, system-user token, app secret, webhook verify token; host allowlisting |
| Meta Business (Graph API) | **No** | Same proxy refusal; no connector | Business Manager system user + token |
| Facebook Pages | **No** | No connector; HubSpot social permission missing | Page ID + page token (via system user) |
| Instagram | **No** | No connector; `www.instagram.com` is allowlisted but that is the website, not the Graph API | IG Business account linked to a Page |
| Meta Ads (Marketing API) | **No** | Adspirer plugin failed to connect; HubSpot has 0 ad accounts | Ad account ID, `ads_management` token, spending caps |
| n8n | **Self-hosted: yes. Connector: no** | `n8nio/n8n` 3.6.5 image starts here and `/healthz` returns 200 (needs `N8N_LISTEN_ADDRESS=0.0.0.0`); the n8n connector is in the directory but not installed | Not needed any more: n8n was removed at the owner's request and replaced by the built-in workflow engine (see `docs/WORKFLOWS.md`) |
| Anthropic API | **No key** | `api.anthropic.com` reachable; no `ANTHROPIC_API_KEY` set | API key (or `ant auth login`) for the platform's server-side calls |

Directory options found (not installed): n8n connector, Adspirer Social Ads (Meta Ads),
Supermetrics, Windsor.ai, Zapier (Facebook Lead Ads, Instagram).
