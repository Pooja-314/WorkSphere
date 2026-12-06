"""Constant-memory streaming readers for CSV and JSONL task-activity exports."""

from __future__ import annotations

import csv
import json
from collections.abc import Iterator
from pathlib import Path
from typing import TextIO

from pydantic import ValidationError

from worksphere_processor.models import ProcessingStats, RowError, TaskActivityRecord


class StreamErrorCollector:
    """Bounded-memory collector for stream ingestion counts and malformed row samples."""

    def __init__(self, max_sample_errors: int = 50) -> None:
        self.max_sample_errors = max(0, max_sample_errors)
        self.total_rows: int = 0
        self.valid_rows: int = 0
        self.malformed_rows: int = 0
        self.sample_errors: list[RowError] = []

    def record_valid(self) -> None:
        self.total_rows += 1
        self.valid_rows += 1

    def record_error(self, line_number: int, error: str, raw_preview: str = "") -> None:
        self.total_rows += 1
        self.malformed_rows += 1
        if len(self.sample_errors) < self.max_sample_errors:
            preview = raw_preview.strip().replace("\r", " ").replace("\n", " ")[:200]
            self.sample_errors.append(
                RowError(line_number=line_number, error=error[:500], raw_preview=preview)
            )

    def to_stats(self) -> ProcessingStats:
        return ProcessingStats(
            total_rows=self.total_rows,
            valid_rows=self.valid_rows,
            malformed_rows=self.malformed_rows,
            sample_errors=list(self.sample_errors),
        )


def _format_validation_error(exc: ValidationError) -> str:
    parts: list[str] = []
    for err in exc.errors():
        loc = ".".join(str(p) for p in err.get("loc", ()))
        msg = err.get("msg", "validation error")
        parts.append(f"{loc}: {msg}" if loc else msg)
    return "; ".join(parts) or str(exc)


def _iter_csv_from_handle(
    handle: TextIO,
    collector: StreamErrorCollector,
) -> Iterator[TaskActivityRecord]:
    reader = csv.DictReader(handle)
    if reader.fieldnames is None:
        return

    # Line 1 is header; first data row is line 2.
    for line_number, row in enumerate(reader, start=2):
        # Skip completely empty lines cleanly without counting as malformed
        if row is None or all(
            (v is None or (isinstance(v, str) and not v.strip()))
            for k, v in row.items()
            if k is not None
        ):
            continue

        # Detect extra unkeyed columns produced by malformed CSV rows
        if None in row and row[None]:
            collector.record_error(
                line_number=line_number,
                error="Malformed CSV row: unexpected extra columns",
                raw_preview=str(row),
            )
            continue

        try:
            record = TaskActivityRecord.model_validate(row)
        except ValidationError as exc:
            collector.record_error(
                line_number=line_number,
                error=_format_validation_error(exc),
                raw_preview=str(row),
            )
            continue

        collector.record_valid()
        yield record


def iter_csv_records(
    source: str | Path | TextIO,
    error_collector: StreamErrorCollector | None = None,
) -> Iterator[TaskActivityRecord]:
    """Yield validated TaskActivityRecord items one-by-one from a CSV file or text stream.

    Never loads the full dataset into memory. Malformed rows are recorded in
    ``error_collector`` without aborting the stream.
    """
    collector = error_collector if error_collector is not None else StreamErrorCollector()
    if isinstance(source, (str, Path)):
        with Path(source).open("r", encoding="utf-8", newline="") as handle:
            yield from _iter_csv_from_handle(handle, collector)
    else:
        yield from _iter_csv_from_handle(source, collector)


def _iter_jsonl_from_handle(
    handle: TextIO,
    collector: StreamErrorCollector,
) -> Iterator[TaskActivityRecord]:
    for line_number, raw_line in enumerate(handle, start=1):
        stripped = raw_line.strip()
        if not stripped:
            continue

        try:
            payload = json.loads(stripped)
        except json.JSONDecodeError as exc:
            collector.record_error(
                line_number=line_number,
                error=f"Invalid JSON: {exc.msg}",
                raw_preview=stripped,
            )
            continue

        if not isinstance(payload, dict):
            collector.record_error(
                line_number=line_number,
                error="JSONL line must decode to a JSON object",
                raw_preview=stripped,
            )
            continue

        try:
            record = TaskActivityRecord.model_validate(payload)
        except ValidationError as exc:
            collector.record_error(
                line_number=line_number,
                error=_format_validation_error(exc),
                raw_preview=stripped,
            )
            continue

        collector.record_valid()
        yield record


def iter_jsonl_records(
    source: str | Path | TextIO,
    error_collector: StreamErrorCollector | None = None,
) -> Iterator[TaskActivityRecord]:
    """Yield validated TaskActivityRecord items one-by-one from a JSONL file or text stream.

    Never loads the full dataset into memory. Malformed JSON or schema-invalid
    rows are recorded in ``error_collector`` without crashing the stream.
    """
    collector = error_collector if error_collector is not None else StreamErrorCollector()
    if isinstance(source, (str, Path)):
        with Path(source).open("r", encoding="utf-8") as handle:
            yield from _iter_jsonl_from_handle(handle, collector)
    else:
        yield from _iter_jsonl_from_handle(source, collector)


def iter_records(
    source: str | Path,
    file_format: str = "csv",
    error_collector: StreamErrorCollector | None = None,
) -> Iterator[TaskActivityRecord]:
    """Dispatch streaming iteration based on explicit format ('csv' or 'jsonl')."""
    normalized = file_format.strip().lower()
    if normalized == "csv":
        yield from iter_csv_records(source, error_collector=error_collector)
    elif normalized in {"jsonl", "ndjson"}:
        yield from iter_jsonl_records(source, error_collector=error_collector)
    else:
        raise ValueError(f"Unsupported input format: {file_format!r}. Expected 'csv' or 'jsonl'.")
