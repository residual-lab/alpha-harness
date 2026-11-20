"""Checking for a new version and handing the install to the launcher."""

import asyncio
import signal
from typing import Any

import structlog
from fastapi import APIRouter, BackgroundTasks, Request

from .. import updates
from ..schemas import Out
from .deps import refuse

log = structlog.get_logger(__name__)

router = APIRouter(prefix="/api/update", tags=["update"])

GOODBYE_SECONDS = 0.5


class UpdateStatus(Out):
    current: str
    is_release: bool
    latest: str | None
    available: bool
    can_install: bool
    pending: str | None
    notes: str
    url: str
    published_at: str | None
    problem: str | None
    checked_at: str | None
    launcher: str | None
    launcher_file: str
    launcher_outdated: bool
    releases_url: str


class UpdateStarted(Out):
    version: str
    restarting: bool


@router.get("")
async def status(refresh: bool = False) -> UpdateStatus:
    """Whether a newer release is out. GitHub is asked only as often as Settings allow."""
    release, problem = await updates.latest(force=refresh)
    running = updates.current()
    problem = updates.last_failure() or problem
    return UpdateStatus(
        current=running,
        is_release=updates.is_release(),
        latest=release.version if release else None,
        available=bool(
            release and updates.is_release() and updates.is_newer(release.version, running)
        ),
        can_install=updates.launcher_home() is not None,
        pending=updates.pending(),
        launcher=updates.launcher_version(),
        launcher_file=updates.LAUNCHER_FILE,
        launcher_outdated=updates.launcher_outdated(),
        releases_url=updates.RELEASES_PAGE,
        notes=release.notes if release else "",
        url=release.url if release else "",
        published_at=release.published_at if release else None,
        problem=problem,
        checked_at=updates.checked_at(),
    )


@router.post("")
async def apply(request: Request, background: BackgroundTasks) -> UpdateStarted:
    """Ask the launcher to install the newest release, then close the app so it can.

    The request file is written before anything else, so an app that then fails to close
    still gets updated the next time it is started — see :mod:`alpha_harness.updates`.
    """
    release, problem = await updates.latest()
    if release is None:
        raise refuse(503, "update_unavailable", problem or "No release could be read.")
    if not updates.is_newer(release.version, updates.current()):
        raise refuse(409, "already_current", f"Already running {updates.current()}.")
    try:
        updates.request(
            release.version, wheel_url=release.wheel_url, wheel_digest=release.wheel_digest
        )
    except RuntimeError as exc:
        raise refuse(409, "no_launcher", str(exc)) from exc

    background.add_task(stop_server, getattr(request.app.state, "server", None))
    return UpdateStarted(version=release.version, restarting=True)


async def stop_server(server: Any) -> None:
    """Close the app once this response has been flushed to the socket.

    A background task runs after the body is written, so there is no race with the browser
    and no arbitrary delay to tune. ``should_exit`` is uvicorn's own graceful path: it
    unwinds the lifespan, which is what closes DuckDB and SQLite.

    Without a server handle — ``uvicorn --reload`` in development — SIGINT reaches the same
    handler. Stopping the loop outright would skip the lifespan and leave both stores open,
    so that is deliberately not a fallback here.

    Shared with ``POST /api/quit``, which the launcher's notification-area Quit calls: an
    update and a quit differ only in whether anything starts afterwards.
    """
    if server is not None:
        server.should_exit = True
        return
    log.warning("update.no_server_handle")
    asyncio.get_running_loop().call_later(GOODBYE_SECONDS, signal.raise_signal, signal.SIGINT)
