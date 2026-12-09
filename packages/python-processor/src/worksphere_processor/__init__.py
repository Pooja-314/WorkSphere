"""WorkSphere streaming task-activity processor (A05)."""

from worksphere_processor.metrics import (
    StreamingMetricsAggregator,
    aggregate_records,
    process_stream_to_report,
)
from worksphere_processor.models import (
    OverdueWorkItem,
    ProcessingReport,
    ProcessingStats,
    ProductivityMetrics,
    RowError,
    TaskActivityRecord,
)
from worksphere_processor.reader import (
    StreamErrorCollector,
    iter_csv_records,
    iter_jsonl_records,
    iter_records,
)
from worksphere_processor.writer import write_report_csv, write_report_json

__all__ = [
    "OverdueWorkItem",
    "ProcessingReport",
    "ProcessingStats",
    "ProductivityMetrics",
    "RowError",
    "StreamErrorCollector",
    "StreamingMetricsAggregator",
    "TaskActivityRecord",
    "aggregate_records",
    "iter_csv_records",
    "iter_jsonl_records",
    "iter_records",
    "process_stream_to_report",
    "write_report_csv",
    "write_report_json",
]
