# Postgres with the role-setup script built in (Coolify mounts no repository files).
FROM postgres:16-alpine
COPY db/init/ /docker-entrypoint-initdb.d/
