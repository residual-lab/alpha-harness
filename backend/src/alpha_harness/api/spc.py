"""SPC entries: Systematic Predictions Challenge prompts, their submission to BRAIN, and weights.

Research scripts write one JSON file per entry under ``<data dir>/spc/entries``. An entry is
submitted only when someone asks for that entry by name, because BRAIN cannot edit a prompt's
text once it has it.
"""

import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import structlog
from fastapi import APIRouter
from pydantic import BaseModel, Field, ValidationError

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
    model_family: str | None = None


class SpcSubmissions(Out):
    submissions: list[dict[str, Any]]


class SpcSubmitted(Out):
    submission: dict[str, Any]


SUBMISSION_PAGE = 50
SUBMISSION_PAGES = 4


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


async def _submissions(state: State) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for page in range(SUBMISSION_PAGES):
        body = await state.endpoints.spc_submissions(SUBMISSION_PAGE, page * SUBMISSION_PAGE)
        batch = [r for r in body.get("results") or [] if isinstance(r, dict)]
        rows.extend(batch)
        if len(batch) < SUBMISSION_PAGE:
            break
    return rows


@router.get("/submissions")
async def submissions(state: State) -> SpcSubmissions:
    return SpcSubmissions(submissions=await _submissions(state))


@router.post("/entries/{slug}/submit")
async def submit(slug: str, state: State) -> SpcSubmitted:
    found = await entry(slug, state)
    if not found.model_family:
        raise refuse(422, "no_model_family", f"The SPC entry {slug} names no BRAIN model family.")
    if any(row.get("name") == found.name for row in await _submissions(state)):
        raise refuse(409, "already_submitted", f"BRAIN already has a prompt named {found.name}.")
    body = {
        "name": found.name,
        "prompt": found.prompt,
        "modelFamily": found.model_family,
        "updateFrequency": found.frequency.lower(),
        "weight": found.weight,
        "sampleOutput": found.sample_output,
    }
    log.info("spc_submit", slug=slug, name=found.name, model_family=found.model_family)
    return SpcSubmitted(submission=await state.endpoints.submit_spc(body))


class SpcWeight(BaseModel):
    weight: float = Field(ge=0, le=1, description="0 withdraws the prompt; BRAIN keeps 2 decimals")


@router.patch("/submissions/{submission_id}")
async def set_weight(submission_id: str, body: SpcWeight, state: State) -> SpcSubmitted:
    """Change one prompt's weight on BRAIN. It applies from the prompt's next frequency cycle."""
    # The id lands in BRAIN's URL path, so only ids BRAIN already lists for this account pass.
    if not any(row.get("id") == submission_id for row in await _submissions(state)):
        raise refuse(404, "no_submission", f"BRAIN lists no SPC prompt {submission_id}.")
    weight = round(body.weight, 2)
    log.info("spc_weight", submission_id=submission_id, weight=weight)
    return SpcSubmitted(submission=await state.endpoints.set_spc_weight(submission_id, weight))
