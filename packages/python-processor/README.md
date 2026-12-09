# WorkSphere Streaming Python Processor (`packages/python-processor`)

Reusable Python 3.11+ package for memory-bounded, single-pass streaming processing of large WorkSphere task-activity CSV and JSONL exports (**Assessment 05**).

## Features

- **Constant-memory streaming readers** (`iter_csv_records`, `iter_jsonl_records`) yielding Pydantic v2 `TaskActivityRecord` instances one-by-one without loading datasets into RAM.
- **Malformed-row fault tolerance** via bounded `StreamErrorCollector` (records counts and up to 50 sample errors without aborting the stream).
- **Single-pass streaming aggregator** (`StreamingMetricsAggregator`) computing per-organization and per-assignee productivity metrics (`tasks_created`, `tasks_completed`, `completion_rate`, `avg_cycle_time_hours`, `status_transition_counts`) and open overdue work items with strict multi-tenant `organization_id` isolation.
- **Streaming CSV & JSON report writers** (`write_report_json`, `write_report_csv`).
- **CLI entrypoint** (`python -m worksphere_processor.cli`) and **reproducible 50,000-row `tracemalloc` benchmark** (`python -m worksphere_processor.benchmark`).

## Quick Start

```bash
cd packages/python-processor
python -m pip install -e ".[dev]"
pytest -v
python -m worksphere_processor.cli --input samples/sample_activities.csv --format csv --output-json out/report.json --output-csv out/report.csv
python -m worksphere_processor.benchmark --rows 50000
```
