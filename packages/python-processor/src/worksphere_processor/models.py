"""Pydantic v2 domain models for streaming task-activity processing."""

from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class TaskEventType(str, Enum):
    """Canonical lifecycle event types emitted for WorkSphere tasks."""

    CREATED = "created"
    STATUS_CHANGED = "status_changed"
    COMPLETED = "completed"
    UPDATED = "updated"
    ASSIGNED = "assigned"


class TaskStatus(str, Enum):
    """Canonical WorkSphere task statuses."""

    TODO = "TODO"
    IN_PROGRESS = "IN_PROGRESS"
    IN_REVIEW = "IN_REVIEW"
    BLOCKED = "BLOCKED"
    DONE = "DONE"
    CANCELLED = "CANCELLED"


TERMINAL_STATUSES: frozenset[TaskStatus] = frozenset(
    {TaskStatus.DONE, TaskStatus.CANCELLED}
)


def _normalize_optional_str(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        cleaned = value.strip()
        return cleaned if cleaned else None
    return str(value).strip() or None


def _parse_utc_datetime(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, str):
        cleaned = value.strip()
        if not cleaned:
            return None
        # Support trailing 'Z' across Python versions
        if cleaned.endswith("Z"):
            cleaned = cleaned[:-1] + "+00:00"
        dt = datetime.fromisoformat(cleaned)
    elif isinstance(value, datetime):
        dt = value
    else:
        raise ValueError(f"Invalid datetime value: {value!r}")

    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


class TaskActivityRecord(BaseModel):
    """A single validated task-activity event from a CSV or JSONL export."""

    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)

    organization_id: str = Field(..., min_length=1, max_length=128)
    project_id: str = Field(..., min_length=1, max_length=128)
    task_id: str = Field(..., min_length=1, max_length=128)
    assignee_id: str | None = Field(default=None, max_length=128)
    event_type: TaskEventType
    from_status: TaskStatus | None = None
    to_status: TaskStatus | None = None
    status: TaskStatus | None = None
    priority: str = Field(default="MEDIUM", max_length=32)
    occurred_at: datetime
    created_at: datetime | None = None
    completed_at: datetime | None = None
    due_at: datetime | None = None
    cycle_time_hours: float | None = Field(default=None, ge=0.0)

    @field_validator("assignee_id", mode="before")
    @classmethod
    def _clean_assignee(cls, v: Any) -> str | None:
        return _normalize_optional_str(v)

    @field_validator("from_status", "to_status", "status", mode="before")
    @classmethod
    def _clean_status(cls, v: Any) -> str | None:
        cleaned = _normalize_optional_str(v)
        return cleaned.upper() if cleaned else None

    @field_validator("event_type", mode="before")
    @classmethod
    def _clean_event_type(cls, v: Any) -> Any:
        if isinstance(v, str):
            return v.strip().lower()
        return v

    @field_validator("priority", mode="before")
    @classmethod
    def _clean_priority(cls, v: Any) -> str:
        cleaned = _normalize_optional_str(v)
        return cleaned.upper() if cleaned else "MEDIUM"

    @field_validator("occurred_at", "created_at", "completed_at", "due_at", mode="before")
    @classmethod
    def _clean_datetimes(cls, v: Any) -> datetime | None:
        return _parse_utc_datetime(v)

    @field_validator("cycle_time_hours", mode="before")
    @classmethod
    def _clean_cycle_time(cls, v: Any) -> Any:
        if v is None:
            return None
        if isinstance(v, str) and not v.strip():
            return None
        return v

    @model_validator(mode="after")
    def _normalize_effective_status(self) -> TaskActivityRecord:
        if self.status is None:
            if self.to_status is not None:
                self.status = self.to_status
            elif self.event_type == TaskEventType.COMPLETED:
                self.status = TaskStatus.DONE
            elif self.event_type == TaskEventType.CREATED:
                self.status = TaskStatus.TODO
        if self.event_type == TaskEventType.COMPLETED and self.completed_at is None:
            self.completed_at = self.occurred_at
        if self.event_type == TaskEventType.CREATED and self.created_at is None:
            self.created_at = self.occurred_at
        return self


class RowError(BaseModel):
    """Details of a malformed input row skipped during streaming ingestion."""

    line_number: int = Field(..., ge=1)
    error: str
    raw_preview: str = Field(default="", max_length=200)


class ProcessingStats(BaseModel):
    """Ingestion and validation counters collected during a single stream pass."""

    total_rows: int = Field(default=0, ge=0)
    valid_rows: int = Field(default=0, ge=0)
    malformed_rows: int = Field(default=0, ge=0)
    sample_errors: list[RowError] = Field(default_factory=list)


class ProductivityMetrics(BaseModel):
    """Aggregated productivity metrics for an organization or an assignee within an org."""

    organization_id: str
    assignee_id: str | None = None
    tasks_created: int = Field(default=0, ge=0)
    tasks_completed: int = Field(default=0, ge=0)
    completion_rate: float = Field(default=0.0, ge=0.0)
    avg_cycle_time_hours: float | None = Field(default=None, ge=0.0)
    status_transition_counts: dict[str, int] = Field(default_factory=dict)
    total_events: int = Field(default=0, ge=0)


class OverdueWorkItem(BaseModel):
    """An open (non-terminal) work item whose due date has passed."""

    organization_id: str
    project_id: str
    task_id: str
    assignee_id: str | None = None
    current_status: TaskStatus
    priority: str = "MEDIUM"
    due_at: datetime
    overdue_hours: float = Field(..., ge=0.0)


class ProcessingReport(BaseModel):
    """Complete output report produced by a single-pass streaming run."""

    generated_at: datetime
    reference_time: datetime
    stats: ProcessingStats
    organization_metrics: list[ProductivityMetrics] = Field(default_factory=list)
    assignee_metrics: list[ProductivityMetrics] = Field(default_factory=list)
    overdue_items: list[OverdueWorkItem] = Field(default_factory=list)
