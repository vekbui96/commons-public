# syntax=docker/dockerfile:1

# commons-public (public NFC gateway) as a container: plan 2026-12-02 Phase 3.
# Production is still the NSSM service on server-pc; deploy/RUNBOOK.md has the cutover.
# Nothing here may hold a secret (the gateway has none). node:sqlite is built in: no native modules.

ARG NODE_IMAGE=node:24.19.0-alpine3.24

# ---- Build stage: dev deps + esbuild -> dist/index.js ----
FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY scripts/build.mjs scripts/build.mjs
COPY vendor/node-kit/ vendor/node-kit/
COPY src/ src/
# /health reports <package version>+<commit>; there is no .git in the build context.
ARG BUILD_COMMIT=""
RUN BUILD_COMMIT="$BUILD_COMMIT" node scripts/build.mjs

# ---- Production deps only (express; pure JS) ----
FROM ${NODE_IMAGE} AS deps
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# ---- Runtime: node, dist/, production node_modules. No npm, no sources. ----
FROM ${NODE_IMAGE} AS runtime

LABEL org.opencontainers.image.source="https://github.com/vekbui96/commons-public" \
      org.opencontainers.image.description="Commons public NFC gateway"

# Package managers are not needed at runtime; dropping them shrinks the image and the attack surface.
# Fixed non-root user 10001 (deploy/compose.yaml's `user:`). /data is the only writable path
# (public.db); /snapshot is mounted read-only.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
           /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && addgroup -S -g 10001 app \
 && adduser -S -D -H -u 10001 -G app -s /sbin/nologin app \
 && mkdir -p /data /snapshot \
 && chown 10001:10001 /data

WORKDIR /app
# package.json carries "type": "module", which dist/index.js needs.
COPY --chown=root:root package.json ./
COPY --from=deps --chown=root:root /src/node_modules/ node_modules/
COPY --from=build --chown=root:root /src/dist/ dist/

# Container defaults. GATEWAY_CONTAINER=1 lets the gateway bind 0.0.0.0 inside the container
# and makes GATEWAY_TRUSTED_PROXIES mandatory (Caddy's address on edge; see deploy/.env.example).
ENV NODE_ENV=production \
    GATEWAY_CONTAINER=1 \
    GATEWAY_HOST=0.0.0.0 \
    GATEWAY_PORT=8792 \
    GATEWAY_SNAPSHOT_PATH=/snapshot/public-tags.json \
    GATEWAY_DB_PATH=/data/public.db

USER 10001:10001
EXPOSE 8792
VOLUME ["/data"]

# Standard /health: 200 unless the database fails. Node's own fetch: nothing extra installed.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.GATEWAY_PORT||8792)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# Exec form: node is PID 1 and gets SIGTERM; src/index.ts closes the server and the db.
# The same flags as the NSSM service (scripts/deploy.ps1).
ENTRYPOINT ["node", "--enable-source-maps", "--max-semi-space-size=1", "--max-old-space-size=48", "--v8-pool-size=1", "dist/index.js"]
