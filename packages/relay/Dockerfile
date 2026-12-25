FROM node:22-alpine AS builder
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/relay/package.json packages/relay/cli.mjs packages/relay/
COPY packages/web/package.json packages/web/
COPY packages/host/package.json packages/host/
COPY desktop/package.json desktop/
COPY mobile/package.json mobile/
RUN pnpm install --frozen-lockfile
COPY packages/protocol packages/protocol
COPY packages/relay packages/relay
COPY packages/web packages/web
RUN pnpm --filter @pi-go/protocol build \
 && pnpm --filter @pi-go/relay build \
 && pnpm --filter @pi-go/web build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8787 WEB_DIST_DIR=/app/packages/web/dist UPDATES_DIR=/app/updates
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=builder /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=builder /app/packages/protocol/node_modules ./packages/protocol/node_modules
COPY --from=builder /app/packages/relay/package.json ./packages/relay/package.json
COPY --from=builder /app/packages/relay/cli.mjs ./packages/relay/cli.mjs
COPY --from=builder /app/packages/relay/dist ./packages/relay/dist
COPY --from=builder /app/packages/relay/node_modules ./packages/relay/node_modules
COPY --from=builder /app/packages/web/dist ./packages/web/dist
RUN mkdir -p /app/updates
EXPOSE 8787
CMD ["node", "packages/relay/dist/cli.js"]
