# Launch readiness by phase

Generated 2026-12-17T07:48:11.456Z by `npm run readiness` from evidence in `reports/`. Nothing here is self-reported.

- **Score** counts everything, including live integration tests and owner sign-offs.
- **Engineering** counts only code, automated tests and build checks.

Overall: **60%** launch readiness, **100%** engineering.

| # | Phase | Score | Engineering | Launch ready | Missing |
|---|---|---|---|---|---|
| 1 | Infrastructure | 79% | 100% | **no** | Production server, DNS and backups in place (awaiting owner) |
| 2 | Meta Business integration | 53% | 100% | **no** | Live token check (whoAmI) (not run: no credentials); Meta Business verification done (awaiting owner) |
| 3 | WhatsApp setup | 41% | 100% | **no** | Template list from WABA (not run: no credentials); Test message to own number (not run: no credentials); Display name and number approved by Meta (awaiting owner) |
| 4 | Webhook management | 47% | 100% | **no** | Webhook verification handshake from Meta (not run: no credentials); Real inbound event processed (not run: no credentials) |
| 5 | Claude MCP connection | 71% | 100% | **no** | Connector added in Claude and used (awaiting owner) |
| 6 | AI knowledge base | 58% | 100% | **no** | Brand knowledge loaded and reviewed (awaiting owner) |
| 7 | Customer support automation | 50% | 100% | **no** | Live Claude structured reply (not run: no credentials); Escalation team staffed (awaiting owner) |
| 8 | Marketing campaigns | 54% | 100% | **no** | Approved MARKETING template exists (not run: no credentials); Consent wording approved (awaiting owner) |
| 9 | Lead generation | 50% | 100% | **no** | Lead form read (not run: no credentials); Lead consent mapping confirmed (awaiting owner) |
| 10 | Social media management | 50% | 100% | **no** | Page and IG account readable (not run: no credentials); Test post on a test page (approved) (not run: no credentials) |
| 11 | Advertising automation | 50% | 100% | **no** | Ad account readable (not run: no credentials); Spend caps decided by owner (awaiting owner) |
| 12 | CRM | 100% | 100% | yes | — |
| 13 | Superadmin dashboard | 79% | 100% | **no** | Admins onboarded (awaiting owner) |
| 14 | Security | 56% | 100% | **no** | Independent security review (awaiting owner); MFA decision (awaiting owner) |
| 15 | Testing | 67% | 100% | **no** | Live verification suite run (not run: no credentials) |
| 16 | Workflows (120) | 82% | 100% | **no** | Workflows enabled per brand after review (awaiting owner) |
| 17 | Production deployment | 35% | 100% | **no** | Deployed with HTTPS (awaiting owner); Live mode approved by two superadmins (awaiting owner) |
