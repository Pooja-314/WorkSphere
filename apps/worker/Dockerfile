# syntax=docker/dockerfile:1.7
# =============================================================================
# WorkSphere Worker — Multi-Stage Production Dockerfile
# Build context: repository root (.)
# =============================================================================

# --- Stage 1: Build shared-types & Worker ---
FROM node:22-alpine AS builder

WORKDIR /app

# Copy workspace manifests first for optimal layer caching
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared-types/package.json packages/shared-types/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/

RUN npm ci --ignore-scripts

# Copy source code and compile workspaces
COPY packages/shared-types packages/shared-types
COPY apps/worker apps/worker

RUN npm run build -w @worksphere/shared-types \
  && npm run build -w @worksphere/worker \
  && npm prune --omit=dev

# --- Stage 2: Minimal Non-Root Runtime ---
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production

RUN addgroup -S -g 1001 worksphere \
  && adduser -S -u 1001 -G worksphere worksphere

COPY --from=builder --chown=worksphere:worksphere /app/package.json ./package.json
COPY --from=builder --chown=worksphere:worksphere /app/node_modules ./node_modules
COPY --from=builder --chown=worksphere:worksphere /app/packages/shared-types/package.json ./packages/shared-types/package.json
COPY --from=builder --chown=worksphere:worksphere /app/packages/shared-types/dist ./packages/shared-types/dist
COPY --from=builder --chown=worksphere:worksphere /app/apps/worker/package.json ./apps/worker/package.json
COPY --from=builder --chown=worksphere:worksphere /app/apps/worker/dist ./apps/worker/dist

USER worksphere

HEALTHCHECK --interval=20s --timeout=5s --start-period=20s --retries=3 \
  CMD pgrep -f "apps/worker/dist/index.js" >/dev/null 2>&1 || exit 1

CMD ["node", "apps/worker/dist/index.js"]
