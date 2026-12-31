# syntax=docker/dockerfile:1.7
# =============================================================================
# Runs the database integration suites on any computer. Used only by
# docker-compose.integration.yml, never deployed.
# Build context: repository root (.)
# =============================================================================
FROM node:22-bookworm-slim AS node

# Brings bash and the PostgreSQL 16 client tools, the same version as the test server
FROM postgres:16-bookworm

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm

WORKDIR /work

COPY package.json package-lock.json ./
COPY packages/shared-types/package.json packages/shared-types/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
RUN npm ci --ignore-scripts --workspaces=false && rm -rf /root/.npm

COPY tsconfig.base.json jest.db.config.mjs ./
COPY .github .github
COPY prisma prisma
COPY infra infra
COPY tests tests

ENTRYPOINT []
CMD ["node", "node_modules/jest/bin/jest.js", "--config", "jest.db.config.mjs", "--runInBand"]
