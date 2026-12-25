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
COPY packages/host packages/host
RUN pnpm --filter @pi-go/protocol build \
 && pnpm --filter @pi-go/relay build \
 && pnpm --filter @pi-go/host build

FROM node:22-alpine
ARG PI_CLI_VERSION=1.11.0
ARG PI_GO_HOST_BUILD_ID=builtin
WORKDIR /app
RUN apk add --no-cache git bash curl python3 \
 && npm install -g "@earendil-works/pi-coding-agent@${PI_CLI_VERSION}"
ENV NODE_ENV=production PI_GO_HOST_BUILD_ID=${PI_GO_HOST_BUILD_ID}
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=builder /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=builder /app/packages/protocol/node_modules ./packages/protocol/node_modules
COPY --from=builder /app/packages/host/package.json ./packages/host/package.json
COPY --from=builder /app/packages/host/dist ./packages/host/dist
COPY --from=builder /app/packages/host/node_modules ./packages/host/node_modules
RUN mkdir -p /workspace
EXPOSE 7788
CMD ["node", "packages/host/dist/cli.js", "supervisor"]
