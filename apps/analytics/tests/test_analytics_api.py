"""Comprehensive API & security tests for WorkSphere FastAPI Analytics Service (A06)."""

from __future__ import annotations

from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app.config import AnalyticsSettings, load_settings
from app.main import create_app

TEST_TOKEN = "test-analytics-service-secret-token-9f8e7d6c"  # noqa: S105
AUTH_HEADERS = {"Authorization": f"Bearer {TEST_TOKEN}"}
ALT_AUTH_HEADERS = {"X-Service-Token": TEST_TOKEN}


@pytest.fixture()
def client() -> TestClient:
    settings = AnalyticsSettings(
        node_env="test",
        port=8000,
        log_level="WARNING",
        service_token=TEST_TOKEN,
    )
    app = create_app(settings=settings)
    return TestClient(app)


def test_health_and_ready_endpoints(client: TestClient) -> None:
    health_resp = client.get("/health", headers={"X-Request-ID": "req-health-123"})
    assert health_resp.status_code == 200
    assert health_resp.headers["X-Request-ID"] == "req-health-123"
    assert health_resp.json()["status"] == "ok"
    assert health_resp.json()["service"] == "worksphere-analytics"

    ready_resp = client.get("/ready")
    assert ready_resp.status_code == 200
    assert ready_resp.json()["status"] == "ready"
    assert "X-Request-ID" in ready_resp.headers


def test_production_config_fails_closed_without_token() -> None:
    with pytest.raises(RuntimeError, match="ANALYTICS_SERVICE_TOKEN"):
        load_settings({"NODE_ENV": "production"})

    # Valid production config succeeds
    cfg = load_settings(
        {
            "NODE_ENV": "production",
            "ANALYTICS_SERVICE_TOKEN": "prod-strong-random-token-value",
            "PORT": "8080",
            "LOG_LEVEL": "INFO",
        }
    )
    assert cfg.is_production is True
    assert cfg.port == 8080


@pytest.mark.parametrize(
    "endpoint,payload",
    [
        (
            "/api/v1/analytics/project-health",
            {"organization_id": str(uuid4()), "project_id": str(uuid4()), "tasks": []},
        ),
        (
            "/api/v1/analytics/workload",
            {"organization_id": str(uuid4()), "tasks": []},
        ),
        (
            "/api/v1/analytics/cycle-time",
            {"organization_id": str(uuid4()), "tasks": []},
        ),
        (
            "/api/v1/analytics/delivery-summary",
            {"organization_id": str(uuid4()), "tasks": []},
        ),
    ],
)
def test_auth_rejection_on_missing_or_invalid_token(
    client: TestClient,
    endpoint: str,
    payload: dict,
) -> None:
    # Missing token
    resp_missing = client.post(endpoint, json=payload)
    assert resp_missing.status_code == 401
    assert TEST_TOKEN not in resp_missing.text

    # Wrong Bearer token
    resp_wrong = client.post(
        endpoint,
        json=payload,
        headers={"Authorization": "Bearer wrong-token"},
    )
    assert resp_wrong.status_code == 401
    assert TEST_TOKEN not in resp_wrong.text

    # Wrong X-Service-Token
    resp_wrong_alt = client.post(
        endpoint,
        json=payload,
        headers={"X-Service-Token": "wrong-token"},
    )
    assert resp_wrong_alt.status_code == 401

    # Valid X-Service-Token succeeds
    resp_ok_alt = client.post(endpoint, json=payload, headers=ALT_AUTH_HEADERS)
    assert resp_ok_alt.status_code == 200


def test_project_health_success_and_risk_classification(client: TestClient) -> None:
    org_id = str(uuid4())
    project_id = str(uuid4())
    payload = {
        "organization_id": org_id,
        "project_id": project_id,
        "reference_time": "2026-03-10T12:00:00Z",
        "tasks": [
            {
                "task_id": str(uuid4()),
                "project_id": project_id,
                "status": "DONE",
                "priority": "MEDIUM",
                "created_at": "2026-03-01T08:00:00Z",
                "completed_at": "2026-03-02T08:00:00Z",
                "due_at": "2026-03-05T08:00:00Z",
            },
            {
                "task_id": str(uuid4()),
                "project_id": project_id,
                "status": "BLOCKED",
                "priority": "URGENT",
                "created_at": "2026-03-02T08:00:00Z",
                "due_at": "2026-03-05T08:00:00Z",
            },
            {
                "task_id": str(uuid4()),
                "project_id": project_id,
                "status": "IN_PROGRESS",
                "priority": "HIGH",
                "created_at": "2026-03-03T08:00:00Z",
                "due_at": "2026-03-06T08:00:00Z",
            },
        ],
    }

    resp = client.post("/api/v1/analytics/project-health", json=payload, headers=AUTH_HEADERS)
    assert resp.status_code == 200
    body = resp.json()
    assert body["organization_id"] == org_id
    assert body["project_id"] == project_id
    assert body["total_tasks"] == 3
    assert body["completed_tasks"] == 1
    assert body["open_tasks"] == 2
    assert body["blocked_tasks"] == 1
    assert body["overdue_tasks"] == 2
    assert body["risk_level"] == "CRITICAL"
    assert body["health_score"] < 50.0
    assert len(body["risk_factors"]) >= 2


def test_workload_distribution_and_overload_detection(client: TestClient) -> None:
    org_id = str(uuid4())
    alice = str(uuid4())
    bob = str(uuid4())

    tasks = [
        {
            "task_id": str(uuid4()),
            "assignee_id": alice,
            "status": "IN_PROGRESS",
            "priority": "HIGH",
            "created_at": "2026-03-01T08:00:00Z",
            "estimated_hours": 16.0,
        },
        {
            "task_id": str(uuid4()),
            "assignee_id": alice,
            "status": "TODO",
            "priority": "URGENT",
            "created_at": "2026-03-02T08:00:00Z",
            "estimated_hours": 16.0,
        },
        {
            "task_id": str(uuid4()),
            "assignee_id": alice,
            "status": "BLOCKED",
            "priority": "MEDIUM",
            "created_at": "2026-03-03T08:00:00Z",
            "estimated_hours": 12.0,
        },
        {
            "task_id": str(uuid4()),
            "assignee_id": bob,
            "status": "IN_PROGRESS",
            "priority": "LOW",
            "created_at": "2026-03-03T08:00:00Z",
            "estimated_hours": 6.0,
        },
        {
            "task_id": str(uuid4()),
            "assignee_id": None,
            "status": "TODO",
            "priority": "MEDIUM",
            "created_at": "2026-03-04T08:00:00Z",
            "estimated_hours": 4.0,
        },
        # Done task should be excluded from open workload
        {
            "task_id": str(uuid4()),
            "assignee_id": bob,
            "status": "DONE",
            "priority": "MEDIUM",
            "created_at": "2026-03-01T08:00:00Z",
            "completed_at": "2026-03-02T08:00:00Z",
            "estimated_hours": 20.0,
        },
    ]

    resp = client.post(
        "/api/v1/analytics/workload",
        json={
            "organization_id": org_id,
            "overload_task_threshold": 5,
            "overload_hours_threshold": 40.0,
            "tasks": tasks,
        },
        headers=AUTH_HEADERS,
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["total_open_tasks"] == 5
    assert body["unassigned_open_tasks"] == 1
    assert body["overloaded_assignee_count"] == 1
    assert len(body["assignees"]) == 2
    assert body["assignees"][0]["assignee_id"] == alice
    assert body["assignees"][0]["overloaded"] is True
    assert body["assignees"][0]["estimated_hours"] == 44.0
    assert body["assignees"][1]["assignee_id"] == bob
    assert body["assignees"][1]["overloaded"] is False


def test_cycle_time_percentiles_and_priority_breakdown(client: TestClient) -> None:
    org_id = str(uuid4())
    # Completed durations: 4h, 8h, 12h, 24h, 48h
    tasks = [
        {
            "task_id": str(uuid4()),
            "status": "DONE",
            "priority": "URGENT",
            "created_at": "2026-03-01T00:00:00Z",
            "completed_at": "2026-03-01T04:00:00Z",
        },
        {
            "task_id": str(uuid4()),
            "status": "DONE",
            "priority": "HIGH",
            "created_at": "2026-03-01T00:00:00Z",
            "completed_at": "2026-03-01T08:00:00Z",
        },
        {
            "task_id": str(uuid4()),
            "status": "DONE",
            "priority": "HIGH",
            "created_at": "2026-03-01T00:00:00Z",
            "completed_at": "2026-03-01T12:00:00Z",
        },
        {
            "task_id": str(uuid4()),
            "status": "DONE",
            "priority": "MEDIUM",
            "created_at": "2026-03-01T00:00:00Z",
            "completed_at": "2026-03-02T00:00:00Z",
        },
        {
            "task_id": str(uuid4()),
            "status": "DONE",
            "priority": "LOW",
            "created_at": "2026-03-01T00:00:00Z",
            "completed_at": "2026-03-03T00:00:00Z",
        },
        # Open task ignored for cycle time
        {
            "task_id": str(uuid4()),
            "status": "IN_PROGRESS",
            "priority": "MEDIUM",
            "created_at": "2026-03-01T00:00:00Z",
        },
    ]

    resp = client.post(
        "/api/v1/analytics/cycle-time",
        json={"organization_id": org_id, "tasks": tasks},
        headers=AUTH_HEADERS,
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["completed_count"] == 5
    assert body["mean_hours"] == 19.2
    assert body["p50_hours"] == 12.0
    assert body["p90_hours"] == 38.4
    assert body["min_hours"] == 4.0
    assert body["max_hours"] == 48.0
    assert len(body["by_priority"]) == 4


def test_delivery_summary_velocity_and_overdue_rate(client: TestClient) -> None:
    org_id = str(uuid4())
    project_id = str(uuid4())
    payload = {
        "organization_id": org_id,
        "window_days": 10,
        "reference_time": "2026-03-10T12:00:00Z",
        "tasks": [
            {
                "task_id": str(uuid4()),
                "project_id": project_id,
                "status": "DONE",
                "priority": "HIGH",
                "created_at": "2026-03-01T00:00:00Z",
                "completed_at": "2026-03-02T00:00:00Z",
                "due_at": "2026-03-03T00:00:00Z",
            },
            {
                "task_id": str(uuid4()),
                "project_id": project_id,
                "status": "DONE",
                "priority": "MEDIUM",
                "created_at": "2026-03-02T00:00:00Z",
                "completed_at": "2026-03-05T00:00:00Z",
                "due_at": "2026-03-04T00:00:00Z",
            },
            {
                "task_id": str(uuid4()),
                "project_id": project_id,
                "status": "IN_PROGRESS",
                "priority": "HIGH",
                "created_at": "2026-03-03T00:00:00Z",
                "due_at": "2026-03-08T00:00:00Z",
            },
            {
                "task_id": str(uuid4()),
                "project_id": project_id,
                "status": "TODO",
                "priority": "LOW",
                "created_at": "2026-03-09T00:00:00Z",
                "due_at": "2026-03-15T00:00:00Z",
            },
        ],
    }

    resp = client.post(
        "/api/v1/analytics/delivery-summary",
        json=payload,
        headers=AUTH_HEADERS,
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["total_tasks"] == 4
    assert body["completed_tasks"] == 2
    assert body["completed_in_window"] == 2
    assert body["velocity_per_day"] == 0.2
    assert body["completion_rate"] == 0.5
    assert body["overdue_count"] == 1
    assert body["overdue_rate"] == 0.5
    assert body["on_time_delivery_rate"] == 0.5
    assert body["avg_cycle_time_hours"] == 48.0
    assert body["status_breakdown"] == {"DONE": 2, "IN_PROGRESS": 1, "TODO": 1}


def test_empty_boundary_payloads(client: TestClient) -> None:
    org_id = str(uuid4())
    project_id = str(uuid4())

    r1 = client.post(
        "/api/v1/analytics/project-health",
        json={"organization_id": org_id, "project_id": project_id, "tasks": []},
        headers=AUTH_HEADERS,
    )
    assert r1.status_code == 200
    assert r1.json()["health_score"] == 100.0
    assert r1.json()["risk_level"] == "HEALTHY"

    r2 = client.post(
        "/api/v1/analytics/workload",
        json={"organization_id": org_id, "tasks": []},
        headers=AUTH_HEADERS,
    )
    assert r2.status_code == 200
    assert r2.json()["total_open_tasks"] == 0
    assert r2.json()["assignees"] == []

    r3 = client.post(
        "/api/v1/analytics/cycle-time",
        json={"organization_id": org_id, "tasks": []},
        headers=AUTH_HEADERS,
    )
    assert r3.status_code == 200
    assert r3.json()["completed_count"] == 0
    assert r3.json()["p50_hours"] is None

    r4 = client.post(
        "/api/v1/analytics/delivery-summary",
        json={"organization_id": org_id, "tasks": []},
        headers=AUTH_HEADERS,
    )
    assert r4.status_code == 200
    assert r4.json()["total_tasks"] == 0
    assert r4.json()["velocity_per_day"] == 0.0


def test_invalid_payload_validation_returns_422(client: TestClient) -> None:
    # Invalid UUID for organization_id
    resp_bad_uuid = client.post(
        "/api/v1/analytics/workload",
        json={"organization_id": "not-a-uuid", "tasks": []},
        headers=AUTH_HEADERS,
    )
    assert resp_bad_uuid.status_code == 422

    # Extra unexpected field rejected by extra="forbid"
    resp_extra = client.post(
        "/api/v1/analytics/workload",
        json={"organization_id": str(uuid4()), "tasks": [], "unexpected_field": True},
        headers=AUTH_HEADERS,
    )
    assert resp_extra.status_code == 422

    # Invalid task status enum
    resp_bad_status = client.post(
        "/api/v1/analytics/cycle-time",
        json={
            "organization_id": str(uuid4()),
            "tasks": [
                {
                    "task_id": str(uuid4()),
                    "status": "UNKNOWN_STATUS",
                    "created_at": "2026-03-01T00:00:00Z",
                }
            ],
        },
        headers=AUTH_HEADERS,
    )
    assert resp_bad_status.status_code == 422


def test_openapi_schema_verification(client: TestClient) -> None:
    resp = client.get("/openapi.json")
    assert resp.status_code == 200
    schema = resp.json()
    assert schema["info"]["title"] == "WorkSphere Analytics Service"
    paths = set(schema["paths"].keys())
    expected_paths = {
        "/health",
        "/ready",
        "/metrics",
        "/api/v1/analytics/project-health",
        "/api/v1/analytics/workload",
        "/api/v1/analytics/cycle-time",
        "/api/v1/analytics/delivery-summary",
    }
    assert expected_paths.issubset(paths)


def test_metrics_endpoint_requires_auth_and_returns_bounded_shape(client: TestClient) -> None:
    # Unauthenticated external request must be rejected with 401
    unauth_resp = client.get("/metrics")
    assert unauth_resp.status_code == 401
    assert TEST_TOKEN not in unauth_resp.text

    # Invalid X-Service-Token must be rejected with 401
    wrong_resp = client.get("/metrics", headers={"X-Service-Token": "invalid-token"})
    assert wrong_resp.status_code == 401
    assert TEST_TOKEN not in wrong_resp.text

    # Record a successful request first
    health_resp = client.get("/health")
    assert health_resp.status_code == 200

    # Valid X-Service-Token succeeds with operational metrics shape and zero secret leakage
    metrics_resp = client.get("/metrics", headers=ALT_AUTH_HEADERS)
    assert metrics_resp.status_code == 200
    body = metrics_resp.json()
    assert body["service"] == "worksphere-analytics"
    assert isinstance(body["uptime_seconds"], (int, float))
    assert body["uptime_seconds"] >= 0
    assert isinstance(body["started_at"], str)

    http_metrics = body["http"]
    assert isinstance(http_metrics["requests_total"], int)
    assert http_metrics["requests_total"] >= 3
    assert set(http_metrics["status_classes"].keys()) == {"2xx", "3xx", "4xx", "5xx"}
    assert http_metrics["status_classes"]["2xx"] >= 1
    assert http_metrics["status_classes"]["4xx"] >= 2

    latency = http_metrics["latency_ms"]
    assert latency["count"] >= 3
    assert isinstance(latency["avg"], (int, float))
    assert isinstance(latency["max"], (int, float))
    assert latency["max"] >= latency["avg"] >= 0

    serialized = metrics_resp.text.lower()
    assert TEST_TOKEN.lower() not in serialized
    sensitive_keys = (
        "password",
        "secret",
        "token",
        "authorization",
        "database",
        "organization_id",
    )
    for sensitive in sensitive_keys:
        assert sensitive not in serialized
