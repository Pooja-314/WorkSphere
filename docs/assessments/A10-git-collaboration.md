# Assessment 10 — Git & Engineering Collaboration

This document defines the branching, commit, pull request, code ownership, and conflict resolution standards for WorkSphere.

## 1. Branching Strategy (Trunk-Based / Feature Branches)

- `main` — Always deployable, protected branch. Direct pushes are disallowed once hosted on GitHub.
- Feature & fix branches are cut from `main` using consistent prefixes:
  - `feat/<short-topic>` (e.g., `feat/m1-prisma-rls-schema`)
  - `fix/<short-topic>` (e.g., `fix/task-version-conflict-status`)
  - `chore/<short-topic>` (e.g., `chore/m0-repo-scaffold`)
  - `docs/<short-topic>` (e.g., `docs/a10-git-workflow`)
  - `test/<short-topic>` (e.g., `test/tenant-isolation-e2e`)

## 2. Commit Message Convention (Conventional Commits)

Format: `<type>(<scope>): <imperative summary>`

Examples:

- `chore(repo): initialize npm workspaces and governance templates`
- `feat(auth): implement refresh token rotation with family reuse detection`
- `fix(tasks): return 409 Conflict on stale optimistic lock version`
- `test(rls): add cross-tenant isolation integration tests`
- `docs(a10): document branching and conflict resolution workflow`

## 3. Code Ownership & Pull Requests

- `.github/CODEOWNERS` automatically requests reviews from designated owners whenever sensitive paths (`/prisma/`, `/apps/api/`, `/apps/worker/`, `/apps/analytics/`, `/infra/`, `/.github/`) are modified.
- **Important:** `CODEOWNERS` alone only requests reviews; **actual mandatory reviewer approval before merging is enforced only when GitHub Branch Protection or Repository Rulesets ("Require a pull request before merging" + "Require review from Code Owners") are enabled on `main`**.
- `.github/PULL_REQUEST_TEMPLATE.md` requires verifying tenant isolation, server-side validation, transactions, secret hygiene, tests, and linters before merge.
- `.github/ISSUE_TEMPLATE/` standardizes feature tasks and bug/incident reports.

## 4. GitHub Branch Protection Settings (Apply on Remote Repo)

When the repository is pushed to GitHub, enable on `main`:

1. Require a pull request before merging (at least 1 approval where collaborators exist; require review from Code Owners).
2. Require status checks to pass before merging (`node-quality`, `node-tests`, `python-tests`, `security-scan`, `docker-build`, `e2e-tests`).
3. Require branches to be up to date before merging.
4. Restrict force pushes and branch deletions on `main`.

## 5. Conflict Resolution Standard

When a feature branch falls behind `main`:

```bash
git fetch origin
git rebase origin/main
# Resolve conflicts carefully, verify tests locally:
npm run lint && npm run typecheck && npm test
git push --force-with-lease
```

Never use blind `--force`; always use `--force-with-lease` on feature branches only.
