# One image for the API, worker, MCP server and migration job (selected by command).
# TypeScript runs through tsx; there is no separate build step to drift from the source.
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/mcp/package.json apps/mcp/
COPY apps/dashboard/package.json apps/dashboard/
RUN npm ci --omit=dev --no-audit --no-fund --workspaces --include-workspace-root

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
RUN apk add --no-cache tini && addgroup -S mikxx && adduser -S mikxx -G mikxx
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY packages ./packages
COPY apps/api ./apps/api
COPY apps/worker ./apps/worker
COPY apps/mcp ./apps/mcp
COPY db ./db
COPY scripts ./scripts
COPY workflows ./workflows
USER mikxx
ENTRYPOINT ["/sbin/tini", "--"]
# Override per service: api | worker | mcp | migrate
CMD ["node", "--import", "tsx", "apps/api/src/main.ts"]
