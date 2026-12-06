"""FastAPI application entrypoint for WorkSphere Analytics Service (A06)."""

from __future__ import annotations

import json
import logging
import time
import uuid
from typing import Annotated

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

    @app.middleware("http")
    async def request_id_and_logging_middleware(request: Request, call_next):
        request_id = request.headers.get("X-Request-ID") or str(uuid.uuid4())
        request.state.request_id = request_id
        start = time.perf_counter()

        try:
            response = await call_next(request)
        except Exception:
            elapsed_ms = round((time.perf_counter() - start) * 1000.0, 2)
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
