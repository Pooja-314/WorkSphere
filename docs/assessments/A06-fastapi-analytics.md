# Assessment 06 — FastAPI Analytics Service (`apps/analytics`)

## 1. Overview

`apps/analytics` (`worksphere-analytics`) is an independently deployable Python 3.11+ / FastAPI microservice that delivers tenant-scoped analytics for WorkSphere:

- **Project health scoring & risk classification**
- **Team workload distribution & overload detection**
- **Cycle-time percentile analytics (p50, p90, mean, min, max, by priority)**
- **Delivery summary (velocity, completion rate, overdue rate, on-time delivery rate, status breakdown)**

Where helpful, the delivery summary engine reuses `worksphere_processor.StreamingMetricsAggregator` from Assessment 05 so task-activity metric definitions remain consistent across batch/streaming exports and live API analytics.

---

## 2. Architecture & Module Layout

| Module           | Path                                                               | Responsibility                                                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Packaging & deps | `apps/analytics/pyproject.toml`, `apps/analytics/requirements.txt` | Service dependencies (`fastapi`, `uvicorn[standard]`, `pydantic>=2.6`, `httpx`, `pytest`).                                                                                            |
| Configuration    | `apps/analytics/app/config.py`                                     | Reads `ANALYTICS_SERVICE_TOKEN`, `LOG_LEVEL`, `PORT` (default `8000`), and `NODE_ENV`. Fails closed (`RuntimeError`) if token is missing or default in `NODE_ENV=production`.         |
| Service Auth     | `apps/analytics/app/auth.py`                                       | FastAPI dependency `verify_service_token` validating `Authorization: Bearer <token>` or `X-Service-Token` using constant-time `hmac.compare_digest`.                                  |
| Schemas          | `apps/analytics/app/schemas.py`                                    | Strict Pydantic v2 request/response models (`extra="forbid"`, UUID `organization_id` tenant scoping, UTC datetime normalization, bounded task array size `max_length=10_000`).        |
| Analytics Engine | `apps/analytics/app/analytics_engine.py`                           | Pure, deterministic analytics computations (`compute_project_health`, `compute_workload`, `compute_cycle_time`, `compute_delivery_summary`).                                          |
| FastAPI App      | `apps/analytics/app/main.py`                                       | Routes, `X-Request-ID` middleware with structured JSON access logging, safe 500 exception handler, and OpenAPI (`/docs`, `/openapi.json`).                                            |
| API Test Suite   | `apps/analytics/tests/test_analytics_api.py`                       | 13 FastAPI `TestClient` tests covering health/readiness, auth, fail-closed config, all 4 analytics endpoints, empty/boundary inputs, 422 validation, and OpenAPI schema verification. |

---

## 3. API Endpoints

| Method | Path                                 | Auth          | Description                                                                                                                                                       |
| ------ | ------------------------------------ | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/health`                            | Public        | Liveness probe returning service name, version, and `"status": "ok"`.                                                                                             |
| `GET`  | `/ready`                             | Public        | Readiness probe verifying runtime configuration is initialized (`200 ready` or `503 not_ready`).                                                                  |
| `POST` | `/api/v1/analytics/project-health`   | Service Token | Computes 0–100 health score, `HEALTHY`/`AT_RISK`/`CRITICAL` risk level, rates, and human-readable risk factors.                                                   |
| `POST` | `/api/v1/analytics/workload`         | Service Token | Computes per-assignee open tasks, high-priority count, blocked count, estimated hours, utilization ratio, overload flags, unassigned count, and imbalance ratio.  |
| `POST` | `/api/v1/analytics/cycle-time`       | Service Token | Computes `mean_hours`, `p50_hours`, `p90_hours`, `min_hours`, `max_hours` across completed tasks and grouped by priority.                                         |
| `POST` | `/api/v1/analytics/delivery-summary` | Service Token | Computes delivery velocity (`completed_in_window / window_days`), completion rate, overdue rate, on-time delivery rate, average cycle time, and status breakdown. |
| `GET`  | `/openapi.json` & `/docs`            | Public        | Auto-generated OpenAPI 3 specification and Swagger UI.                                                                                                            |

---

## 4. Security & Reliability Controls

- **Fail-closed production secrets:** `load_settings()` raises `RuntimeError` at startup if `NODE_ENV=production` and `ANALYTICS_SERVICE_TOKEN` is unset, blank, or equal to the local development default.
- **Constant-time credential check:** `verify_service_token` uses `hmac.compare_digest` on UTF-8 byte encodings to prevent timing side-channel attacks, returns HTTP `401` with `WWW-Authenticate: Bearer`, and never echoes or logs secret tokens.
- **Strict input validation & tenant scoping:** Every analytics endpoint requires a valid UUID `organization_id` and enforces `ConfigDict(extra="forbid")` so unknown fields or invalid enums fail fast with HTTP `422`.
- **Safe error handling & traceability:** Every HTTP request receives or propagates an `X-Request-ID` response header and emits structured JSON logs. Unhandled exceptions return a generic HTTP `500` JSON body containing only `detail` and `request_id` — never stack traces or internal state.

---

## 5. Setup & Running Locally

```bash
cd apps/analytics
python -m pip install -r requirements.txt

# Start the service (development default token used when NODE_ENV != production)
uvicorn app.main:app --host 0.0.0.0 --port 8000
```

---

## 6. Verification Evidence

Executed via `pytest -v tests` in `apps/analytics`:

- **Result:** `13 passed in 1.38s` (Python 3.13.1, pytest 9.2.0, FastAPI 0.165.2)
- **Passing tests:**
  1. `test_health_and_ready_endpoints`
  2. `test_production_config_fails_closed_without_token`
  3. `test_auth_rejection_on_missing_or_invalid_token[/api/v1/analytics/project-health]`
  4. `test_auth_rejection_on_missing_or_invalid_token[/api/v1/analytics/workload]`
  5. `test_auth_rejection_on_missing_or_invalid_token[/api/v1/analytics/cycle-time]`
  6. `test_auth_rejection_on_missing_or_invalid_token[/api/v1/analytics/delivery-summary]`
  7. `test_project_health_success_and_risk_classification`
  8. `test_workload_distribution_and_overload_detection`
  9. `test_cycle_time_percentiles_and_priority_breakdown`
  10. `test_delivery_summary_velocity_and_overdue_rate`
  11. `test_empty_boundary_payloads`
  12. `test_invalid_payload_validation_returns_422`
  13. `test_openapi_schema_verification`

---

## 7. Sample Payloads & Performance Benchmark

### Sample Request & Response Payloads

Schema-exact synthetic request and response JSON pairs for all four analytics endpoints are checked into `apps/analytics/samples/`:

| Endpoint                                  | Request Sample                                         | Response Sample                                         |
| ----------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------- |
| `POST /api/v1/analytics/project-health`   | `apps/analytics/samples/project_health_request.json`   | `apps/analytics/samples/project_health_response.json`   |
| `POST /api/v1/analytics/workload`         | `apps/analytics/samples/workload_request.json`         | `apps/analytics/samples/workload_response.json`         |
| `POST /api/v1/analytics/cycle-time`       | `apps/analytics/samples/cycle_time_request.json`       | `apps/analytics/samples/cycle_time_response.json`       |
| `POST /api/v1/analytics/delivery-summary` | `apps/analytics/samples/delivery_summary_request.json` | `apps/analytics/samples/delivery_summary_response.json` |

### Performance Benchmark (`apps/analytics/benchmark.py`)

`apps/analytics/benchmark.py` generates **1,000 synthetic `TaskSnapshot` records** per request and measures `mean`, `p50`, `p95`, `min`, `max` latency (ms) and throughput (`req/s`) across all four endpoints (`--mode testclient` via FastAPI `TestClient` by default, or `--mode direct` for in-process Pydantic JSON validation + analytics engine + JSON serialization in loopback-restricted sandboxes).

```bash
# Default FastAPI TestClient mode (no live server required)
python apps/analytics/benchmark.py

# Direct in-process mode (for loopback-restricted CI/sandbox environments)
python apps/analytics/benchmark.py --mode direct
```

Measured output (`1,000` tasks/request, `25` measured iterations, `3` warmup iterations, Python 3.13.1, `--mode direct`):

| Endpoint                             | Mean (ms) | p50 (ms) | p95 (ms) | Min (ms) | Max (ms) | Throughput (req/s) |
| ------------------------------------ | --------: | -------: | -------: | -------: | -------: | -----------------: |
| `/api/v1/analytics/project-health`   |     30.75 |    31.82 |    35.17 |    20.66 |    36.53 |              32.52 |
| `/api/v1/analytics/workload`         |     34.75 |    34.04 |    36.80 |     9.71 |    86.16 |              28.78 |
| `/api/v1/analytics/cycle-time`       |     32.08 |    33.08 |    37.79 |    23.99 |    39.67 |              31.17 |
| `/api/v1/analytics/delivery-summary` |    150.55 |   146.57 |   180.74 |   109.75 |   206.36 |               6.64 |

> Note: `/api/v1/analytics/delivery-summary` has higher per-request latency because it projects `TaskSnapshot` records into `worksphere_processor.TaskActivityRecord` events and runs `StreamingMetricsAggregator` for metric parity with Assessment 05.
