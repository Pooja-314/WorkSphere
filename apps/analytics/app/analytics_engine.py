"""Pure, deterministic analytics computation engine for WorkSphere (A06)."""

from __future__ import annotations

import math
from collections import defaultdict
from datetime import UTC, datetime, timedelta
from uuid import UUID

from app.schemas import (
    AssigneeWorkload,
    CycleTimeRequest,
    CycleTimeResponse,
    DeliverySummaryRequest,
    DeliverySummaryResponse,
    PriorityCycleTime,
    ProjectHealthRequest,
    ProjectHealthResponse,
    RiskLevel,
    TaskPriority,
    TaskSnapshot,
    TaskStatus,
    WorkloadRequest,
    WorkloadResponse,
)

# Reuse worksphere_processor streaming aggregator where installed
try:
    from worksphere_processor.metrics import StreamingMetricsAggregator
    from worksphere_processor.models import (
        TaskActivityRecord,
        TaskEventType,
    )
    from worksphere_processor.models import (
        TaskStatus as ProcessorTaskStatus,
    )

    _HAS_PROCESSOR = True
except ImportError:  # pragma: no cover - fallback if deployed standalone without processor pkg
    _HAS_PROCESSOR = False

TERMINAL_STATUSES: frozenset[TaskStatus] = frozenset({TaskStatus.DONE, TaskStatus.CANCELLED})
HIGH_PRIORITIES: frozenset[TaskPriority] = frozenset({TaskPriority.HIGH, TaskPriority.URGENT})


def _resolve_reference_time(reference_time: datetime | None) -> datetime:
    if reference_time is None:
        return datetime.now(UTC)
    if reference_time.tzinfo is None:
        return reference_time.replace(tzinfo=UTC)
    return reference_time.astimezone(UTC)


def _is_overdue(task: TaskSnapshot, reference_time: datetime) -> bool:
    if task.status in TERMINAL_STATUSES:
        return False
    return task.due_at is not None and task.due_at < reference_time


def _percentile(sorted_values: list[float], pct: float) -> float:
    """Compute linear-interpolated percentile on a non-empty sorted list."""
    n = len(sorted_values)
    if n == 1:
        return sorted_values[0]
    rank = (pct / 100.0) * (n - 1)
    lower = math.floor(rank)
    upper = math.ceil(rank)
    if lower == upper:
        return sorted_values[lower]
    fraction = rank - lower
    return sorted_values[lower] + (sorted_values[upper] - sorted_values[lower]) * fraction


def compute_project_health(req: ProjectHealthRequest) -> ProjectHealthResponse:
    """Compute deterministic 0-100 project health score and risk classification."""
    ref_time = _resolve_reference_time(req.reference_time)
    total = len(req.tasks)

    if total == 0:
        return ProjectHealthResponse(
            organization_id=req.organization_id,
            project_id=req.project_id,
            health_score=100.0,
            risk_level=RiskLevel.HEALTHY,
            total_tasks=0,
            completed_tasks=0,
            open_tasks=0,
            blocked_tasks=0,
            overdue_tasks=0,
            completion_rate=0.0,
            overdue_rate=0.0,
            blocked_rate=0.0,
            risk_factors=[],
        )

    completed = sum(1 for t in req.tasks if t.status == TaskStatus.DONE)
    open_tasks = [t for t in req.tasks if t.status not in TERMINAL_STATUSES]
    open_count = len(open_tasks)
    blocked_count = sum(1 for t in open_tasks if t.status == TaskStatus.BLOCKED)
    overdue_count = sum(1 for t in open_tasks if _is_overdue(t, ref_time))
    urgent_open = sum(1 for t in open_tasks if t.priority == TaskPriority.URGENT)

    completion_rate = completed / total
    overdue_rate = (overdue_count / open_count) if open_count > 0 else 0.0
    blocked_rate = (blocked_count / open_count) if open_count > 0 else 0.0
    urgent_open_rate = (urgent_open / open_count) if open_count > 0 else 0.0

    # Deterministic weighted penalty model starting from 100
    penalty = (
        overdue_rate * 45.0
        + blocked_rate * 30.0
        + urgent_open_rate * 15.0
        + (1.0 - completion_rate) * 10.0
    )
    score = round(max(0.0, min(100.0, 100.0 - penalty)), 2)

    risk_factors: list[str] = []
    if overdue_rate >= 0.25:
        risk_factors.append(f"High overdue ratio ({overdue_count}/{open_count} open tasks overdue)")
    elif overdue_count > 0:
        risk_factors.append(f"{overdue_count} open task(s) past due date")
    if blocked_rate >= 0.20:
        risk_factors.append(f"High blocked ratio ({blocked_count}/{open_count} open tasks blocked)")
    elif blocked_count > 0:
        risk_factors.append(f"{blocked_count} task(s) currently blocked")
    if urgent_open > 0:
        risk_factors.append(f"{urgent_open} urgent open task(s) pending")

    if score < 50.0 or overdue_rate >= 0.50:
        risk_level = RiskLevel.CRITICAL
    elif score < 75.0 or overdue_rate >= 0.20 or blocked_rate >= 0.20:
        risk_level = RiskLevel.AT_RISK
    else:
        risk_level = RiskLevel.HEALTHY

    return ProjectHealthResponse(
        organization_id=req.organization_id,
        project_id=req.project_id,
        health_score=score,
        risk_level=risk_level,
        total_tasks=total,
        completed_tasks=completed,
        open_tasks=open_count,
        blocked_tasks=blocked_count,
        overdue_tasks=overdue_count,
        completion_rate=round(completion_rate, 4),
        overdue_rate=round(overdue_rate, 4),
        blocked_rate=round(blocked_rate, 4),
        risk_factors=risk_factors,
    )


def compute_workload(req: WorkloadRequest) -> WorkloadResponse:
    """Compute per-assignee open workload distribution and overload detection."""
    open_tasks = [t for t in req.tasks if t.status not in TERMINAL_STATUSES]
    total_open = len(open_tasks)
    unassigned_open = 0

    buckets: dict[UUID, dict[str, float | int]] = {}
    for task in open_tasks:
        if task.assignee_id is None:
            unassigned_open += 1
            continue
        bucket = buckets.setdefault(
            task.assignee_id,
            {"open": 0, "high": 0, "blocked": 0, "hours": 0.0},
        )
        bucket["open"] = int(bucket["open"]) + 1
        if task.priority in HIGH_PRIORITIES:
            bucket["high"] = int(bucket["high"]) + 1
        if task.status == TaskStatus.BLOCKED:
            bucket["blocked"] = int(bucket["blocked"]) + 1
        bucket["hours"] = float(bucket["hours"]) + (task.estimated_hours or 0.0)

    assignees: list[AssigneeWorkload] = []
    for assignee_id, data in sorted(buckets.items(), key=lambda kv: str(kv[0])):
        open_count = int(data["open"])
        est_hours = round(float(data["hours"]), 2)
        task_ratio = open_count / req.overload_task_threshold
        hours_ratio = est_hours / req.overload_hours_threshold
        utilization = round(max(task_ratio, hours_ratio), 4)
        overloaded = (
            open_count >= req.overload_task_threshold
            or est_hours >= req.overload_hours_threshold
        )
        assignees.append(
            AssigneeWorkload(
                assignee_id=assignee_id,
                open_tasks=open_count,
                high_priority_tasks=int(data["high"]),
                blocked_tasks=int(data["blocked"]),
                estimated_hours=est_hours,
                utilization_ratio=utilization,
                overloaded=overloaded,
            )
        )

    # Sort deterministically by open_tasks desc, then assignee_id asc
    assignees.sort(key=lambda a: (-a.open_tasks, str(a.assignee_id)))

    if assignees:
        assigned_open = sum(a.open_tasks for a in assignees)
        avg_open = assigned_open / len(assignees)
        max_open = max(a.open_tasks for a in assignees)
        imbalance = (max_open / avg_open) if avg_open > 0 else 0.0
    else:
        avg_open = 0.0
        max_open = 0
        imbalance = 0.0

    overloaded_count = sum(1 for a in assignees if a.overloaded)

    return WorkloadResponse(
        organization_id=req.organization_id,
        total_open_tasks=total_open,
        unassigned_open_tasks=unassigned_open,
        overloaded_assignee_count=overloaded_count,
        average_open_tasks_per_assignee=round(avg_open, 2),
        max_open_tasks=max_open,
        workload_imbalance_ratio=round(imbalance, 4),
        assignees=assignees,
    )


def compute_cycle_time(req: CycleTimeRequest) -> CycleTimeResponse:
    """Compute cycle-time percentiles (p50, p90, mean, min, max) overall and by priority."""
    durations: list[float] = []
    by_priority_map: dict[TaskPriority, list[float]] = defaultdict(list)

    for task in req.tasks:
        if task.status != TaskStatus.DONE or task.completed_at is None:
            continue
        delta_hours = (task.completed_at - task.created_at).total_seconds() / 3600.0
        if delta_hours < 0:
            continue
        durations.append(delta_hours)
        by_priority_map[task.priority].append(delta_hours)

    if not durations:
        return CycleTimeResponse(
            organization_id=req.organization_id,
            project_id=req.project_id,
            completed_count=0,
            mean_hours=None,
            p50_hours=None,
            p90_hours=None,
            min_hours=None,
            max_hours=None,
            by_priority=[],
        )

    durations.sort()
    priority_order = [
        TaskPriority.URGENT,
        TaskPriority.HIGH,
        TaskPriority.MEDIUM,
        TaskPriority.LOW,
    ]
    by_priority: list[PriorityCycleTime] = []
    for prio in priority_order:
        vals = by_priority_map.get(prio)
        if not vals:
            continue
        vals.sort()
        by_priority.append(
            PriorityCycleTime(
                priority=prio,
                completed_count=len(vals),
                mean_hours=round(sum(vals) / len(vals), 2),
                p50_hours=round(_percentile(vals, 50.0), 2),
                p90_hours=round(_percentile(vals, 90.0), 2),
            )
        )

    return CycleTimeResponse(
        organization_id=req.organization_id,
        project_id=req.project_id,
        completed_count=len(durations),
        mean_hours=round(sum(durations) / len(durations), 2),
        p50_hours=round(_percentile(durations, 50.0), 2),
        p90_hours=round(_percentile(durations, 90.0), 2),
        min_hours=round(durations[0], 2),
        max_hours=round(durations[-1], 2),
        by_priority=by_priority,
    )


def compute_delivery_summary(req: DeliverySummaryRequest) -> DeliverySummaryResponse:
    """Compute delivery velocity, completion rate, overdue rate, and cycle time.

    Reuses ``worksphere_processor.StreamingMetricsAggregator`` when available to
    keep task-activity metric definitions consistent across A05 and A06.
    """
    ref_time = _resolve_reference_time(req.reference_time)
    window_start = ref_time - timedelta(days=req.window_days)
    total = len(req.tasks)

    status_breakdown: dict[str, int] = defaultdict(int)
    completed_in_window = 0
    on_time_eligible = 0
    on_time_completed = 0

    for task in req.tasks:
        status_breakdown[task.status.value] += 1
        if task.status == TaskStatus.DONE and task.completed_at is not None:
            if window_start <= task.completed_at <= ref_time:
                completed_in_window += 1
            if task.due_at is not None:
                on_time_eligible += 1
                if task.completed_at <= task.due_at:
                    on_time_completed += 1

    if _HAS_PROCESSOR and total > 0:
        aggregator = StreamingMetricsAggregator(
            reference_time=ref_time,
            organization_filter=str(req.organization_id),
        )
        org_str = str(req.organization_id)
        for task in req.tasks:
            proj_str = str(task.project_id or req.organization_id)
            task_str = str(task.task_id)
            assignee_str = str(task.assignee_id) if task.assignee_id else None
            # Emit creation event
            aggregator.consume(
                TaskActivityRecord(
                    organization_id=org_str,
                    project_id=proj_str,
                    task_id=task_str,
                    assignee_id=assignee_str,
                    event_type=TaskEventType.CREATED,
                    status=ProcessorTaskStatus(task.status.value),
                    priority=task.priority.value,
                    occurred_at=task.created_at,
                    created_at=task.created_at,
                    due_at=task.due_at,
                )
            )
            if task.status == TaskStatus.DONE:
                completed_ts = task.completed_at or task.created_at
                aggregator.consume(
                    TaskActivityRecord(
                        organization_id=org_str,
                        project_id=proj_str,
                        task_id=task_str,
                        assignee_id=assignee_str,
                        event_type=TaskEventType.COMPLETED,
                        to_status=ProcessorTaskStatus.DONE,
                        status=ProcessorTaskStatus.DONE,
                        priority=task.priority.value,
                        occurred_at=completed_ts,
                        created_at=task.created_at,
                        completed_at=completed_ts,
                        due_at=task.due_at,
                    )
                )
        report = aggregator.finalize()
        org_metric = report.organization_metrics[0] if report.organization_metrics else None
        completed_tasks = org_metric.tasks_completed if org_metric else 0
        avg_cycle_time = org_metric.avg_cycle_time_hours if org_metric else None
        overdue_count = len(report.overdue_items)
    else:
        completed_tasks = sum(1 for t in req.tasks if t.status == TaskStatus.DONE)
        cycle_times = [
            max(0.0, (t.completed_at - t.created_at).total_seconds() / 3600.0)
            for t in req.tasks
            if t.status == TaskStatus.DONE and t.completed_at is not None
        ]
        avg_cycle_time = (
            round(sum(cycle_times) / len(cycle_times), 2) if cycle_times else None
        )
        overdue_count = sum(1 for t in req.tasks if _is_overdue(t, ref_time))

    open_count = sum(1 for t in req.tasks if t.status not in TERMINAL_STATUSES)
    completion_rate = round(completed_tasks / total, 4) if total > 0 else 0.0
    overdue_rate = round(overdue_count / open_count, 4) if open_count > 0 else 0.0
    velocity_per_day = round(completed_in_window / req.window_days, 4)
    on_time_rate = (
        round(on_time_completed / on_time_eligible, 4) if on_time_eligible > 0 else None
    )

    return DeliverySummaryResponse(
        organization_id=req.organization_id,
        window_days=req.window_days,
        total_tasks=total,
        completed_tasks=completed_tasks,
        completed_in_window=completed_in_window,
        velocity_per_day=velocity_per_day,
        completion_rate=completion_rate,
        overdue_count=overdue_count,
        overdue_rate=overdue_rate,
        on_time_delivery_rate=on_time_rate,
        avg_cycle_time_hours=avg_cycle_time,
        status_breakdown=dict(sorted(status_breakdown.items())),
    )
