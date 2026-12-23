"""Is a newer release out, and asking the launcher to install it.

The app never upgrades itself in place. On Windows a running process keeps its extension
modules open, so an install that touches ``duckdb`` or ``numpy`` fails part-way and leaves a
broken tree behind. The launcher supervises the app instead, on Windows, macOS and Linux alike:
Update writes the wanted version to a file, the app exits, the launcher installs that version
with ``uv`` and starts the app again.

The file is what matters, not the restart. If the app cannot close itself the request still
sits there, and the next start applies it — so a failed shutdown costs the user one manual
restart rather than the update.

Run without the launcher — a development checkout, or the ``uvx --from`` route in CLAUDE.md —
there is nothing to hand the request to. Updates then report themselves unavailable and say
why, rather than failing at the last step.
"""

import asyncio
import contextlib
import json
import os
import platform
import random
import re
import sys
import time
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as installed_version
from pathlib import Path
from typing import TYPE_CHECKING, Any

import httpx2
import structlog
from packaging.version import InvalidVersion, Version

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

log = structlog.get_logger(__name__)

PACKAGE = "alpha-harness"
REPOSITORY_VARIABLE = "ALPHA_HARNESS_REPOSITORY"
REPOSITORY = os.environ.get(REPOSITORY_VARIABLE) or "residual-lab/alpha-harness"
_OWNER, _, _NAME = REPOSITORY.partition("/")
LATEST_URL = f"https://{_OWNER.lower()}.github.io/{_NAME}/latest.json"
RELEASES_PAGE = f"https://github.com/{REPOSITORY}/releases/latest"

HOME_VARIABLE = "ALPHA_HARNESS_HOME"
LAUNCHER_VARIABLE = "ALPHA_HARNESS_LAUNCHER"
PID_VARIABLE = "ALPHA_HARNESS_LAUNCHER_PID"
SHELL_VARIABLE = "ALPHA_HARNESS_SHELL"

LAUNCHER_NEEDED = "2026.11.13.1" if sys.platform == "darwin" else "2026.10.21rc1"


def _launcher_asset() -> str:
    """The release download for this machine, named as the release names it."""
    if sys.platform == "win32":
        return "AlphaHarness-windows-x64-setup.exe"
    arm = platform.machine().lower() in ("arm64", "aarch64")
    if sys.platform == "darwin":
        return f"AlphaHarness-macOS-{'arm64' if arm else 'x86_64'}.dmg"
    return "AlphaHarness-linux-amd64.deb"


LAUNCHER_FILE = _launcher_asset()
REQUEST_FILE = "update-request.json"
RELOADING_FILE = "page-reloads.json"
RELOADING_SECONDS = 1800
ERROR_FILE = "update-error.json"
SERVED_FILE = "served.json"
CHECK_FILE = "update-check.json"

check_hours: int = 1
auto_install: bool = True
FORCE_GAP_SECONDS = 60.0
STARTUP_DELAY_SECONDS = (5.0, 30.0)
WATCH_SECONDS = 60.0
CHECK_TIMEOUT = 10.0
NOTES_LIMIT = 4000


@dataclass(frozen=True, slots=True)
class Release:
    version: str
    notes: str
    url: str
    published_at: str | None
    wheel_url: str | None = None
    wheel_digest: str | None = None


_checking = asyncio.Lock()

_cache: tuple[float, str, Release | None, str | None] | None = None
_not_before = time.monotonic() + random.uniform(*STARTUP_DELAY_SECONDS)
_restored = False


def current() -> str:
    """The running version, from the installed distribution's own metadata.

    Releases are dated (``2026.9.21``). The repository itself stays at ``0.0.0.dev0``, which
    the release workflow stamps over — so any version below a real date is a checkout.
    """
    try:
        return installed_version(PACKAGE)
    except PackageNotFoundError:
        return "0.0.0.dev0"


def is_release() -> bool:
    """Whether this is a published build rather than a development tree."""
    parsed = _parse(current())
    return parsed is not None and not parsed.is_devrelease


def launcher_version() -> str | None:
    """Which launcher started this app, when one did and it says so."""
    return os.environ.get(LAUNCHER_VARIABLE) or None


def launcher_outdated() -> bool:
    """Whether the exe around this app is older than this release needs.

    An exe that does not name itself predates :data:`LAUNCHER_VARIABLE`, so it is older than
    anything that could have set it. An app started without a launcher has none to update.
    """
    if launcher_home() is None:
        return False
    if not os.environ.get(SHELL_VARIABLE):
        return True
    running = launcher_version()
    return running is None or is_newer(LAUNCHER_NEEDED, running)


def launcher_home() -> Path | None:
    """The directory the launcher owns, or ``None`` when the app was started some other way."""
    raw = os.environ.get(HOME_VARIABLE)
    return Path(raw) if raw else None


def _parse(raw: str) -> Version | None:
    try:
        return Version(raw.removeprefix("v"))
    except InvalidVersion:
        return None


def is_newer(candidate: str, running: str) -> bool:
    """Whether ``candidate`` is a release to move to. Anything unreadable is not."""
    new, now = _parse(candidate), _parse(running)
    return new is not None and now is not None and new > now


async def latest(*, force: bool = False) -> tuple[Release | None, str | None]:
    """The newest published release and why it could not be read, each possibly ``None``.

    The last answer, good or failed, holds for :data:`check_hours`; with checks off, GitHub
    is asked only when forced.
    """
    global _restored
    async with _checking:
        if not _restored:
            _restored = True
            _restore()
        if _cache is not None:
            age = time.monotonic() - _cache[0]
            fresh = check_hours == 0 or age < check_hours * 3600
            if (force and age < FORCE_GAP_SECONDS) or (not force and fresh):
                return _cache[2], _cache[3]
        elif not force and check_hours == 0:
            return None, None
        if not force and time.monotonic() < _not_before:
            return (_cache[2], _cache[3]) if _cache is not None else (None, None)

        return await _ask()


def checked_at() -> str | None:
    """When GitHub was last asked, as an ISO time, or ``None`` if it has not been yet."""
    return _cache[1] if _cache is not None else None


async def watch(
    idle: Callable[[], Awaitable[bool]], install: Callable[[Release], Awaitable[None]]
) -> None:
    """Look for a release on the Settings schedule, and install one by itself when allowed.

    An install closes the app, so it waits for a moment nothing is simulating: a restart
    mid-run loses nothing, but it would stall every core for the minute it takes. A version
    whose install already failed is left to the user, or it would be retried forever.
    """
    await asyncio.sleep(max(0.0, _not_before - time.monotonic()))
    while True:
        try:
            release, _ = await latest()
            if (
                release is not None
                and auto_install
                and is_release()
                and is_newer(release.version, current())
                and launcher_home() is not None
                and pending() is None
                and _launcher_json(ERROR_FILE).get("version") != release.version
                and await idle()
            ):
                log.warning("update.auto_install", version=release.version)
                await install(release)
                return
        except Exception:
            log.warning("update.watch_failed", exc_info=True)
        await asyncio.sleep(WATCH_SECONDS)


async def _ask() -> tuple[Release | None, str | None]:
    global _cache
    release: Release | None = None
    problem: str | None = None
    try:
        async with httpx2.AsyncClient(timeout=CHECK_TIMEOUT, follow_redirects=True) as client:
            response = await client.get(
                LATEST_URL, headers={"User-Agent": f"AlphaHarness/{current()}"}
            )
        if response.status_code == 404:
            problem = "No release has been published yet."
        elif response.status_code >= 400:
            problem = f"GitHub answered {response.status_code}."
        else:
            release = _read(response.json())
            if release is None:
                problem = "GitHub's answer did not name a version."
    except httpx2.HTTPError as exc:
        problem = f"Could not reach GitHub: {exc}"
    except ValueError:
        problem = "Something other than GitHub answered, such as a Wi-Fi sign-in page."

    checked = datetime.now(UTC).isoformat(timespec="seconds")
    _cache = (time.monotonic(), checked, release, problem)
    if problem is None:
        _save(checked, release)
    return release, problem


def _save(checked: str, release: Release | None) -> None:
    """Keep an answer for the next start. Only a real one: a failed look is worth retrying
    once the app is started again, which is often how someone fixes their connection."""
    home = launcher_home()
    if home is None:
        return
    body = {"at": time.time(), "checkedAt": checked, "release": release and asdict(release)}
    with contextlib.suppress(OSError):
        (home / CHECK_FILE).write_text(json.dumps(body), encoding="utf-8")


def _restore() -> None:
    """The answer a previous run kept, aged by the time since."""
    global _cache
    body = _launcher_json(CHECK_FILE)
    at, checked, raw = body.get("at"), body.get("checkedAt"), body.get("release")
    age = time.time() - at if isinstance(at, int | float) else -1.0
    if age < 0 or not isinstance(checked, str):
        return
    try:
        release = Release(**raw) if isinstance(raw, dict) else None
    except TypeError:
        return
    _cache = (time.monotonic() - age, checked, release, None)


def _read(body: Any) -> Release | None:
    if not isinstance(body, dict) or body.get("draft") or body.get("prerelease"):
        return None
    tag = body.get("tag_name")
    if not isinstance(tag, str):
        return None
    parsed = _parse(tag)
    if parsed is None or parsed.is_prerelease:
        return None
    wheel_url, wheel_digest = _wheel_of(body.get("assets"))
    return Release(
        version=tag.removeprefix("v"),
        notes=str(body.get("body") or "")[:NOTES_LIMIT],
        url=str(body.get("html_url") or ""),
        published_at=body.get("published_at")
        if isinstance(body.get("published_at"), str)
        else None,
        wheel_url=wheel_url,
        wheel_digest=wheel_digest,
    )


def _wheel_of(assets: Any) -> tuple[str | None, str | None]:
    """The release's own wheel, by extension rather than by a name we guessed, and its digest
    when it is the ``sha256:<hex>`` GitHub publishes."""
    if not isinstance(assets, list):
        return None, None
    for asset in assets:
        if not isinstance(asset, dict):
            continue
        name, url = asset.get("name"), asset.get("browser_download_url")
        if (
            isinstance(name, str)
            and name.startswith("alpha_harness-")
            and name.endswith(".whl")
            and isinstance(url, str)
        ):
            digest = asset.get("digest")
            sound = isinstance(digest, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", digest)
            return url, digest if sound else None
    return None, None


def request(version: str, *, wheel_url: str | None = None, wheel_digest: str | None = None) -> Path:
    """Record the version the launcher should install, and return the file it wrote.

    Raises :class:`RuntimeError` when nothing is supervising this process, because writing a
    request nobody reads would report an update that never happens.
    """
    home = launcher_home()
    if home is None:
        raise RuntimeError(
            "This copy was not started by the Alpha Harness launcher, so it cannot update "
            "itself. Install the new version the same way you installed this one."
        )
    home.mkdir(parents=True, exist_ok=True)
    (home / ERROR_FILE).unlink(missing_ok=True)
    path = home / REQUEST_FILE
    path.write_text(
        json.dumps(
            {
                "version": version,
                "wheelUrl": wheel_url,
                "wheelDigest": wheel_digest,
                "requestedAt": time.time(),
                "from": current(),
            }
        ),
        encoding="utf-8",
    )
    (home / RELOADING_FILE).write_text(json.dumps({"at": time.time()}), encoding="utf-8")
    log.warning("update.requested", version=version, path=str(path))
    return path


def served(port: int) -> None:
    """Tell the launcher this version came up, so a later exit is not taken for a bad update,
    and the port it answers on, which is not 8000 when another program holds that."""
    home = launcher_home()
    if home is None:
        return
    body = {"version": current(), "port": port}
    try:
        (home / SERVED_FILE).write_text(json.dumps(body), encoding="utf-8")
    except OSError:
        log.warning("update.served_unwritten", exc_info=True)


def page_reloads() -> bool:
    """Whether a page left open by the version before this one will reload onto it.

    Taken once: only the start straight after an update is spared from opening a window.
    """
    at = _launcher_json(RELOADING_FILE).get("at")
    home = launcher_home()
    if home is not None:
        (home / RELOADING_FILE).unlink(missing_ok=True)
    return isinstance(at, int | float) and time.time() - at < RELOADING_SECONDS


def _launcher_json(name: str) -> dict[str, Any]:
    """One of the launcher's JSON files, or nothing when it is absent or unreadable."""
    home = launcher_home()
    if home is None:
        return {}
    try:
        body = json.loads((home / name).read_text(encoding="utf-8"))
    except OSError, ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def last_failure() -> str | None:
    """Why the launcher could not install the last requested version, if it could not.

    Without this an install that failed leaves the same Update button on screen and no
    account of why nothing changed.
    """
    body = _launcher_json(ERROR_FILE)
    version, reason = body.get("version"), body.get("error")
    if not isinstance(reason, str):
        return None
    return f"Installing {version} failed: {reason}" if version else f"The update failed: {reason}"


def pending() -> str | None:
    """The version already requested and not yet installed, if any."""
    wanted = _launcher_json(REQUEST_FILE).get("version")
    return wanted if isinstance(wanted, str) else None
