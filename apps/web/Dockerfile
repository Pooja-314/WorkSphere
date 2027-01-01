# syntax=docker/dockerfile:1.7
# =============================================================================
# WorkSphere Web (Next.js Standalone) — Multi-Stage Production Dockerfile
# Build context: repository root (.)
# =============================================================================

# --- Stage 1: Build shared-types & Next.js Standalone Output ---
FROM node:22-alpine AS builder

WORKDIR /app

ARG NEXT_PUBLIC_API_URL=http://localhost:4000/api/v1
ARG NEXT_PUBLIC_WS_URL=http://localhost:4000

ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL} \
    NEXT_PUBLIC_WS_URL=${NEXT_PUBLIC_WS_URL} \
    NEXT_TELEMETRY_DISABLED=1

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared-types/package.json packages/shared-types/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/

RUN npm ci --ignore-scripts

COPY packages/shared-types packages/shared-types
COPY apps/web apps/web

RUN mkdir -p apps/web/public \
  && npm run build -w @worksphere/shared-types \
  && npm run build -w @worksphere/web

# --- Stage 2: Minimal Non-Root Runtime ---
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    NEXT_TELEMETRY_DISABLED=1

RUN addgroup -S -g 1001 worksphere \
  && adduser -S -u 1001 -G worksphere worksphere

COPY --from=builder --chown=worksphere:worksphere /app/apps/web/.next/standalone ./
COPY --from=builder --chown=worksphere:worksphere /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder --chown=worksphere:worksphere /app/apps/web/public ./apps/web/public

USER worksphere

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/ >/dev/null 2>&1 || exit 1

CMD ["node", "apps/web/server.js"]
