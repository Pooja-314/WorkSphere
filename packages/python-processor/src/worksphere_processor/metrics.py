"""Single-pass streaming aggregator for productivity metrics and overdue detection."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from worksphere_processor.models import (
    TERMINAL_STATUSES,
    OverdueWorkItem,
    ProcessingReport,
    ProcessingStats,
    ProductivityMetrics,
    TaskActivityRecord,
    TaskEventType,
    TaskStatus,
)
from worksphere_processor.reader import StreamErrorCollector, iter_records


@dataclass(slots=True)
class _MetricBucket:
    """Running O(1) counters for a single organization or (org, assignee) pair."""

    tasks_created: int = 0
    tasks_completed: int = 0
    cycle_time_sum_hours: float = 0.0
    cycle_time_count: int = 0
    total_events: int = 0
    status_transition_counts: dict[str, int] = field(default_factory=lambda: defaultdict(int))

    def to_metrics(
        self,
        organization_id: str,
        assignee_id: str | None = None,
    ) -> ProductivityMetrics:
        completion_rate = (
            round(self.tasks_completed / self.tasks_created, 4)
            if self.tasks_created > 0
            else (1.0 if self.tasks_completed > 0 else 0.0)
        )
        avg_cycle = (
            round(self.cycle_time_sum_hours / self.cycle_time_count, 2)
            if self.cycle_time_count > 0
            else None
        )
        return ProductivityMetrics(
            organization_id=organization_id,
            assignee_id=assignee_id,
            tasks_created=self.tasks_created,
            tasks_completed=self.tasks_completed,
            completion_rate=completion_rate,
            avg_cycle_time_hours=avg_cycle,
            status_transition_counts=dict(sorted(self.status_transition_counts.items())),
            total_events=self.total_events,
        )


@dataclass(slots=True)
class _TrackedOverdue:
    """Latest known state of an open overdue task."""

    organization_id: str
    project_id: str
    task_id: str
    assignee_id: str | None
    current_status: TaskStatus
    priority: str
    due_at: datetime
    last_occurred_at: datetime


class StreamingMetricsAggregator:
    """Single-pass streaming aggregator with strict per-organization tenant isolation.

    Memory stays bounded to:
    - O(organizations + assignees) for productivity metric buckets
    - O(currently open tasks with tracked creation timestamps) (evicted upon completion)
    - O(currently open overdue tasks) (evicted upon completion/cancellation)
    """

    def __init__(
        self,
        reference_time: datetime | None = None,
        organization_filter: str | None = None,
        max_open_task_cache: int = 100_000,
    ) -> None:
        if reference_time is None:
            self.reference_time = datetime.now(UTC)
        elif reference_time.tzinfo is None:
            self.reference_time = reference_time.replace(tzinfo=UTC)
        else:
            self.reference_time = reference_time.astimezone(UTC)

        self.organization_filter = organization_filter
        self.max_open_task_cache = max_open_task_cache

        self._org_buckets: dict[str, _MetricBucket] = {}
        self._assignee_buckets: dict[tuple[str, str], _MetricBucket] = {}
        # Keyed by (organization_id, task_id) so tenants can never collide
        self._open_created_at: dict[tuple[str, str], datetime] = {}
        self._overdue_tasks: dict[tuple[str, str], _TrackedOverdue] = {}

    def _get_org_bucket(self, org_id: str) -> _MetricBucket:
        bucket = self._org_buckets.get(org_id)
        if bucket is None:
            bucket = _MetricBucket()
            self._org_buckets[org_id] = bucket
        return bucket

    def _get_assignee_bucket(self, org_id: str, assignee_id: str) -> _MetricBucket:
        key = (org_id, assignee_id)
        bucket = self._assignee_buckets.get(key)
        if bucket is None:
            bucket = _MetricBucket()
            self._assignee_buckets[key] = bucket
        return bucket

    def consume(self, record: TaskActivityRecord) -> None:
        """Process a single TaskActivityRecord in O(1) amortized time."""
        if (
            self.organization_filter is not None
            and record.organization_id != self.organization_filter
        ):
            return

        org_id = record.organization_id
        task_key = (org_id, record.task_id)

        org_bucket = self._get_org_bucket(org_id)
        org_bucket.total_events += 1

        assignee_bucket = (
            self._get_assignee_bucket(org_id, record.assignee_id)
            if record.assignee_id is not None
            else None
        )
        if assignee_bucket is not None:
            assignee_bucket.total_events += 1

        # 1. Task creation tracking
        if record.event_type == TaskEventType.CREATED:
            org_bucket.tasks_created += 1
            if assignee_bucket is not None:
                assignee_bucket.tasks_created += 1
            created_ts = record.created_at or record.occurred_at
            if len(self._open_created_at) < self.max_open_task_cache:
                self._open_created_at[task_key] = created_ts
        elif record.created_at is not None and task_key not in self._open_created_at:
            if len(self._open_created_at) < self.max_open_task_cache:
                self._open_created_at[task_key] = record.created_at

        # 2. Status transition tracking
        if record.from_status is not None and record.to_status is not None:
            transition_key = f"{record.from_status.value}->{record.to_status.value}"
            org_bucket.status_transition_counts[transition_key] += 1
            if assignee_bucket is not None:
                assignee_bucket.status_transition_counts[transition_key] += 1

        # 3. Task completion & cycle time calculation
        is_completion = (
            record.event_type == TaskEventType.COMPLETED
            or record.to_status == TaskStatus.DONE
            or (record.status == TaskStatus.DONE and record.completed_at is not None)
        )
        if is_completion:
            org_bucket.tasks_completed += 1
            if assignee_bucket is not None:
                assignee_bucket.tasks_completed += 1

            cycle_hours = self._resolve_cycle_time_hours(record, task_key)
            if cycle_hours is not None and cycle_hours >= 0.0:
                org_bucket.cycle_time_sum_hours += cycle_hours
                org_bucket.cycle_time_count += 1
                if assignee_bucket is not None:
                    assignee_bucket.cycle_time_sum_hours += cycle_hours
                    assignee_bucket.cycle_time_count += 1

            # Evict completed task from open caches to keep memory bounded
            self._open_created_at.pop(task_key, None)
            self._overdue_tasks.pop(task_key, None)
            return

        # 4. Overdue work item tracking (strictly tenant-scoped by task_key)
        effective_status = record.status or record.to_status or TaskStatus.TODO
        if effective_status in TERMINAL_STATUSES:
            self._open_created_at.pop(task_key, None)
            self._overdue_tasks.pop(task_key, None)
        elif record.due_at is not None and record.due_at < self.reference_time:
            existing = self._overdue_tasks.get(task_key)
            if existing is None or record.occurred_at >= existing.last_occurred_at:
                self._overdue_tasks[task_key] = _TrackedOverdue(
                    organization_id=org_id,
                    project_id=record.project_id,
                    task_id=record.task_id,
                    assignee_id=record.assignee_id,
                    current_status=effective_status,
                    priority=record.priority,
                    due_at=record.due_at,
                    last_occurred_at=record.occurred_at,
                )
        elif task_key in self._overdue_tasks:
            # Update status/assignee if a later event arrives for an already-tracked overdue task
            existing = self._overdue_tasks[task_key]
            if record.occurred_at >= existing.last_occurred_at:
                existing.current_status = effective_status
                if record.assignee_id is not None:
                    existing.assignee_id = record.assignee_id
                existing.last_occurred_at = record.occurred_at
                if record.due_at is not None and record.due_at >= self.reference_time:
                    self._overdue_tasks.pop(task_key, None)

    def _resolve_cycle_time_hours(
        self,
        record: TaskActivityRecord,
        task_key: tuple[str, str],
    ) -> float | None:
        if record.cycle_time_hours is not None:
            return record.cycle_time_hours
        completed_ts = record.completed_at or record.occurred_at
        created_ts = record.created_at or self._open_created_at.get(task_key)
        if created_ts is not None and completed_ts is not None:
            delta_hours = (completed_ts - created_ts).total_seconds() / 3600.0
            return max(0.0, delta_hours)
        return None

    def finalize(self, stats: ProcessingStats | None = None) -> ProcessingReport:
        """Build the immutable ProcessingReport from accumulated streaming state."""
        org_metrics = [
            bucket.to_metrics(organization_id=org_id, assignee_id=None)
            for org_id, bucket in sorted(self._org_buckets.items())
        ]
        assignee_metrics = [
            bucket.to_metrics(organization_id=org_id, assignee_id=assignee_id)
            for (org_id, assignee_id), bucket in sorted(self._assignee_buckets.items())
        ]
        overdue_items = [
            OverdueWorkItem(
                organization_id=item.organization_id,
                project_id=item.project_id,
                task_id=item.task_id,
                assignee_id=item.assignee_id,
                current_status=item.current_status,
                priority=item.priority,
                due_at=item.due_at,
                overdue_hours=round(
                    max(0.0, (self.reference_time - item.due_at).total_seconds() / 3600.0),
                    2,
                ),
            )
            for item in sorted(
                self._overdue_tasks.values(),
                key=lambda x: (x.organization_id, x.due_at, x.task_id),
            )
        ]

        return ProcessingReport(
            generated_at=datetime.now(UTC),
            reference_time=self.reference_time,
            stats=stats if stats is not None else ProcessingStats(),
            organization_metrics=org_metrics,
            assignee_metrics=assignee_metrics,
            overdue_items=overdue_items,
        )


def aggregate_records(
    records: Iterable[TaskActivityRecord],
    *,
    reference_time: datetime | None = None,
    organization_filter: str | None = None,
    error_collector: StreamErrorCollector | None = None,
) -> ProcessingReport:
    """Consume any iterable/generator of TaskActivityRecord in a single streaming pass."""
    aggregator = StreamingMetricsAggregator(
        reference_time=reference_time,
        organization_filter=organization_filter,
    )
    count = 0
    for record in records:
        aggregator.consume(record)
        count += 1

    if error_collector is not None:
        stats = error_collector.to_stats()
    else:
        stats = ProcessingStats(total_rows=count, valid_rows=count, malformed_rows=0)
    return aggregator.finalize(stats=stats)


def process_stream_to_report(
    source: str | Path,
    *,
    file_format: str = "csv",
    reference_time: datetime | None = None,
    organization_filter: str | None = None,
) -> ProcessingReport:
    """Stream a CSV or JSONL file directly into a ProcessingReport without loading it into RAM."""
    collector = StreamErrorCollector()
    record_stream = iter_records(source, file_format=file_format, error_collector=collector)
    return aggregate_records(
        record_stream,
        reference_time=reference_time,
        organization_filter=organization_filter,
        error_collector=collector,
    )
