"""Reproducible performance benchmark for the WorkSphere FastAPI Analytics Service (A06).

Generates 1,000 synthetic TaskSnapshot records and measures p50, p95, mean latency (ms),
and throughput (req/s) across all four analytics endpoints via FastAPI TestClient
without requiring a live network server.
"""

from __future__ import annotations

import argparse
import json
import math
import statistics
import sys
import time
from collections.abc import Callable
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from uuid import UUID

# Ensure `app` package is importable when executed from the repository root
_SERVICE_ROOT = Path(__file__).resolve().parent
if str(_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(_SERVICE_ROOT))

from fastapi.testclient import TestClient  # noqa: E402
from pydantic import BaseModel  # noqa: E402

from app.analytics_engine import (  # noqa: E402
    compute_cycle_time,
    compute_delivery_summary,
    compute_project_health,
    compute_workload,
)
from app.config import AnalyticsSettings  # noqa: E402
from app.main import create_app  # noqa: E402
from app.schemas import (  # noqa: E402
    CycleTimeRequest,
    DeliverySummaryRequest,
    ProjectHealthRequest,
    TaskPriority,
    TaskStatus,
    WorkloadRequest,
)

BENCHMARK_TOKEN = "benchmark-local-service-token"  # noqa: S105
ORG_ID = UUID("11111111-1111-4111-8111-111111111111")
PROJECT_ID = UUID("22222222-2222-4222-8222-222222222222")
REFERENCE_TIME = datetime(2026, 3, 15, 12, 0, 0, tzinfo=UTC)


@dataclass(slots=True)
class EndpointBenchmarkResult:
    endpoint: str
    iterations: int
    task_count: int
    mean_ms: float
    p50_ms: float
    p95_ms: float
    min_ms: float
    max_ms: float
    throughput_req_per_sec: float


def _percentile(sorted_values: list[float], pct: float) -> float:
    """Compute linear-interpolated percentile on a non-empty sorted list."""
    if not sorted_values:
        return 0.0
    if len(sorted_values) == 1:
        return sorted_values[0]
    rank = (pct / 100.0) * (len(sorted_values) - 1)
    lower = math.floor(rank)
    upper = math.ceil(rank)
    if lower == upper:
        return sorted_values[lower]
    fraction = rank - lower
    return sorted_values[lower] + fraction * (sorted_values[upper] - sorted_values[lower])


def generate_synthetic_tasks(num_tasks: int = 1_000) -> list[dict[str, Any]]:
    """Deterministically generate ``num_tasks`` JSON-serializable TaskSnapshot dicts."""
    base_time = datetime(2026, 2, 1, 8, 0, 0, tzinfo=UTC)
    assignees = [f"33333333-3333-4333-8333-{i:012d}" for i in range(1, 21)]
    priorities = (
        TaskPriority.LOW.value,
        TaskPriority.MEDIUM.value,
        TaskPriority.HIGH.value,
        TaskPriority.URGENT.value,
    )
    open_statuses = (
        TaskStatus.TODO.value,
        TaskStatus.IN_PROGRESS.value,
        TaskStatus.IN_REVIEW.value,
        TaskStatus.BLOCKED.value,
    )

    tasks: list[dict[str, Any]] = []
    for idx in range(1, num_tasks + 1):
        created_at = base_time + timedelta(hours=(idx * 3) % (40 * 24))
        due_at = created_at + timedelta(hours=48 + (idx % 96))
        priority = priorities[idx % len(priorities)]
        assignee_id = None if idx % 17 == 0 else assignees[idx % len(assignees)]
        estimated_hours = float(2 + (idx % 15))

        # 60% DONE, 5% CANCELLED, 35% open (TODO / IN_PROGRESS / IN_REVIEW / BLOCKED)
        bucket = idx % 20
        if bucket < 12:
            status = TaskStatus.DONE.value
            cycle_hours = 4.0 + float((idx * 7) % 120)
            completed_at: str | None = (created_at + timedelta(hours=cycle_hours)).isoformat()
        elif bucket == 12:
            status = TaskStatus.CANCELLED.value
            completed_at = None
        else:
            status = open_statuses[idx % len(open_statuses)]
            completed_at = None

        tasks.append(
            {
                "task_id": f"44444444-4444-4444-8444-{idx:012d}",
                "project_id": str(PROJECT_ID),
                "assignee_id": assignee_id,
                "status": status,
                "priority": priority,
                "created_at": created_at.isoformat(),
                "completed_at": completed_at,
                "due_at": due_at.isoformat(),
                "estimated_hours": estimated_hours,
            }
        )

    return tasks


def _summarize_endpoint(
    endpoint: str,
    iterations: int,
    num_tasks: int,
    latencies_ms: list[float],
    total_elapsed_s: float,
) -> EndpointBenchmarkResult:
    sorted_latencies = sorted(latencies_ms)
    return EndpointBenchmarkResult(
        endpoint=endpoint,
        iterations=iterations,
        task_count=num_tasks,
        mean_ms=round(statistics.fmean(sorted_latencies), 2),
        p50_ms=round(_percentile(sorted_latencies, 50.0), 2),
        p95_ms=round(_percentile(sorted_latencies, 95.0), 2),
        min_ms=round(sorted_latencies[0], 2),
        max_ms=round(sorted_latencies[-1], 2),
        throughput_req_per_sec=round(iterations / max(total_elapsed_s, 1e-9), 2),
    )


def run_benchmark(
    num_tasks: int = 1_000,
    iterations: int = 25,
    warmup: int = 3,
    mode: str = "testclient",
) -> dict[str, Any]:
    """Benchmark all four FastAPI analytics endpoints."""
    settings = AnalyticsSettings(
        node_env="test",
        port=8000,
        log_level="WARNING",
        service_token=BENCHMARK_TOKEN,
    )
    tasks = generate_synthetic_tasks(num_tasks=num_tasks)

    endpoint_specs: list[
        tuple[str, dict[str, Any], type[BaseModel], Callable[[Any], BaseModel]]
    ] = [
        (
            "/api/v1/analytics/project-health",
            {
                "organization_id": str(ORG_ID),
                "project_id": str(PROJECT_ID),
                "reference_time": REFERENCE_TIME.isoformat(),
                "tasks": tasks,
            },
            ProjectHealthRequest,
            compute_project_health,
        ),
        (
            "/api/v1/analytics/workload",
            {
                "organization_id": str(ORG_ID),
                "overload_task_threshold": 15,
                "overload_hours_threshold": 120.0,
                "tasks": tasks,
            },
            WorkloadRequest,
            compute_workload,
        ),
        (
            "/api/v1/analytics/cycle-time",
            {
                "organization_id": str(ORG_ID),
                "project_id": str(PROJECT_ID),
                "tasks": tasks,
            },
            CycleTimeRequest,
            compute_cycle_time,
        ),
        (
            "/api/v1/analytics/delivery-summary",
            {
                "organization_id": str(ORG_ID),
                "window_days": 14,
                "reference_time": REFERENCE_TIME.isoformat(),
                "tasks": tasks,
            },
            DeliverySummaryRequest,
            compute_delivery_summary,
        ),
    ]

    results: list[EndpointBenchmarkResult] = []

    if mode == "testclient":
        app = create_app(settings=settings)
        headers = {"Authorization": f"Bearer {BENCHMARK_TOKEN}"}
        with TestClient(app) as client:
            for path, payload, _, _ in endpoint_specs:
                for _ in range(warmup):
                    warmup_resp = client.post(path, json=payload, headers=headers)
                    if warmup_resp.status_code != 200:
                        raise RuntimeError(
                            f"Warmup request failed for {path}: {warmup_resp.status_code}"
                        )

                latencies_ms: list[float] = []
                total_start = time.perf_counter()
                for _ in range(iterations):
                    start = time.perf_counter()
                    response = client.post(path, json=payload, headers=headers)
                    elapsed_ms = (time.perf_counter() - start) * 1000.0
                    if response.status_code != 200:
                        raise RuntimeError(
                            f"Benchmark request failed for {path}: {response.status_code}"
                        )
                    latencies_ms.append(elapsed_ms)
                total_elapsed_s = time.perf_counter() - total_start

                results.append(
                    _summarize_endpoint(path, iterations, num_tasks, latencies_ms, total_elapsed_s)
                )
    elif mode == "direct":
        for path, payload, req_cls, handler in endpoint_specs:
            raw_json = json.dumps(payload)
            for _ in range(warmup):
                parsed = req_cls.model_validate_json(raw_json)
                handler(parsed).model_dump_json()

            latencies_ms = []
            total_start = time.perf_counter()
            for _ in range(iterations):
                start = time.perf_counter()
                parsed = req_cls.model_validate_json(raw_json)
                _ = handler(parsed).model_dump_json()
                latencies_ms.append((time.perf_counter() - start) * 1000.0)
            total_elapsed_s = time.perf_counter() - total_start

            results.append(
                _summarize_endpoint(path, iterations, num_tasks, latencies_ms, total_elapsed_s)
            )
    else:
        raise ValueError(f"Unsupported benchmark mode: {mode!r}")

    return {
        "service": settings.service_name,
        "version": settings.service_version,
        "mode": mode,
        "task_count": num_tasks,
        "iterations_per_endpoint": iterations,
        "warmup_iterations": warmup,
        "endpoints": [asdict(r) for r in results],
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        prog="python apps/analytics/benchmark.py",
        description="Benchmark WorkSphere FastAPI analytics endpoints via TestClient.",
    )
    parser.add_argument(
        "--tasks",
        type=int,
        default=1_000,
        help="Number of synthetic TaskSnapshot records per request (default: 1000).",
    )
    parser.add_argument(
        "--iterations",
        type=int,
        default=25,
        help="Measured requests per endpoint (default: 25).",
    )
    parser.add_argument(
        "--warmup",
        type=int,
        default=3,
        help="Unmeasured warmup requests per endpoint (default: 3).",
    )
    parser.add_argument(
        "--mode",
        choices=("testclient", "direct"),
        default="testclient",
        help=(
            "Execution mode: 'testclient' (FastAPI TestClient, default) "
            "or 'direct' (in-process Pydantic+engine)."
        ),
    )
    args = parser.parse_args()

    summary = run_benchmark(
        num_tasks=args.tasks,
        iterations=args.iterations,
        warmup=args.warmup,
        mode=args.mode,
    )
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
