"""FastAPI application entrypoint for WorkSphere Analytics Service (A06)."""

from __future__ import annotations

import json
import logging
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Annotated, Any

from fastapi import Depends, FastAPI, Request, status
from fastapi.responses import JSONResponse

from app.analytics_engine import (
    compute_cycle_time,
    compute_delivery_summary,
    compute_project_health,
    compute_workload,
)
from app.auth import verify_service_token
from app.config import AnalyticsSettings, load_settings
from app.schemas import (
    CycleTimeRequest,
    CycleTimeResponse,
    DeliverySummaryRequest,
    DeliverySummaryResponse,
    ProjectHealthRequest,
    ProjectHealthResponse,
    WorkloadRequest,
    WorkloadResponse,
)

logger = logging.getLogger("worksphere.analytics")


class _MetricsCollector:
    """Bounded-cardinality operational HTTP metrics collector.

    Intentionally excludes raw URL paths, tenant IDs, PII, request bodies, and headers.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._started_at = datetime.now(timezone.utc).isoformat()
        self._started_monotonic = time.monotonic()
        self._requests_total = 0
        self._status_classes: dict[str, int] = {
            "2xx": 0,
            "3xx": 0,
            "4xx": 0,
            "5xx": 0,
        }
        self._latency_count = 0
        self._latency_sum_ms = 0.0
        self._latency_min_ms: float | None = None
        self._latency_max_ms = 0.0

    def record(self, status_code: int, duration_ms: float) -> None:
        with self._lock:
            self._requests_total += 1
            if 200 <= status_code < 300:
                self._status_classes["2xx"] += 1
            elif 300 <= status_code < 400:
                self._status_classes["3xx"] += 1
            elif 400 <= status_code < 500:
                self._status_classes["4xx"] += 1
            elif 500 <= status_code < 600:
                self._status_classes["5xx"] += 1

            self._latency_count += 1
            self._latency_sum_ms += duration_ms
            self._latency_min_ms = (
                duration_ms
                if self._latency_min_ms is None
                else min(self._latency_min_ms, duration_ms)
            )
            self._latency_max_ms = max(self._latency_max_ms, duration_ms)

    def snapshot(self, service_name: str, service_version: str) -> dict[str, Any]:
        with self._lock:
            count = self._latency_count
            avg_ms = round(self._latency_sum_ms / count, 2) if count > 0 else 0.0
            min_ms = round(self._latency_min_ms, 2) if self._latency_min_ms is not None else 0.0
            return {
                "service": service_name,
                "version": service_version,
                "started_at": self._started_at,
                "uptime_seconds": round(max(0.0, time.monotonic() - self._started_monotonic), 2),
                "http": {
                    "requests_total": self._requests_total,
                    "status_classes": dict(self._status_classes),
                    "latency_ms": {
                        "count": count,
                        "sum": round(self._latency_sum_ms, 2),
                        "min": min_ms,
                        "max": round(self._latency_max_ms, 2),
                        "avg": avg_ms,
                    },
                },
            }


def _configure_logging(log_level: str) -> None:
    logging.basicConfig(
        level=getattr(logging, log_level, logging.INFO),
        format="%(message)s",
    )


def create_app(settings: AnalyticsSettings | None = None) -> FastAPI:
    """Create and configure the WorkSphere FastAPI analytics service."""
    runtime_settings = settings if settings is not None else load_settings()
    _configure_logging(runtime_settings.log_level)

    app = FastAPI(
        title="WorkSphere Analytics Service",
        version=runtime_settings.service_version,
        description=(
            "Independently deployable Python 3 / FastAPI microservice providing "
            "tenant-scoped project health, team workload, cycle-time, and delivery analytics."
        ),
        docs_url="/docs",
        redoc_url="/redoc",
        openapi_url="/openapi.json",
    )
    app.state.settings = runtime_settings
    metrics = _MetricsCollector()
    app.state.metrics = metrics

    @app.middleware("http")
    async def request_id_and_logging_middleware(request: Request, call_next):
        request_id = request.headers.get("X-Request-ID") or str(uuid.uuid4())
        request.state.request_id = request_id
        start = time.perf_counter()

        try:
            response = await call_next(request)
        except Exception:
            elapsed_ms = round((time.perf_counter() - start) * 1000.0, 2)
            metrics.record(status.HTTP_500_INTERNAL_SERVER_ERROR, elapsed_ms)
            logger.exception(
                json.dumps(
                    {
                        "event": "http_request_error",
                        "service": runtime_settings.service_name,
                        "request_id": request_id,
                        "method": request.method,
                        "path": request.url.path,
                        "duration_ms": elapsed_ms,
                    }
                )
            )
            return JSONResponse(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                content={
                    "detail": "Internal analytics service error.",
                    "request_id": request_id,
                },
                headers={"X-Request-ID": request_id},
            )

        elapsed_ms = round((time.perf_counter() - start) * 1000.0, 2)
        metrics.record(response.status_code, elapsed_ms)
        response.headers["X-Request-ID"] = request_id
        logger.info(
            json.dumps(
                {
                    "event": "http_request",
                    "service": runtime_settings.service_name,
                    "request_id": request_id,
                    "method": request.method,
                    "path": request.url.path,
                    "status_code": response.status_code,
                    "duration_ms": elapsed_ms,
                }
            )
        )
        return response

    @app.exception_handler(Exception)
    async def safe_unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
        request_id = getattr(request.state, "request_id", str(uuid.uuid4()))
        logger.exception(
            json.dumps(
                {
                    "event": "unhandled_exception",
                    "service": runtime_settings.service_name,
                    "request_id": request_id,
                    "error_type": type(exc).__name__,
                }
            )
        )
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content={
                "detail": "Internal analytics service error.",
                "request_id": request_id,
            },
            headers={"X-Request-ID": request_id},
        )

    @app.get("/health", tags=["Health"])
    def health() -> dict[str, str]:
        return {
            "status": "ok",
            "service": runtime_settings.service_name,
            "version": runtime_settings.service_version,
        }

    @app.get("/ready", tags=["Health"])
    def ready() -> dict[str, str]:
        # Verify critical runtime configuration is initialized
        if not runtime_settings.service_token:
            return JSONResponse(  # type: ignore[return-value]
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                content={"status": "not_ready", "reason": "service_token_unconfigured"},
            )
        return {
            "status": "ready",
            "service": runtime_settings.service_name,
            "environment": runtime_settings.node_env,
        }

    @app.get("/metrics", tags=["Health"])
    def get_metrics(
        _auth: Annotated[str, Depends(verify_service_token)],
    ) -> dict[str, Any]:
        return metrics.snapshot(
            service_name=runtime_settings.service_name,
            service_version=runtime_settings.service_version,
        )

    @app.post(
        "/api/v1/analytics/project-health",
        response_model=ProjectHealthResponse,
        tags=["Analytics"],
    )
    def project_health_endpoint(
        payload: ProjectHealthRequest,
        _auth: Annotated[str, Depends(verify_service_token)],
    ) -> ProjectHealthResponse:
        return compute_project_health(payload)

    @app.post(
        "/api/v1/analytics/workload",
        response_model=WorkloadResponse,
        tags=["Analytics"],
    )
    def workload_endpoint(
        payload: WorkloadRequest,
        _auth: Annotated[str, Depends(verify_service_token)],
    ) -> WorkloadResponse:
        return compute_workload(payload)

    @app.post(
        "/api/v1/analytics/cycle-time",
        response_model=CycleTimeResponse,
        tags=["Analytics"],
    )
    def cycle_time_endpoint(
        payload: CycleTimeRequest,
        _auth: Annotated[str, Depends(verify_service_token)],
    ) -> CycleTimeResponse:
        return compute_cycle_time(payload)

    @app.post(
        "/api/v1/analytics/delivery-summary",
        response_model=DeliverySummaryResponse,
        tags=["Analytics"],
    )
    def delivery_summary_endpoint(
        payload: DeliverySummaryRequest,
        _auth: Annotated[str, Depends(verify_service_token)],
    ) -> DeliverySummaryResponse:
        return compute_delivery_summary(payload)

    return app


app = create_app()
