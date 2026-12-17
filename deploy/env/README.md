# Environment files

`deploy/deploy.sh <environment>` reads `.env.<environment>` from the repository root
(`.env.production`, `.env.staging`). Create each from `.env.example`; never commit them.

| Variable | production | staging |
|---|---|---|
| COMPOSE_PROJECT_NAME | mikxx | mikxx-staging |
| AUTOMATION_HOST | automation.mikxx.com | automation-staging.mikxx.com |
| MCP_HOST | mcp.mikxx.com | mcp-staging.mikxx.com |
| PUBLIC_BASE_URL | https://automation.mikxx.com | https://automation-staging.mikxx.com |
| CORS_ORIGINS | https://automation.mikxx.com | https://automation-staging.mikxx.com |
| MCP_PUBLIC_URL | https://mcp.mikxx.com/mcp | https://mcp-staging.mikxx.com/mcp |
| ACME_CA | Let's Encrypt production (default) | Let's Encrypt staging while testing DNS, then production |
| OUTBOUND_TRANSPORT | dry_run until live mode is approved | dry_run (forced by the overlay) |
| Meta assets | the brand's real assets | separate test assets and test numbers only |
| Secrets | unique | unique (never copy production secrets or `MIKXX_MASTER_KEY`) |

Both hostnames need an A record (IPv4, publicly routable) pointing at that environment's
server before the first start: Claude's servers cannot reach IPv6-only or private addresses,
and Caddy needs DNS to obtain certificates. The names above are proposals until the owner
confirms the domain and creates the records.
