"""Command-line interface for the WorkSphere streaming task-activity processor."""

from __future__ import annotations

import argparse
import sys
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path

from worksphere_processor.metrics import process_stream_to_report
from worksphere_processor.writer import write_report_csv, write_report_json


def _parse_reference_time(raw: str | None) -> datetime | None:
    if raw is None:
        return None
    cleaned = raw.strip()
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1] + "+00:00"
    dt = datetime.fromisoformat(cleaned)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m worksphere_processor.cli",
        description=(
            "Stream-process WorkSphere task-activity CSV or JSONL exports "
            "with bounded memory."
        ),
    )
    parser.add_argument(
        "--input",
        "-i",
        required=True,
        type=Path,
        help="Path to the input CSV or JSONL file.",
    )
    parser.add_argument(
        "--format",
        "-f",
        choices=("csv", "jsonl"),
        default="csv",
        help="Input file format ('csv' or 'jsonl'). Defaults to 'csv'.",
    )
    parser.add_argument(
        "--output-json",
        type=Path,
        default=None,
        help="Optional path to write the JSON processing report.",
    )
    parser.add_argument(
        "--output-csv",
        type=Path,
        default=None,
        help="Optional path to write the CSV processing report.",
    )
    parser.add_argument(
        "--reference-time",
        type=str,
        default=None,
        help="Optional ISO-8601 reference timestamp (UTC) for overdue calculations.",
    )
    parser.add_argument(
        "--org-id",
        type=str,
        default=None,
        help="Optional organization_id filter for strict single-tenant export processing.",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    input_path: Path = args.input
    if not input_path.is_file():
        print(f"Error: input file not found: {input_path}", file=sys.stderr)
        return 2

    try:
        reference_time = _parse_reference_time(args.reference_time)
    except ValueError as exc:
        print(f"Error: invalid --reference-time value: {exc}", file=sys.stderr)
        return 2

    report = process_stream_to_report(
        input_path,
        file_format=args.format,
        reference_time=reference_time,
        organization_filter=args.org_id,
    )

    if args.output_json is not None:
        write_report_json(report, args.output_json)
    if args.output_csv is not None:
        write_report_csv(report, args.output_csv)

    if args.output_json is None and args.output_csv is None:
        write_report_json(report, sys.stdout)

    print(
        (
            f"Processed {report.stats.total_rows} rows "
            f"(valid={report.stats.valid_rows}, malformed={report.stats.malformed_rows}, "
            f"orgs={len(report.organization_metrics)}, "
            f"assignees={len(report.assignee_metrics)}, "
            f"overdue={len(report.overdue_items)})"
        ),
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
