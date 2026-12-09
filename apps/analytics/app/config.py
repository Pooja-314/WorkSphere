"""Environment-backed configuration with fail-closed production secret enforcement."""

from __future__ import annotations

import os
from dataclasses import dataclass

# Non-secret dev-only default; load_settings() rejects this value when NODE_ENV=production.
DEV_DEFAULT_SERVICE_TOKEN = "dev-local-analytics-service-token-change-in-prod"  # noqa: S105
VALID_LOG_LEVELS = frozenset({"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"})


@dataclass(frozen=True, slots=True)
class AnalyticsSettings:
    """Immutable runtime settings for the analytics microservice."""

    node_env: str
    port: int
    log_level: str
    service_token: str
    service_name: str = "worksphere-analytics"
    service_version: str = "0.1.0"

    @property
    def is_production(self) -> bool:
        return self.node_env.lower() == "production"


def load_settings(env: dict[str, str] | None = None) -> AnalyticsSettings:
    """Load and validate service settings from environment variables.

    Fails closed (raises RuntimeError) if ANALYTICS_SERVICE_TOKEN is missing or
    blank when NODE_ENV=production. Uses an explicit non-production default in
    development/test environments.
    """
    source = env if env is not None else os.environ
    node_env = (source.get("NODE_ENV") or "development").strip().lower()

    raw_port = (source.get("PORT") or "8000").strip()
    try:
        port = int(raw_port)
        if not (1 <= port <= 65535):
            raise ValueError("PORT out of range")
    except ValueError as exc:
        raise RuntimeError(f"Invalid PORT configuration: {raw_port!r}") from exc

    log_level = (source.get("LOG_LEVEL") or "INFO").strip().upper()
    if log_level not in VALID_LOG_LEVELS:
        log_level = "INFO"

    token = (source.get("ANALYTICS_SERVICE_TOKEN") or "").strip()
    if node_env == "production":
        if not token or token == DEV_DEFAULT_SERVICE_TOKEN:
            raise RuntimeError(
                "ANALYTICS_SERVICE_TOKEN must be explicitly configured in production."
            )
    elif not token:
        token = DEV_DEFAULT_SERVICE_TOKEN

    return AnalyticsSettings(
        node_env=node_env,
        port=port,
        log_level=log_level,
        service_token=token,
    )
