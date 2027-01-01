# WorkSphere Core API (`apps/api`)

Primary Node.js / Express.js REST API for WorkSphere. Owns authentication, RBAC, multi-tenant isolation, versioned `/api/v1` routes, and health/readiness endpoints.

## Architecture (Phase 2A Foundation)

Every feature module follows a strict four-layer separation:

```text
routes -> controllers -> services -> repositories
```

- **`src/config/env.ts`**: Strict Zod validation of all runtime environment variables. Refuses startup if privileged/migration database roles (`worksphere_admin`, `worksphere_bootstrap`, `worksphere_auth_definer`, `postgres`) are supplied in runtime URLs, if `JWT_ACCESS_SECRET` or `COOKIE_SECRET` is weak (< 32 chars or placeholder), or if `CORS_ORIGINS` includes `*`.
- **`src/db/` & Role-Isolated PostgreSQL Clients**:
  - `src/db/appDb.ts` (`worksphere_app`, `DATABASE_URL`): General runtime pool with explicit `BEGIN` / `COMMIT` / `ROLLBACK` transaction helpers and parameterized `pg_catalog.set_config(..., true)` (`SET LOCAL`) for `app.current_org_id`, `app.current_user_id`, and `app.invitation_token_hash`.
  - `src/modules/auth/authDbClient.ts` (`worksphere_authenticator`, `DATABASE_AUTH_URL`): Isolated auth-lookup pool invoking strictly the 3 audited `private.auth_*` `SECURITY DEFINER` functions (`auth_find_user_by_email`, `auth_find_refresh_token`, `auth_find_invitation_by_token`).
  - `src/modules/platform-audit/platformAuditDbClient.ts` (`worksphere_platform_auditor`, `DATABASE_PLATFORM_AUDIT_URL`): Isolated read-only pool for `public.platform_audit_logs`.
  - `src/db/dbPools.ts`: Manages lifecycle and clean shutdown (`closeAll()`) of all three pools.
- **`src/middleware/`**:
  - `requestId.ts`: Propagates safe incoming `X-Request-Id` or generates a UUID and echoes `X-Request-Id` on every response.
  - `helmet` + strict `cors` allowlist + signed `cookie-parser` + bounded `express.json({ limit: '1mb' })`.
  - `validate.ts`: Zod validation for `params`, `query`, and `body`.
  - `rateLimit.ts`: `express-rate-limit` factory with safe local in-memory fallback.
  - `authenticate.ts`: HS256 JWT verification foundation attaching `req.user = { id, isPlatformAdmin, jti }`.
  - `errorHandler.ts`: Centralized safe `ApiErrorPayload` formatter that never exposes stack traces, SQL errors, credentials, or token hashes.
- **`src/modules/health/`**:
  - `GET /health`: Process liveness probe (`200 OK` with `X-Request-Id`).
  - `GET /ready`: Dependency readiness probe verifying `appDb`, `authDb`, and `platformAuditDb` connectivity (`200` ready, `503` not ready).
- **`src/server.ts`**: Binds on `127.0.0.1:PORT` and handles `SIGINT` / `SIGTERM` with graceful HTTP drain and PostgreSQL pool cleanup.

## Runtime Environment Variables

| Variable                       | Required                        | Validation / Constraint                                                 |
| ------------------------------ | ------------------------------- | ----------------------------------------------------------------------- |
| `NODE_ENV`                     | No (`development`)              | `development`, `test`, or `production`                                  |
| `PORT`                         | No (`4000`)                     | Integer `1..65535`                                                      |
| `LOG_LEVEL`                    | No (`info`)                     | Pino log level (`fatal`..`trace`, `silent`)                             |
| `CORS_ORIGINS`                 | Yes                             | Comma-separated `http://` or `https://` origins (no `*`)                |
| `DATABASE_URL`                 | Yes                             | PostgreSQL URL authenticating strictly as `worksphere_app`              |
| `DATABASE_AUTH_URL`            | Yes                             | PostgreSQL URL authenticating strictly as `worksphere_authenticator`    |
| `DATABASE_PLATFORM_AUDIT_URL`  | Yes                             | PostgreSQL URL authenticating strictly as `worksphere_platform_auditor` |
| `JWT_ACCESS_SECRET`            | Yes                             | Minimum 32 chars, no placeholder/repeated-char values                   |
| `JWT_ACCESS_TTL`               | No (`15m`)                      | Access JWT expiration window                                            |
| `JWT_REFRESH_TTL_DAYS`         | No (`7`)                        | Integer `1..90`                                                         |
| `COOKIE_SECRET`                | Yes                             | Minimum 32 chars, no placeholder/repeated-char values                   |
| `COOKIE_DOMAIN`                | No (`localhost`)                | Cookie domain                                                           |
| `COOKIE_SECURE`                | No (`false`)                    | `'true'` or `'false'` (must be `'true'` in `production`)                |
| `EMAIL_PROVIDER`               | No (`smtp`)                     | `smtp`, `resend`, or `memory`                                           |
| `SMTP_HOST` / `SMTP_PORT`      | No (`127.0.0.1` / `1025`)       | Local Mailpit SMTP settings                                             |
| `EMAIL_FROM`                   | No (`noreply@worksphere.local`) | Valid email address                                                     |
| `RATE_LIMIT_WINDOW_MS`         | No (`60000`)                    | Minimum `1000` ms                                                       |
| `RATE_LIMIT_MAX_REQUESTS`      | No (`100`)                      | General `/api/v1` limit per window                                      |
| `AUTH_RATE_LIMIT_MAX_REQUESTS` | No (`20`)                       | Auth endpoint limit per window                                          |

> **Security Rule:** `DATABASE_MIGRATION_URL` (`worksphere_admin`) and `worksphere_bootstrap` must **never** be configured or imported by `apps/api`.

## Local Scripts

```bash
npm run dev -w @worksphere/api
npm run build -w @worksphere/api
npm run typecheck -w @worksphere/api
npm run test -w @worksphere/api
```
