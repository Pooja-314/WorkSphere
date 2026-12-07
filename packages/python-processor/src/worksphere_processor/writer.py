"""Streaming CSV and JSON report writers for WorkSphere processing reports."""

from __future__ import annotations

import csv
import json
from collections.abc import Iterator
from pathlib import Path
from typing import TextIO

from worksphere_processor.models import ProcessingReport


def write_report_json(
    report: ProcessingReport,
    destination: str | Path | TextIO,
    *,
    indent: int = 2,
) -> None:
    """Stream a ProcessingReport as structured JSON to a file path or text handle."""
    payload = report.model_dump(mode="json")

    def _write(handle: TextIO) -> None:
        # Use JSONEncoder.iterencode to avoid materializing one giant string in memory
        encoder = json.JSONEncoder(indent=indent, sort_keys=False)
        for chunk in encoder.iterencode(payload):
            handle.write(chunk)
        handle.write("\n")

    if isinstance(destination, (str, Path)):
        path = Path(destination)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("w", encoding="utf-8", newline="") as handle:
            _write(handle)
    else:
        _write(destination)


CSV_REPORT_COLUMNS: tuple[str, ...] = (
    "record_type",
    "organization_id",
    "assignee_id",
    "project_id",
    "task_id",
    "tasks_created",
    "tasks_completed",
    "completion_rate",
    "avg_cycle_time_hours",
    "total_events",
    "status_transition_counts",
    "current_status",
    "priority",
    "due_at",
    "overdue_hours",
)


def _iter_csv_report_rows(report: ProcessingReport) -> Iterator[dict[str, object]]:
    for org in report.organization_metrics:
        yield {
            "record_type": "organization_metric",
            "organization_id": org.organization_id,
            "assignee_id": "",
            "project_id": "",
            "task_id": "",
            "tasks_created": org.tasks_created,
            "tasks_completed": org.tasks_completed,
            "completion_rate": org.completion_rate,
            "avg_cycle_time_hours": (
                "" if org.avg_cycle_time_hours is None else org.avg_cycle_time_hours
            ),
            "total_events": org.total_events,
            "status_transition_counts": json.dumps(org.status_transition_counts, sort_keys=True),
            "current_status": "",
            "priority": "",
            "due_at": "",
            "overdue_hours": "",
        }

    for assignee in report.assignee_metrics:
        yield {
            "record_type": "assignee_metric",
            "organization_id": assignee.organization_id,
            "assignee_id": assignee.assignee_id or "",
            "project_id": "",
            "task_id": "",
            "tasks_created": assignee.tasks_created,
            "tasks_completed": assignee.tasks_completed,
            "completion_rate": assignee.completion_rate,
            "avg_cycle_time_hours": (
                "" if assignee.avg_cycle_time_hours is None else assignee.avg_cycle_time_hours
            ),
            "total_events": assignee.total_events,
            "status_transition_counts": json.dumps(
                assignee.status_transition_counts, sort_keys=True
            ),
            "current_status": "",
            "priority": "",
            "due_at": "",
            "overdue_hours": "",
        }

    for overdue in report.overdue_items:
        yield {
            "record_type": "overdue_item",
            "organization_id": overdue.organization_id,
            "assignee_id": overdue.assignee_id or "",
            "project_id": overdue.project_id,
            "task_id": overdue.task_id,
            "tasks_created": "",
            "tasks_completed": "",
            "completion_rate": "",
            "avg_cycle_time_hours": "",
            "total_events": "",
            "status_transition_counts": "",
            "current_status": overdue.current_status.value,
            "priority": overdue.priority,
            "due_at": overdue.due_at.isoformat(),
            "overdue_hours": overdue.overdue_hours,
        }


def write_report_csv(
    report: ProcessingReport,
    destination: str | Path | TextIO,
) -> None:
    """Stream a ProcessingReport row-by-row to CSV."""

    def _write(handle: TextIO) -> None:
        writer = csv.DictWriter(handle, fieldnames=CSV_REPORT_COLUMNS)
        writer.writeheader()
        for row in _iter_csv_report_rows(report):
            writer.writerow(row)

    if isinstance(destination, (str, Path)):
        path = Path(destination)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("w", encoding="utf-8", newline="") as handle:
            _write(handle)
    else:
        _write(destination)
