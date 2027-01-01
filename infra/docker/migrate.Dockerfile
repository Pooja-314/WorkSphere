# syntax=docker/dockerfile:1.7
# =============================================================================
# WorkSphere migrations. Carries the exact migrations, SQL and deployment scripts
# of one commit, so application code can never be released against older ones.
# Build context: repository root (.)
# =============================================================================
FROM node:22-alpine

WORKDIR /work

RUN apk add --no-cache openssl

COPY package.json package-lock.json ./
COPY packages/shared-types/package.json packages/shared-types/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/

# The version command downloads Prisma's engine now: the database network has no internet access
RUN npm ci --ignore-scripts --workspaces=false \
  && npx --no-install prisma version \
  && rm -rf /root/.npm

COPY prisma prisma
COPY infra infra

USER node

CMD ["npx", "--no-install", "prisma", "migrate", "deploy"]
