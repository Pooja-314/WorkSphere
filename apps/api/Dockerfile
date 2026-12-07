# syntax=docker/dockerfile:1.7
# =============================================================================
# WorkSphere API — Multi-Stage Production Dockerfile (Workspace-Scoped Prod Deps)
# Build context: repository root (.)
# =============================================================================

# --- Stage 1: Compile shared-types & API ---
FROM node:22-alpine AS builder

WORKDIR /app

# Copy workspace manifests first for optimal layer caching
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared-types/package.json packages/shared-types/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/

RUN npm ci --ignore-scripts

# Copy source code, Prisma schema, and compile workspaces + Prisma Client
COPY prisma/schema.prisma prisma/schema.prisma
COPY packages/shared-types packages/shared-types
COPY apps/api apps/api

RUN npx prisma generate \
  && npm run build -w @worksphere/shared-types \
  && npm run build -w @worksphere/api

# --- Stage 2: Production Dependencies Only (API + shared-types + root runtime deps) ---
FROM node:22-alpine AS prod-deps

WORKDIR /app

# Native build toolchain for argon2 if prebuilt musl binaries are unavailable
RUN apk add --no-cache python3 make g++

COPY package.json package-lock.json ./
COPY packages/shared-types/package.json packages/shared-types/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/

RUN npm ci --omit=dev --ignore-scripts \
      --workspace=@worksphere/shared-types \
      --workspace=@worksphere/api \
      --include-workspace-root \
  && npm rebuild argon2 \
  && rm -rf /root/.npm

# --- Stage 3: Minimal Non-Root Runtime ---
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4000

RUN addgroup -S -g 1001 worksphere \
  && adduser -S -u 1001 -G worksphere worksphere

COPY --from=prod-deps --chown=worksphere:worksphere /app/package.json ./package.json
COPY --from=prod-deps --chown=worksphere:worksphere /app/node_modules ./node_modules
COPY --from=builder --chown=worksphere:worksphere /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder --chown=worksphere:worksphere /app/packages/shared-types/package.json ./packages/shared-types/package.json
COPY --from=builder --chown=worksphere:worksphere /app/packages/shared-types/dist ./packages/shared-types/dist
COPY --from=builder --chown=worksphere:worksphere /app/apps/api/package.json ./apps/api/package.json
COPY --from=builder --chown=worksphere:worksphere /app/apps/api/dist ./apps/api/dist
COPY --chown=worksphere:worksphere docs/openapi/worksphere-api.openapi.yaml ./docs/openapi/worksphere-api.openapi.yaml

USER worksphere

EXPOSE 4000

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4000/health >/dev/null 2>&1 || exit 1

CMD ["node", "apps/api/dist/server.js"]
