"""Reproducible streaming benchmark measuring peak memory (tracemalloc) and throughput."""

from __future__ import annotations

import argparse
import csv
import gc
import json
import tempfile
import time
import tracemalloc
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

from worksphere_processor.metrics import process_stream_to_report


@dataclass(slots=True)
class BenchmarkResult:
    rows_generated: int
    file_size_bytes: int
    valid_rows: int
    malformed_rows: int
    organizations: int
    assignees: int
    overdue_items: int
    elapsed_seconds: float
    rows_per_second: float
    peak_memory_bytes: int
    peak_memory_mib: float
    current_memory_bytes: int


def generate_synthetic_csv(destination: Path, num_rows: int = 50_000) -> int:
    """Stream-generate a synthetic CSV export of task-activity events."""
    base_time = datetime(2026, 1, 1, 8, 0, 0, tzinfo=timezone.utc)
    orgs = [f"org-{i:02d}" for i in range(1, 6)]
    projects = [f"proj-{i:02d}" for i in range(1, 11)]
    assignees = [f"user-{i:03d}" for i in range(1, 51)]
    priorities = ("LOW", "MEDIUM", "HIGH", "URGENT")

    fieldnames = [
        "organization_id",
        "project_id",
        "task_id",
        "assignee_id",
        "event_type",
        "from_status",
        "to_status",
        "status",
        "priority",
        "occurred_at",
        "created_at",
        "completed_at",
        "due_at",
        "cycle_time_hours",
    ]

    with destination.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()

        # Emit pairs of created -> completed for most tasks so open-task caches stay small,
        # plus a bounded set of overdue open tasks.
        task_counter = 0
        rows_written = 0
        while rows_written < num_rows:
            task_counter += 1
            org_id = orgs[task_counter % len(orgs)]
            project_id = projects[task_counter % len(projects)]
            assignee_id = assignees[task_counter % len(assignees)]
            priority = priorities[task_counter % len(priorities)]
            task_id = f"task-{task_counter:06d}"

            created_dt = base_time + timedelta(minutes=task_counter % 20_000)
            due_dt = created_dt + timedelta(hours=48)

            # Row 1: created
            writer.writerow(
                {
                    "organization_id": org_id,
                    "project_id": project_id,
                    "task_id": task_id,
                    "assignee_id": assignee_id,
                    "event_type": "created",
                    "from_status": "",
                    "to_status": "TODO",
                    "status": "TODO",
                    "priority": priority,
                    "occurred_at": created_dt.isoformat(),
                    "created_at": created_dt.isoformat(),
                    "completed_at": "",
                    "due_at": due_dt.isoformat(),
                    "cycle_time_hours": "",
                }
            )
            rows_written += 1
            if rows_written >= num_rows:
                break

            # Leave ~1% of tasks open/overdue; complete the rest immediately in stream
            if task_counter % 100 != 0:
                cycle_hours = 2.0 + (task_counter % 36)
                completed_dt = created_dt + timedelta(hours=cycle_hours)
                writer.writerow(
                    {
                        "organization_id": org_id,
                        "project_id": project_id,
                        "task_id": task_id,
                        "assignee_id": assignee_id,
                        "event_type": "completed",
                        "from_status": "IN_PROGRESS",
                        "to_status": "DONE",
                        "status": "DONE",
                        "priority": priority,
                        "occurred_at": completed_dt.isoformat(),
                        "created_at": created_dt.isoformat(),
                        "completed_at": completed_dt.isoformat(),
                        "due_at": due_dt.isoformat(),
                        "cycle_time_hours": f"{cycle_hours:.2f}",
                    }
                )
                rows_written += 1

    return destination.stat().st_size


def run_benchmark(num_rows: int = 50_000) -> BenchmarkResult:
    """Generate ``num_rows`` synthetic events to a temp file and stream-process with tracemalloc."""
    reference_time = datetime(2026, 6, 1, 0, 0, 0, tzinfo=timezone.utc)

    with tempfile.TemporaryDirectory(prefix="worksphere_bench_") as tmp_dir:
        csv_path = Path(tmp_dir) / f"synthetic_{num_rows}.csv"
        file_size_bytes = generate_synthetic_csv(csv_path, num_rows=num_rows)

        gc.collect()
        tracemalloc.start()
        start_time = time.perf_counter()

        report = process_stream_to_report(
            csv_path,
            file_format="csv",
            reference_time=reference_time,
        )

        elapsed = max(time.perf_counter() - start_time, 1e-9)
        current_bytes, peak_bytes = tracemalloc.get_traced_memory()
        tracemalloc.stop()

    return BenchmarkResult(
        rows_generated=num_rows,
        file_size_bytes=file_size_bytes,
        valid_rows=report.stats.valid_rows,
        malformed_rows=report.stats.malformed_rows,
        organizations=len(report.organization_metrics),
        assignees=len(report.assignee_metrics),
        overdue_items=len(report.overdue_items),
        elapsed_seconds=round(elapsed, 4),
        rows_per_second=round(report.stats.valid_rows / elapsed, 2),
        peak_memory_bytes=peak_bytes,
        peak_memory_mib=round(peak_bytes / (1024 * 1024), 3),
        current_memory_bytes=current_bytes,
    )


def main() -> int:
    parser = argparse.ArgumentParser(
        prog="python -m worksphere_processor.benchmark",
        description="Run reproducible streaming memory & throughput benchmark.",
    )
    parser.add_argument(
        "--rows",
        type=int,
        default=50_000,
        help="Number of synthetic CSV rows to generate and stream-process (default: 50000).",
    )
    args = parser.parse_args()

    result = run_benchmark(num_rows=args.rows)
    print(json.dumps(asdict(result), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
