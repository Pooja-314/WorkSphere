# Assessment A01 — Frontend Architecture (`@worksphere/web`)

## 1. Overview & Technology Stack

The WorkSphere web frontend (`apps/web`, workspace `@worksphere/web`) is implemented with:

- **Framework**: Next.js 15 App Router (`next@15.5.x`, `output: 'standalone'` for container deployment)
- **UI Runtime**: React 19 + TypeScript 5.7 (`strict: true`, `noUncheckedIndexedAccess: true`)
- **Styling**: Tailwind CSS v3 with dark/light slate palette (`darkMode: 'class'`) and `lucide-react` icons
- **Server State Management**: TanStack Query v5 (`@tanstack/react-query`)
- **Client Validation**: Zod (`zod@3.x`) aligned with backend Express request schemas
- **Testing**: Vitest v3 + React Testing Library + `jsdom` (unit & component tests) and Playwright (`@playwright/test`) E2E specifications

---

## 2. App Router Server vs. Client Component Boundaries

WorkSphere enforces clean Server/Client boundaries across the App Router tree:

- **Server Components (default)**:
  - `src/app/layout.tsx`: Defines static HTML metadata, document language, skip-to-content accessibility landmark, and mounts the client `<AppProviders>` boundary.
  - `src/app/page.tsx`: Server-side redirect from `/` to `/dashboard`.
- **Client Component Boundaries (`'use client'`)**:
  - `src/components/AppProviders.tsx`: Encapsulates `ThemeContext`, TanStack `QueryProvider`, and `AuthProvider` so interactive state never leaks into the root server layout.
  - `src/app/(dashboard)/layout.tsx`: Protected route group shell that verifies session hydration via `useAuth()`, redirects unauthenticated visitors to `/login`, polls unread notification counts via TanStack Query, and renders the responsive `SidebarNav`.
  - Feature pages (`/dashboard`, `/projects`, `/tasks`, `/workflows`, `/webhooks`, `/notifications`, `/analytics`, `/audit`, `/platform`) and public auth pages (`/login`, `/register`) consume real Express API endpoints via `apiClient` and TanStack Query hooks.

---

## 3. Authentication, API Integration & Security Boundaries

### 3.1 `src/lib/apiClient.ts`

- Targets `NEXT_PUBLIC_API_URL` (defaulting to `http://localhost:4000/api/v1`).
- Sends `credentials: 'include'` on every request so HTTP-only `ws_refresh_token` cookies are transmitted securely to `/api/v1/auth/refresh` and `/api/v1/auth/logout`.
- Stores the short-lived JWT access token **in memory only** (`ApiClient.accessToken`) — never in `localStorage` or `sessionStorage`, mitigating XSS token exfiltration.
- **Single-flight 401 refresh**: On HTTP `401`, coalesces concurrent refresh calls through a single `refreshInFlight` promise to `POST /auth/refresh`, attaches the rotated access token, and retries the original request once. Auth routes (`/auth/login`, `/auth/register`, `/auth/refresh`, `/auth/logout`) bypass refresh recursion.
- **Correlation & Structured Errors**: Captures `X-Request-Id` from response headers and parses backend `ApiErrorPayload` into typed `ApiError` instances, exposing `isConcurrencyConflict(err)` for `409 OPTIMISTIC_CONCURRENCY_CONFLICT`.

### 3.2 `src/lib/authContext.tsx`

- Hydrates session state on mount via `POST /auth/refresh` followed by `GET /organizations`.
- Tracks `user`, `organizations`, `activeOrganization`, and `activeRole` (`OWNER | PROJECT_MANAGER | TEAM_MEMBER | AUDITOR`) plus `user.isPlatformAdmin`.
- Exposes `login`, `register`, `logout`, `switchOrganization` (`POST /organizations/switch` + TanStack Query cache invalidation), and `refreshSession`.

### 3.3 Server-Side Authorization Guarantee (Zero Client-Only Bypasses)

- `src/lib/rbac.ts` mirrors the backend RBAC matrix (`apps/api/src/lib/rbac.ts`) strictly for UX visibility (hiding unauthorized navigation links and write buttons).
- Every mutation and query calls the real Express API, where `authenticate`, `requireTenantContext`, `requirePlatformAdmin`, and PostgreSQL `FORCE ROW LEVEL SECURITY` enforce authoritative tenant and role isolation.

---

## 4. Role-Specific Protected Layouts & Key Workflows

| Route                 | Allowed Roles (UI + Server)                                        | Key Capabilities                                                                                                                                                                   |
| :-------------------- | :----------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/login`, `/register` | Public                                                             | Zod-validated forms, inline field errors, server `ApiError` + `X-Request-Id` alerts                                                                                                |
| `/dashboard`          | All org members                                                    | Workspace KPIs, active org switcher, role badge, role-filtered quick links                                                                                                         |
| `/projects`           | Read: All / Write: `OWNER`, `PROJECT_MANAGER`                      | Project list, milestone sidebar, create project modal                                                                                                                              |
| `/tasks`              | Read: All / Write: `OWNER`, `PROJECT_MANAGER`, `TEAM_MEMBER`       | Project & status filters, create task form, inline status updates sending `version` with explicit `409 OPTIMISTIC_CONCURRENCY_CONFLICT` banner (`ConflictBanner`) prompting reload |
| `/workflows`          | Read: `OWNER`, `PM`, `AUDITOR` / Write: `OWNER`, `PM`              | Rule creation, active toggle, execution history inspector                                                                                                                          |
| `/webhooks`           | Read: `OWNER`, `PM`, `AUDITOR` (`RO` badge) / Write: `OWNER`, `PM` | Endpoint CRUD, one-time signing secret banner on create/rotate, delivery history + manual replay                                                                                   |
| `/notifications`      | All org members                                                    | Unread badge count in sidebar, per-item mark-read, mark-all-read                                                                                                                   |
| `/analytics`          | All org members                                                    | Completion rate, active/at-risk portfolio breakdown                                                                                                                                |
| `/audit`              | `OWNER`, `AUDITOR`                                                 | Immutable tenant-scoped audit log table with correlation IDs                                                                                                                       |
| `/platform`           | `user.isPlatformAdmin === true`                                    | Guarded Platform Administrator console reading `/platform/audit-logs`                                                                                                              |

---

## 5. Accessibility & UX Standards

- **Keyboard & Landmarks**: Skip-to-main-content link (`#main-content`), semantic `<aside>`, `<nav>`, `<main>`, `<header>`, `<section>`, and `<table>` elements with `scope="col"`.
- **ARIA & Screen Readers**: `aria-current="page"` on active navigation links, `role="alert"` on error and concurrency conflict banners, `role="status"` + `aria-live="polite"` on loading spinners, `aria-invalid` / `aria-describedby` on validated form inputs, and `role="dialog"` + `aria-modal="true"` on modals.
- **State Completeness**: Dedicated `LoadingState`, `EmptyState`, `ErrorState` (with retry), and `StatusBadge` components across all data views.
- **Responsive Design**: Collapsible mobile navigation drawer (`lg:hidden`) paired with a persistent desktop sidebar (`hidden lg:block`).

---

## 6. Verification & Automated Test Results

### 6.1 TypeScript & ESLint

- `npm run typecheck -w @worksphere/web` (`tsc --noEmit`): **Passed (0 errors)**
- `npm run lint -w @worksphere/web` (`eslint src tests e2e`): **Passed (0 errors, 0 warnings)**

### 6.2 Unit & Component Tests (`npm run test -w @worksphere/web`)

Executed with Vitest v3.2.7 + React Testing Library + `jsdom`:

- `tests/apiClient.test.ts` (3 tests): Bearer token & `X-Request-Id` capture, automatic 401 refresh-token retry, structured `409 OPTIMISTIC_CONCURRENCY_CONFLICT` error parsing — **Passed**
- `tests/sidebarNav.test.tsx` (3 tests): `TEAM_MEMBER` hidden controls, `AUDITOR` Audit + Read-Only Webhooks, `isPlatformAdmin` Platform Console visibility — **Passed**
- `tests/conflictBanner.test.tsx` (2 tests): 409 stale-edit banner rendering, reload/dismiss handlers, `isConcurrencyConflict` guard — **Passed**
- `tests/loginForm.test.tsx` (2 tests): Zod client validation & structured server `ApiError` display with Request ID — **Passed**
- **Total**: **4 test files passed, 10/10 tests passed**.

### 6.3 Production Standalone Build (`npm run build -w @worksphere/web`)

- `next build` (`Next.js 15.5.29`, `output: 'standalone'`): **Compiled successfully in 19.0s**, generated all 15 static pages (`/`, `/_not-found`, `/login`, `/register`, `/dashboard`, `/projects`, `/tasks`, `/workflows`, `/webhooks`, `/notifications`, `/analytics`, `/audit`, `/platform`).

### 6.4 Playwright E2E Specification

- Configured in `apps/web/playwright.config.ts` and `apps/web/e2e/worksphere.spec.ts` covering login validation & auth, dashboard navigation, project/task creation, 409 optimistic concurrency conflict banner rendering, and cross-role access verification.
