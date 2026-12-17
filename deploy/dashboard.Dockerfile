# Builds the dashboard to static files; Caddy serves them.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/mcp/package.json apps/mcp/
COPY apps/dashboard/package.json apps/dashboard/
RUN npm ci --no-audit --no-fund --workspaces --include-workspace-root
COPY apps/dashboard ./apps/dashboard
RUN npm run build -w @mikxx/dashboard

FROM caddy:2-alpine
COPY --from=build /app/apps/dashboard/dist /srv/dashboard
