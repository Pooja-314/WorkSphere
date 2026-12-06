"""Strict tenant-scoped Pydantic v2 schemas for WorkSphere Analytics API (A06)."""

from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator


class TaskStatus(str, Enum):
    TODO = "TODO"
    IN_PROGRESS = "IN_PROGRESS"
    IN_REVIEW = "IN_REVIEW"
    BLOCKED = "BLOCKED"
    DONE = "DONE"
    CANCELLED = "CANCELLED"


class TaskPriority(str, Enum):
    LOW = "LOW"
    MEDIUM = "MEDIUM"
    HIGH = "HIGH"
    URGENT = "URGENT"


class RiskLevel(str, Enum):
    HEALTHY = "HEALTHY"
    AT_RISK = "AT_RISK"
    CRITICAL = "CRITICAL"


def _ensure_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


class TaskSnapshot(BaseModel):
    """Tenant-scoped task snapshot submitted by WorkSphere core services."""

    model_config = ConfigDict(extra="forbid")

    task_id: UUID
    project_id: UUID | None = None
    assignee_id: UUID | None = None
    status: TaskStatus
    priority: TaskPriority = TaskPriority.MEDIUM
    created_at: datetime
    completed_at: datetime | None = None
    due_at: datetime | None = None
    estimated_hours: float | None = Field(default=None, ge=0.0, le=1000.0)

    @field_validator("created_at", "completed_at", "due_at", mode="after")
    @classmethod
    def _normalize_tz(cls, v: datetime | None) -> datetime | None:
        return _ensure_utc(v)


# ---------------------------------------------------------------------------
# 1. Project Health
# ---------------------------------------------------------------------------


class ProjectHealthRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    organization_id: UUID
    project_id: UUID
    reference_time: datetime | None = None
    tasks: list[TaskSnapshot] = Field(default_factory=list, max_length=10_000)

    @field_validator("reference_time", mode="after")
    @classmethod
    def _normalize_ref(cls, v: datetime | None) -> datetime | None:
        return _ensure_utc(v)


class ProjectHealthResponse(BaseModel):
    organization_id: UUID
    project_id: UUID
    health_score: float = Field(..., ge=0.0, le=100.0)
    risk_level: RiskLevel
    total_tasks: int = Field(..., ge=0)
    completed_tasks: int = Field(..., ge=0)
    open_tasks: int = Field(..., ge=0)
    blocked_tasks: int = Field(..., ge=0)
    overdue_tasks: int = Field(..., ge=0)
    completion_rate: float = Field(..., ge=0.0, le=1.0)
    overdue_rate: float = Field(..., ge=0.0, le=1.0)
    blocked_rate: float = Field(..., ge=0.0, le=1.0)
    risk_factors: list[str] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# 2. Team Workload
# ---------------------------------------------------------------------------


class WorkloadRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    organization_id: UUID
    overload_task_threshold: int = Field(default=5, ge=1, le=500)
    overload_hours_threshold: float = Field(default=40.0, gt=0.0, le=500.0)
    tasks: list[TaskSnapshot] = Field(default_factory=list, max_length=10_000)


class AssigneeWorkload(BaseModel):
    assignee_id: UUID
    open_tasks: int = Field(..., ge=0)
    high_priority_tasks: int = Field(..., ge=0)
    blocked_tasks: int = Field(..., ge=0)
    estimated_hours: float = Field(..., ge=0.0)
    utilization_ratio: float = Field(..., ge=0.0)
    overloaded: bool


class WorkloadResponse(BaseModel):
    organization_id: UUID
    total_open_tasks: int = Field(..., ge=0)
    unassigned_open_tasks: int = Field(..., ge=0)
    overloaded_assignee_count: int = Field(..., ge=0)
    average_open_tasks_per_assignee: float = Field(..., ge=0.0)
    max_open_tasks: int = Field(..., ge=0)
    workload_imbalance_ratio: float = Field(..., ge=0.0)
    assignees: list[AssigneeWorkload] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# 3. Cycle-Time Analytics
# ---------------------------------------------------------------------------


class CycleTimeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    organization_id: UUID
    project_id: UUID | None = None
    tasks: list[TaskSnapshot] = Field(default_factory=list, max_length=10_000)


class PriorityCycleTime(BaseModel):
    priority: TaskPriority
    completed_count: int = Field(..., ge=0)
    mean_hours: float = Field(..., ge=0.0)
    p50_hours: float = Field(..., ge=0.0)
    p90_hours: float = Field(..., ge=0.0)


class CycleTimeResponse(BaseModel):
    organization_id: UUID
    project_id: UUID | None = None
    completed_count: int = Field(..., ge=0)
    mean_hours: float | None = Field(default=None, ge=0.0)
    p50_hours: float | None = Field(default=None, ge=0.0)
    p90_hours: float | None = Field(default=None, ge=0.0)
    min_hours: float | None = Field(default=None, ge=0.0)
    max_hours: float | None = Field(default=None, ge=0.0)
    by_priority: list[PriorityCycleTime] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# 4. Delivery Summary
# ---------------------------------------------------------------------------


class DeliverySummaryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    organization_id: UUID
    window_days: int = Field(default=14, ge=1, le=365)
    reference_time: datetime | None = None
    tasks: list[TaskSnapshot] = Field(default_factory=list, max_length=10_000)

    @field_validator("reference_time", mode="after")
    @classmethod
    def _normalize_ref(cls, v: datetime | None) -> datetime | None:
        return _ensure_utc(v)


class DeliverySummaryResponse(BaseModel):
    organization_id: UUID
    window_days: int
    total_tasks: int = Field(..., ge=0)
    completed_tasks: int = Field(..., ge=0)
    completed_in_window: int = Field(..., ge=0)
    velocity_per_day: float = Field(..., ge=0.0)
    completion_rate: float = Field(..., ge=0.0, le=1.0)
    overdue_count: int = Field(..., ge=0)
    overdue_rate: float = Field(..., ge=0.0, le=1.0)
    on_time_delivery_rate: float | None = Field(default=None, ge=0.0, le=1.0)
    avg_cycle_time_hours: float | None = Field(default=None, ge=0.0)
    status_breakdown: dict[str, int] = Field(default_factory=dict)
