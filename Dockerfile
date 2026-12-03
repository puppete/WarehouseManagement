FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:24-bookworm-slim AS builder
ARG RELEASE_ID=local-0-3-0
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 RELEASE_ID=$RELEASE_ID
COPY --from=dependencies /app/node_modules ./node_modules
COPY . .
RUN node scripts/write-release.mjs && npm run build

FROM node:24-bookworm-slim AS runner
ARG RELEASE_ID=local-0-3-0
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000 RELEASE_ID=$RELEASE_ID
LABEL org.opencontainers.image.revision=$RELEASE_ID
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/lib ./lib
COPY --from=builder --chown=node:node /app/db ./db
COPY --from=builder --chown=node:node /app/scripts ./scripts
COPY --from=builder --chown=node:node /app/release.json ./release.json
COPY --chown=node:node deploy/entrypoint.sh ./entrypoint.sh
RUN node --input-type=module -e "await import('./lib/db.mjs'); await import('./lib/auth.mjs')"
RUN node scripts/check-release.mjs --metadata "$RELEASE_ID"
USER node
EXPOSE 3000
ENTRYPOINT ["sh", "/app/entrypoint.sh"]
