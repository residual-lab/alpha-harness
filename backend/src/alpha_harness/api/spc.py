"""SPC entries: Systematic Predictions Challenge prompts, ready to paste into BRAIN.

Research scripts write one JSON file per entry under ``<data dir>/spc/entries``. The harness only
shows them; it never submits one, because BRAIN cannot edit a prompt's text once it has it.
"""

import json
from datetime import UTC, datetime
from pathlib import Path

import structlog
from fastapi import APIRouter
from pydantic import ValidationError

from ..schemas import Out
from .deps import State, refuse

router = APIRouter(prefix="/api/spc", tags=["spc"])
log = structlog.get_logger(__name__)


class SpcEntrySummary(Out):
    slug: str
    name: str
    model: str
    model_version: str
    frequency: str
    weight: float
    instruments: int
    characters: int
    updated_at: datetime


class SpcEntry(SpcEntrySummary):
    prompt: str
    sample_output: str


class SpcEntries(Out):
    entries: list[SpcEntrySummary]
    folder: str


def _folder(state: State) -> Path:
    return state.settings.data_dir / "spc" / "entries"


def _read(path: Path) -> SpcEntry | None:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        changed = datetime.fromtimestamp(path.stat().st_mtime, UTC)
        return SpcEntry.model_validate({**raw, "slug": path.stem, "updated_at": changed})
    except (OSError, ValueError, ValidationError) as error:
        log.warning("spc_entry_unreadable", path=str(path), error=str(error))
        return None


@router.get("/entries")
async def entries(state: State) -> SpcEntries:
    folder = _folder(state)
    found = [entry for path in sorted(folder.glob("*.json")) if (entry := _read(path))]
    found.sort(key=lambda e: e.updated_at, reverse=True)
    summaries = [
        SpcEntrySummary.model_validate(e.model_dump(exclude={"prompt", "sample_output"}))
        for e in found
    ]
    return SpcEntries(entries=summaries, folder=str(folder))


@router.get("/entries/{slug}")
async def entry(slug: str, state: State) -> SpcEntry:
    folder = _folder(state)
    path = folder / f"{slug}.json"
    # The slug becomes a file name, so one that walks out of the folder is simply not found.
    if path.parent != folder or not path.is_file():
        raise refuse(404, "no_entry", f"No SPC entry named {slug}.")
    found = _read(path)
    if found is None:
        raise refuse(422, "unreadable_entry", f"The SPC entry {slug} could not be read.")
    return found
