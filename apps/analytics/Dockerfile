# syntax=docker/dockerfile:1.7
# =============================================================================
# WorkSphere Analytics (FastAPI) — Multi-Stage Production Dockerfile
# Build context: repository root (.)
# =============================================================================

# --- Stage 1: Build Virtual Environment & Install Packages ---
FROM python:3.12-slim AS builder

WORKDIR /build

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

COPY packages/python-processor /build/packages/python-processor
COPY apps/analytics /build/apps/analytics

RUN pip install --no-cache-dir --upgrade pip \
  && pip install --no-cache-dir /build/packages/python-processor /build/apps/analytics

# --- Stage 2: Minimal Non-Root Runtime ---
FROM python:3.12-slim AS runner

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH" \
    ANALYTICS_PORT=8000 \
    ANALYTICS_LOG_LEVEL=INFO

RUN groupadd --system --gid 1001 worksphere \
  && useradd --system --uid 1001 --gid worksphere --create-home worksphere

COPY --from=builder --chown=worksphere:worksphere /opt/venv /opt/venv
COPY --from=builder --chown=worksphere:worksphere /build/apps/analytics/app /app/app

USER worksphere

EXPOSE 8000

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=3)" || exit 1

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers"]
