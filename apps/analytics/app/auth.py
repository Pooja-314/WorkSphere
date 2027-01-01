"""Constant-time service-to-service authentication dependency."""

from __future__ import annotations

import hmac
from typing import Annotated

from fastapi import Depends, Header, HTTPException, Request, status

from app.config import AnalyticsSettings


def get_settings(request: Request) -> AnalyticsSettings:
    """Retrieve runtime settings stored on the FastAPI app state."""
    return request.app.state.settings


def _extract_presented_token(
    authorization: str | None,
    x_service_token: str | None,
) -> str | None:
    if authorization:
        scheme, _, credentials = authorization.partition(" ")
        if scheme.lower() == "bearer" and credentials.strip():
            return credentials.strip()
    if x_service_token and x_service_token.strip():
        return x_service_token.strip()
    return None


def verify_service_token(
    settings: Annotated[AnalyticsSettings, Depends(get_settings)],
    authorization: Annotated[str | None, Header(alias="Authorization")] = None,
    x_service_token: Annotated[str | None, Header(alias="X-Service-Token")] = None,
) -> str:
    """Validate Bearer or X-Service-Token using constant-time comparison.

    Rejects missing or invalid credentials with HTTP 401 and never leaks
    expected token values or internal details.
    """
    presented = _extract_presented_token(authorization, x_service_token)
    if not presented:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing service authentication credentials.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    expected = settings.service_token
    if not hmac.compare_digest(presented.encode("utf-8"), expected.encode("utf-8")):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid service authentication credentials.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    return "service-authenticated"
