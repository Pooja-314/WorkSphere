# WorkSphere Analytics Service (`apps/analytics`)

Independently deployable Python 3.11+ / FastAPI analytics microservice (**Assessment 06**).

## Features

- **Health & readiness probes:** `GET /health` and `GET /ready`
- **Tenant-scoped analytics endpoints** (all validated with strict Pydantic v2 UUID schemas and `extra="forbid"`):
  - `POST /api/v1/analytics/project-health` — 0–100 project health score, risk level (`HEALTHY`, `AT_RISK`, `CRITICAL`), and risk factors.
  - `POST /api/v1/analytics/workload` — per-assignee open workload, capacity utilization, overload detection, and imbalance ratio.
  - `POST /api/v1/analytics/cycle-time` — overall and per-priority cycle-time percentiles (`p50`, `p90`, `mean`, `min`, `max`).
  - `POST /api/v1/analytics/delivery-summary` — velocity, completion rate, overdue rate, on-time delivery rate, and status breakdown (reusing `worksphere_processor`).
- **Service-to-service authentication:** Constant-time (`hmac.compare_digest`) `Authorization: Bearer <token>` or `X-Service-Token` validation; fail-closed in `NODE_ENV=production`.
- **Observability & safety:** `X-Request-ID` middleware, structured JSON access logs, safe unhandled exception handler (no stack traces to clients), and auto-generated OpenAPI (`/docs`, `/openapi.json`).

## Quick Start

```bash
cd apps/analytics
python -m pip install -r requirements.txt
uvicorn app.main:app --host 0.0.0.0 --port 8000
pytest -v
```
