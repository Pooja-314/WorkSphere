"""Comprehensive tests for worksphere_processor (A05)."""

from __future__ import annotations

import csv
import io
import json
from datetime import datetime, timezone
from pathlib import Path

import pytest

from worksphere_processor.benchmark import run_benchmark
from worksphere_processor.cli import main as cli_main
from worksphere_processor.metrics import aggregate_records, process_stream_to_report
from worksphere_processor.reader import (
    StreamErrorCollector,
    iter_csv_records,
    iter_jsonl_records,
)
from worksphere_processor.writer import write_report_csv, write_report_json

SAMPLE_CSV = Path(__file__).resolve().parents[1] / "samples" / "sample_activities.csv"
REF_TIME = datetime(2026, 3, 5, 12, 0, 0, tzinfo=timezone.utc)


def test_csv_streaming_and_metrics_accuracy() -> None:
    report = process_stream_to_report(SAMPLE_CSV, file_format="csv", reference_time=REF_TIME)

    assert report.stats.total_rows == 8
    assert report.stats.valid_rows == 8
    assert report.stats.malformed_rows == 0

    orgs = {m.organization_id: m for m in report.organization_metrics}
    assert set(orgs.keys()) == {"org-alpha", "org-beta"}

    alpha = orgs["org-alpha"]
    assert alpha.tasks_created == 2
    assert alpha.tasks_completed == 1
    assert alpha.completion_rate == 0.5
    assert alpha.avg_cycle_time_hours == 8.0
    assert alpha.status_transition_counts == {
        "IN_PROGRESS->DONE": 1,
        "TODO->IN_PROGRESS": 2,
    }

    beta = orgs["org-beta"]
    assert beta.tasks_created == 2
    assert beta.tasks_completed == 1
    assert beta.completion_rate == 0.5
    assert beta.avg_cycle_time_hours == 4.0
    assert beta.status_transition_counts == {"TODO->DONE": 1}

    # Overdue items: task-002 in org-alpha (IN_PROGRESS) and task-002 in org-beta (TODO)
    overdue_keys = {(o.organization_id, o.task_id) for o in report.overdue_items}
    assert overdue_keys == {("org-alpha", "task-002"), ("org-beta", "task-002")}


def test_jsonl_streaming_with_malformed_rows(tmp_path: Path) -> None:
    jsonl_path = tmp_path / "activities.jsonl"
    lines = [
        json.dumps(
            {
                "organization_id": "org-1",
                "project_id": "proj-1",
                "task_id": "t-1",
                "assignee_id": "u-1",
                "event_type": "created",
                "status": "TODO",
                "occurred_at": "2026-03-01T10:00:00Z",
                "due_at": "2026-03-02T10:00:00Z",
            }
        ),
        "{not valid json",
        json.dumps(["a", "list", "not", "object"]),
        json.dumps(
            {
                "organization_id": "org-1",
                "project_id": "proj-1",
                "task_id": "t-1",
                "event_type": "invalid_event_type",
                "occurred_at": "2026-03-01T12:00:00Z",
            }
        ),
        json.dumps(
            {
                "organization_id": "org-1",
                "project_id": "proj-1",
                "task_id": "t-1",
                "assignee_id": "u-1",
                "event_type": "completed",
                "from_status": "TODO",
                "to_status": "DONE",
                "occurred_at": "2026-03-01T16:00:00Z",
            }
        ),
    ]
    jsonl_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    collector = StreamErrorCollector()
    records = list(iter_jsonl_records(jsonl_path, error_collector=collector))
    assert len(records) == 2
    assert collector.total_rows == 5
    assert collector.valid_rows == 2
    assert collector.malformed_rows == 3
    assert len(collector.sample_errors) == 3

    report = aggregate_records(records, reference_time=REF_TIME, error_collector=collector)
    assert len(report.organization_metrics) == 1
    org_metric = report.organization_metrics[0]
    assert org_metric.tasks_created == 1
    assert org_metric.tasks_completed == 1
    # Cycle time inferred from separate created and completed events (6 hours)
    assert org_metric.avg_cycle_time_hours == 6.0
    # Completed task must not be reported as overdue
    assert report.overdue_items == []


def test_csv_malformed_rows_do_not_crash_stream() -> None:
    raw_csv = "\n".join(
        [
            "organization_id,project_id,task_id,assignee_id,event_type,from_status,to_status,status,priority,occurred_at,created_at,completed_at,due_at,cycle_time_hours",
            "org-1,p-1,t-1,u-1,created,,TODO,TODO,HIGH,2026-03-01T08:00:00Z,2026-03-01T08:00:00Z,,2026-03-02T08:00:00Z,",
            "org-1,p-1,t-bad,u-1,created,,TODO,TODO,HIGH,not-a-timestamp,,,,",
            ",p-1,t-missing-org,u-1,created,,TODO,TODO,HIGH,2026-03-01T08:00:00Z,,,,",
            "org-1,p-1,t-extra,u-1,created,,TODO,TODO,HIGH,2026-03-01T08:00:00Z,,,,EXTRA_COL",
        ]
    )
    collector = StreamErrorCollector()
    records = list(iter_csv_records(io.StringIO(raw_csv), error_collector=collector))
    assert len(records) == 1
    assert collector.valid_rows == 1
    assert collector.malformed_rows == 3


def test_empty_csv_and_jsonl_inputs(tmp_path: Path) -> None:
    empty_csv = tmp_path / "empty.csv"
    empty_csv.write_text("", encoding="utf-8")
    csv_report = process_stream_to_report(empty_csv, file_format="csv", reference_time=REF_TIME)
    assert csv_report.stats.total_rows == 0
    assert csv_report.organization_metrics == []
    assert csv_report.assignee_metrics == []
    assert csv_report.overdue_items == []

    empty_jsonl = tmp_path / "empty.jsonl"
    empty_jsonl.write_text("\n\n", encoding="utf-8")
    jsonl_report = process_stream_to_report(
        empty_jsonl, file_format="jsonl", reference_time=REF_TIME
    )
    assert jsonl_report.stats.total_rows == 0
    assert jsonl_report.organization_metrics == []


def test_multi_tenant_isolation_same_task_id_across_orgs() -> None:
    """Tasks with identical task_id in different organizations must never collide."""
    raw_jsonl = "\n".join(
        [
            json.dumps(
                {
                    "organization_id": "tenant-a",
                    "project_id": "p1",
                    "task_id": "shared-task-id",
                    "assignee_id": "user-1",
                    "event_type": "created",
                    "status": "TODO",
                    "occurred_at": "2026-03-01T00:00:00Z",
                    "due_at": "2026-03-02T00:00:00Z",
                }
            ),
            json.dumps(
                {
                    "organization_id": "tenant-b",
                    "project_id": "p1",
                    "task_id": "shared-task-id",
                    "assignee_id": "user-1",
                    "event_type": "created",
                    "status": "TODO",
                    "occurred_at": "2026-03-01T00:00:00Z",
                    "due_at": "2026-03-02T00:00:00Z",
                }
            ),
            # Complete ONLY tenant-a's task; tenant-b's task must remain overdue!
            json.dumps(
                {
                    "organization_id": "tenant-a",
                    "project_id": "p1",
                    "task_id": "shared-task-id",
                    "assignee_id": "user-1",
                    "event_type": "completed",
                    "from_status": "TODO",
                    "to_status": "DONE",
                    "occurred_at": "2026-03-01T10:00:00Z",
                }
            ),
        ]
    )
    collector = StreamErrorCollector()
    report = aggregate_records(
        iter_jsonl_records(io.StringIO(raw_jsonl), error_collector=collector),
        reference_time=REF_TIME,
        error_collector=collector,
    )

    orgs = {m.organization_id: m for m in report.organization_metrics}
    assert orgs["tenant-a"].tasks_completed == 1
    assert orgs["tenant-b"].tasks_completed == 0
    assert len(report.overdue_items) == 1
    assert report.overdue_items[0].organization_id == "tenant-b"
    assert report.overdue_items[0].task_id == "shared-task-id"

    # Also verify explicit single-tenant filtering
    filtered = aggregate_records(
        iter_jsonl_records(io.StringIO(raw_jsonl)),
        reference_time=REF_TIME,
        organization_filter="tenant-a",
    )
    assert [m.organization_id for m in filtered.organization_metrics] == ["tenant-a"]
    assert filtered.overdue_items == []


def test_writers_and_cli_outputs(tmp_path: Path) -> None:
    out_json = tmp_path / "report.json"
    out_csv = tmp_path / "report.csv"

    exit_code = cli_main(
        [
            "--input",
            str(SAMPLE_CSV),
            "--format",
            "csv",
            "--output-json",
            str(out_json),
            "--output-csv",
            str(out_csv),
            "--reference-time",
            "2026-03-05T12:00:00Z",
        ]
    )
    assert exit_code == 0
    assert out_json.is_file()
    assert out_csv.is_file()

    parsed_json = json.loads(out_json.read_text(encoding="utf-8"))
    assert parsed_json["stats"]["valid_rows"] == 8
    assert len(parsed_json["organization_metrics"]) == 2
    assert len(parsed_json["overdue_items"]) == 2

    with out_csv.open("r", encoding="utf-8", newline="") as handle:
        rows = list(csv.DictReader(handle))
    record_types = {r["record_type"] for r in rows}
    assert record_types == {"organization_metric", "assignee_metric", "overdue_item"}


def test_streaming_writer_to_text_streams() -> None:
    report = process_stream_to_report(SAMPLE_CSV, file_format="csv", reference_time=REF_TIME)
    json_buf = io.StringIO()
    csv_buf = io.StringIO()
    write_report_json(report, json_buf)
    write_report_csv(report, csv_buf)

    assert json.loads(json_buf.getvalue())["stats"]["valid_rows"] == 8
    assert "organization_metric" in csv_buf.getvalue()


def test_bounded_memory_streaming_benchmark() -> None:
    """Prove 50,000-row streaming run stays well below bounded peak memory threshold."""
    result = run_benchmark(num_rows=50_000)
    assert result.valid_rows == 50_000
    assert result.malformed_rows == 0
    assert result.organizations == 5
    assert result.assignees == 50
    assert result.overdue_items > 0
    # Streaming peak memory must stay well under 25 MiB for 50,000 rows
    assert result.peak_memory_mib < 25.0
    assert result.rows_per_second > 1_000.0
