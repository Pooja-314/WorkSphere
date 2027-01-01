# Assessment 05 — Advanced Python Streaming Processor (`packages/python-processor`)

## 1. Overview

`packages/python-processor` (`worksphere-processor`) is a reusable Python 3.11+ package that processes large WorkSphere task-activity exports (CSV and JSONL) in a **single-pass, memory-bounded stream**. It validates every row with Pydantic v2, computes per-organization and per-assignee productivity metrics, identifies open overdue work items with strict multi-tenant isolation, and emits structured JSON and CSV reports.

---

## 2. Architecture & Module Layout

| Module                 | Path                                                                                                           | Responsibility                                                                                                                                                                           |
| ---------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Package metadata       | `packages/python-processor/pyproject.toml`                                                                     | PEP 621 setuptools build config (`python >=3.11`, `pydantic>=2.6`, `pytest` dev extra, CLI console script).                                                                              |
| Domain models          | `packages/python-processor/src/worksphere_processor/models.py`                                                 | Pydantic v2 models (`TaskActivityRecord`, `ProductivityMetrics`, `OverdueWorkItem`, `RowError`, `ProcessingStats`, `ProcessingReport`) with UTC datetime normalization and status enums. |
| Streaming readers      | `packages/python-processor/src/worksphere_processor/reader.py`                                                 | Generator-based `iter_csv_records`, `iter_jsonl_records`, and `iter_records` yielding one validated `TaskActivityRecord` at a time, plus bounded `StreamErrorCollector`.                 |
| Single-pass aggregator | `packages/python-processor/src/worksphere_processor/metrics.py`                                                | `StreamingMetricsAggregator` computing org-level & assignee-level metrics and tracking currently-open overdue tasks keyed by `(organization_id, task_id)`.                               |
| Streaming writers      | `packages/python-processor/src/worksphere_processor/writer.py`                                                 | `write_report_json` (incremental `JSONEncoder.iterencode`) and `write_report_csv` (row-by-row `csv.DictWriter`).                                                                         |
| CLI entrypoint         | `packages/python-processor/src/worksphere_processor/cli.py`                                                    | `python -m worksphere_processor.cli` supporting `--input`, `--format (csv                                                                                                                | jsonl)`, `--output-json`, `--output-csv`, `--reference-time`, and `--org-id`. |
| Memory benchmark       | `packages/python-processor/src/worksphere_processor/benchmark.py`                                              | Generates 50,000 synthetic task-activity CSV rows to a temporary directory and profiles streaming execution with `tracemalloc`.                                                          |
| Sample & tests         | `packages/python-processor/samples/sample_activities.csv`, `packages/python-processor/tests/test_processor.py` | Representative multi-tenant export sample and 8 automated pytest suites.                                                                                                                 |

---

## 3. Streaming Memory Model & Multi-Tenant Isolation

1. **Zero full-dataset buffering:**
   - `iter_csv_records` wraps `csv.DictReader` over an open file handle and `yield`s one `TaskActivityRecord` per row.
   - `iter_jsonl_records` iterates line-by-line over the file handle, decodes one JSON object, validates it, and `yield`s it immediately.
2. **Bounded error collection:**
   - Malformed JSON, extra CSV columns, missing required fields, or invalid timestamps never crash the stream.
   - `StreamErrorCollector` increments integer counters (`total_rows`, `valid_rows`, `malformed_rows`) and caps retained `sample_errors` at `max_sample_errors=50` (with 200-char raw previews), preventing unbounded memory growth even on heavily corrupted inputs.
3. **O(orgs + assignees + open tasks) aggregation:**
   - Productivity metrics accumulate in lightweight `@dataclass(slots=True)` `_MetricBucket` counters (`tasks_created`, `tasks_completed`, `cycle_time_sum_hours`, `cycle_time_count`, `status_transition_counts`).
   - Open task creation timestamps and overdue entries are keyed strictly by `(organization_id, task_id)` so identical task IDs across tenants can never collide, and are **evicted immediately** when a task transitions to a terminal status (`DONE` or `CANCELLED`).
   - Optional `organization_filter` (`--org-id`) enforces single-tenant projection during streaming.

---

## 4. Setup & Usage

```bash
# Create virtual environment and install package in editable mode
python -m venv packages/python-processor/.venv
packages/python-processor/.venv/Scripts/python.exe -m pip install -e "packages/python-processor[dev]"

# Run CLI on sample CSV export
packages/python-processor/.venv/Scripts/python.exe -m worksphere_processor.cli \
  --input packages/python-processor/samples/sample_activities.csv \
  --format csv \
  --reference-time 2026-03-05T12:00:00Z \
  --output-json report.json \
  --output-csv report.csv

# Run reproducible 50,000-row streaming benchmark
packages/python-processor/.venv/Scripts/python.exe -m worksphere_processor.benchmark --rows 50000
```

---

## 5. Verification & Benchmark Evidence

### Automated Test Suite (`pytest -v packages/python-processor/tests`)

- **Result:** `8 passed in 9.43s` (Python 3.13.1, pytest 9.2.0)
- **Covered scenarios:**
  - `test_csv_streaming_and_metrics_accuracy`
  - `test_jsonl_streaming_with_malformed_rows`
  - `test_csv_malformed_rows_do_not_crash_stream`
  - `test_empty_csv_and_jsonl_inputs`
  - `test_multi_tenant_isolation_same_task_id_across_orgs`
  - `test_writers_and_cli_outputs`
  - `test_streaming_writer_to_text_streams`
  - `test_bounded_memory_streaming_benchmark`

### 50,000-Row `tracemalloc` Streaming Benchmark

Executed via `python -m worksphere_processor.benchmark --rows 50000`:

```json
{
  "rows_generated": 50000,
  "file_size_bytes": 8152152,
  "valid_rows": 50000,
  "malformed_rows": 0,
  "organizations": 5,
  "assignees": 50,
  "overdue_items": 252,
  "elapsed_seconds": 8.8921,
  "rows_per_second": 5622.94,
  "peak_memory_bytes": 1356305,
  "peak_memory_mib": 1.293,
  "current_memory_bytes": 1253513
}
```

Peak traced Python heap memory was **1.293 MiB** while streaming an **8.15 MB** (50,000-row) CSV file at **5,622.94 rows/sec**, confirming constant/bounded-memory streaming behavior.
