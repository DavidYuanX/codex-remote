# syntax=docker/dockerfile:1.7

FROM node:22-bookworm-slim AS build

WORKDIR /app
RUN npm install --global pnpm@12.15.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/package.json
COPY apps/connector/package.json apps/connector/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/protocol/package.json packages/protocol/package.json
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm build

FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data \
    WEB_DIST=/app/apps/web/dist

WORKDIR /app

RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin codexremote \
    && mkdir -p /data \
    && chown codexremote:codexremote /data

COPY --from=build --chown=codexremote:codexremote /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=build --chown=codexremote:codexremote /app/node_modules ./node_modules
COPY --from=build --chown=codexremote:codexremote /app/apps/server/package.json ./apps/server/package.json
COPY --from=build --chown=codexremote:codexremote /app/apps/server/dist ./apps/server/dist
COPY --from=build --chown=codexremote:codexremote /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=build --chown=codexremote:codexremote /app/apps/web/dist ./apps/web/dist
COPY --from=build --chown=codexremote:codexremote /app/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=build --chown=codexremote:codexremote /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=build --chown=codexremote:codexremote /app/packages/protocol/node_modules ./packages/protocol/node_modules

USER codexremote
VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["node", "apps/server/dist/index.js"]
