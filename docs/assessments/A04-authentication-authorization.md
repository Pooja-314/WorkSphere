# Assessment 04 — Authentication, Authorization, Tenant Isolation & Audit Architecture

This document summarizes WorkSphere's Phase 2 implementation covering secure authentication, short-lived JWT access tokens, refresh-token rotation with reuse detection, 5-role RBAC, multi-tenant isolation, invitation lifecycle security, and tenant/platform audit logging.

## 1. Six-Role PostgreSQL Isolation

`apps/api` connects exclusively through three least-privilege runtime pools (`apps/api/src/db/dbPools.ts`):

| Runtime Client                                          | PostgreSQL Role               | Scope                                                                                     |
| ------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------- |
| `AppDbClient` (`DATABASE_URL`)                          | `worksphere_app`              | Normal transactional runtime queries under `FORCE RLS` + `SET LOCAL` context              |
| `AuthDbClient` (`DATABASE_AUTH_URL`)                    | `worksphere_authenticator`    | Pre-auth lookups strictly via the 3 audited `private.auth_*` `SECURITY DEFINER` functions |
| `PlatformAuditDbClient` (`DATABASE_PLATFORM_AUDIT_URL`) | `worksphere_platform_auditor` | Read-only `SELECT` on `public.platform_audit_logs`                                        |

`worksphere_admin` (`DATABASE_MIGRATION_URL`) and `worksphere_bootstrap` are explicitly rejected at startup by `apps/api/src/config/env.ts` (`FORBIDDEN_RUNTIME_DB_USERS`).

## 2. Authentication & Refresh-Token Security

- **Password Hashing:** Argon2id (`argon2.hash(..., { type: argon2.argon2id })`) with constant-time dummy verification on unknown emails (`apps/api/src/modules/auth/auth.crypto.ts`).
- **Access Tokens:** Short-lived HS256 JWTs (`15m`) carrying strictly `{ sub, isPlatformAdmin, jti, iat, exp }`. Organization IDs and membership roles are **never** embedded in access JWTs.
- **Refresh Tokens:** 32-byte CSPRNG opaque tokens stored exclusively as SHA-256 hex digests in `public.refresh_tokens.token_hash` and delivered in `HttpOnly; SameSite=Lax; Path=/api/v1/auth` cookies (`Secure=true` enforced in production).
- **Rotation & Reuse Detection:** `POST /api/v1/auth/refresh` locks the token row with `SELECT ... FOR UPDATE`. Presenting any previously rotated or revoked token immediately revokes every active token in `token_family_id`, writes `AUTH_REFRESH_TOKEN_REUSE_DETECTED` to `public.platform_audit_logs`, commits the revocation/audit transaction, clears the cookie, and returns `401 REFRESH_TOKEN_REUSE_DETECTED`.
- **CSRF / Origin Protection:** `POST /api/v1/auth/refresh` and `POST /api/v1/auth/logout` are protected by `createRequireTrustedOriginMiddleware` (`apps/api/src/middleware/requireTrustedOrigin.ts`), which rejects `Sec-Fetch-Site: cross-site`, requires exact origin matching against `CORS_ORIGINS` (blocking same-site sibling subdomains), falls back to `Referer` origin parsing only when `Origin` is absent, and rejects requests missing both `Origin` and `Referer`.

## 3. Five-Role RBAC & Tenant Context

- **Roles:** `PLATFORM_ADMIN` (verified live from `public.users.is_platform_admin` + `is_active`), `OWNER`, `PROJECT_MANAGER`, `TEAM_MEMBER`, `AUDITOR`.
- **Tenant Resolution:** `createRequireTenantContextMiddleware` (`apps/api/src/middleware/requireTenantContext.ts`) validates `:orgId`, queries `public.memberships` under `withUserTx(req.user.id)` before setting `app.current_org_id`, denies non-members with `403 ORGANIZATION_ACCESS_DENIED`, and enforces the centralized deny-by-default permission matrix (`apps/api/src/lib/rbac.ts`).
- **Concurrent Last-Owner Protection:** `OrganizationRepository.lockOwnerMemberships` locks active `OWNER` rows (`JOIN public.users u ON u.id = m.user_id ... AND u.is_active = true ORDER BY m.id ASC FOR UPDATE OF m`), preventing concurrent demotion, removal, or self-leave from leaving an organization with zero active owners (`409 LAST_OWNER_PROTECTED`).

## 4. Invitation Lifecycle & Token Security

| Endpoint                                                        | Auth / Role   | Behavior                                                                                                                                                                                     |
| --------------------------------------------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/organizations/:orgId/invitations`                 | `OWNER`       | Generates 32-byte CSPRNG token, persists SHA-256 `token_hash`, writes `INVITATION_CREATED` audit log (no raw token/hash), emails link via local Mailpit (`127.0.0.1:1025`) or `MemoryMailer` |
| `GET /api/v1/organizations/:orgId/invitations`                  | `OWNER`       | Lists org invitations without `token_hash` (column-level `SELECT` enforced by PostgreSQL)                                                                                                    |
| `DELETE /api/v1/organizations/:orgId/invitations/:invitationId` | `OWNER`       | Revokes pending invitation and records `INVITATION_REVOKED` audit event                                                                                                                      |
| `POST /api/v1/invitations/validate`                             | Authenticated | Resolves token via `worksphere_authenticator`, verifies expiry, unaccepted state, and matching authenticated email via RLS                                                                   |
| `POST /api/v1/invitations/accept`                               | Authenticated | Atomically locks invitation (`SELECT ... FOR UPDATE`), inserts `public.memberships` row, sets `accepted_at = now()`, and writes `INVITATION_ACCEPTED` audit log                              |

## 5. Audit Logging Architecture

- **Tenant Audit Logs (`public.audit_logs`):** Append-only (`REVOKE UPDATE, DELETE` + trigger `trg_audit_logs_append_only`), `FORCE RLS` scoped by `organization_id = app.current_org_id`. Readable via `GET /api/v1/organizations/:orgId/audit-logs` strictly by `OWNER` and `AUDITOR`.
- **Platform Audit Logs (`public.platform_audit_logs`):** `INSERT`-only for `worksphere_app` (auth/session/security events), `SELECT`-only for `worksphere_platform_auditor`. Readable via `GET /api/v1/platform/audit-logs` strictly by live-verified `PLATFORM_ADMIN`.
- **Sanitization:** Passwords, cookies, refresh tokens, raw invitation tokens, and token hashes are never stored in audit metadata or returned in API responses.

## 6. Verification Commands

```bash
npm run format:check
npm run lint
npm run typecheck
npm run build -w @worksphere/api
npm run test -w @worksphere/api
npm run test:db
```
