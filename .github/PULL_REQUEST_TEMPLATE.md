## Summary

<!-- Describe what this pull request changes and why. -->

## Linked Issue & Assessment

- Issue: #
- Assessment(s): <!-- e.g., A02, A03, A04 -->

## Type of Change

- [ ] Feature (`feat`)
- [ ] Bug fix (`fix`)
- [ ] Security / Tenant isolation (`security`)
- [ ] Database migration (`db`)
- [ ] Infrastructure / CI (`chore` / `ci`)
- [ ] Documentation (`docs`)

## Engineering & Security Review Checklist

- [ ] **Tenant Isolation:** All tenant-scoped queries enforce `organizationId` and PostgreSQL RLS context.
- [ ] **Server-Side Enforcement:** Business rules, RBAC permissions, and input validation are enforced on the server (never UI-only).
- [ ] **Concurrency & Atomicity:** Multi-step mutations run inside database transactions; task updates enforce optimistic concurrency (`version`).
- [ ] **Secrets Hygiene:** No secrets, tokens, or real `.env` files are committed.
- [ ] **Testing:** Automated tests cover main success path, invalid input, authorization/boundary cases, and at least one failure path.
- [ ] **Code Quality:** `npm run lint`, `npm run format:check`, `npm run typecheck`, and Python `ruff` checks pass.
- [ ] **Documentation:** Relevant READMEs, OpenAPI specs, or architecture docs are updated.

## Verification Evidence

<!-- Paste test command outputs, screenshots, or logs here. -->
