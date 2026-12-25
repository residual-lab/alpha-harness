"""The alpha pool on BRAIN: summary, the Alpha page, check, submit, correlate, edit properties,
tag several at once, flip one's sign.

Submitting an Alpha is irreversible, so it takes one named Alpha per call, nothing in the app
calls it on its own, and there is no bulk route. Correlations are slow, rate-limited jobs, so
their answers are kept in ``brain_cache`` until the user refreshes.
"""

import asyncio
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta
from typing import Annotated, Any, Literal

import structlog
from fastapi import APIRouter, Query
from pydantic import BaseModel, Field, RootModel
from sqlalchemy import delete, update

from .. import preferences
from ..brain.errors import BrainBusy, BrainError, BrainForbidden
from ..brain.platform import MULTI_SIMULATION_SIZE, PLATFORM_ALPHA_URL
from ..brain.schemas import FULL_MODE, Alpha
from ..brain.settings_schema import chosen_labels
from ..db.models import BrainCache, Study, utcnow
from ..labs.fastexpr import ParseError, data_fields, negated, parse, render
from ..labs.launch import AddedTask, add_study
from ..labs.params import PASTE_ALPHAS, PasteParams
from ..labs.scheduler import minimum_cores
from ..llm.prompts import POWER_POOL_DESCRIPTION
from ..schemas import Out
from ..tools import description, paste_alphas, settings_sampler
from ..vault.datasets import DatasetSource
from ..vault.yields import checks_of
from .deps import State, refuse

router = APIRouter(prefix="/api/alphas", tags=["alphas"])

log = structlog.get_logger(__name__)

AlphaId = Annotated[str, Field(pattern=r"^[A-Za-z0-9]{1,64}$")]
CorrelationKind = Literal["self", "prod", "power-pool"]
Refresh = Annotated[bool, Query(description="Ask BRAIN again instead of reading the cache.")]
CachedOnly = Annotated[
    bool, Query(description="Answer only from the cache; never spend BRAIN's budget.")
]
RECORDSETS = {"pnl": "pnl", "sharpe": "sharpe", "turnover": "turnover", "yearly-stats": "yearly"}
Recordset = Literal["pnl", "sharpe", "turnover", "yearly-stats"]
GROWING_SERIES_AGE = timedelta(hours=12)
STALE_PAGE_PATIENCE = 0.2
PERIODS = ("train", "test", "is", "os", "prod")
MAX_TAGGED = 500
TAG_CONCURRENCY = 4
POWER_POOL_TAG = "PowerPoolSelected"


class BrainPayload(RootModel[dict[str, Any]]):
    """BRAIN's own JSON, passed through as the platform sent it."""


class AlphaClassification(Out):
    id: str
    name: str


class AlphaInfo(Out):
    alpha_id: str
    datasets: list[DatasetSource]
    type: str | None
    author: str | None
    code: str | None
    selection: str | None
    combo: str | None
    description: str | None
    name: str | None
    category: str | None
    color: str | None
    tags: list[str]
    stage: str | None
    status: str | None
    grade: str | None
    date_created: str | None
    date_modified: str | None
    settings: dict[str, Any]
    setting_labels: dict[str, str]
    classifications: list[AlphaClassification]
    themes: list[dict[str, Any]]
    pyramid_themes: dict[str, Any] | None
    periods: dict[str, dict[str, Any]]
    children: list[str]
    brain_url: str


class AlphaView(Out):
    alpha: AlphaInfo
    problems: list[str]


class AlphaDescription(Out):
    description: str
    model: str
    tokens: int


class AlphaProperties(BaseModel):
    name: str | None = None
    category: str | None = None
    color: str | None = None
    tags: list[str] = Field(default_factory=list)
    description: str | None = None
    #: A Super Alpha's two descriptions; BRAIN asks for both before it will submit one.
    selection_description: str | None = None
    combo_description: str | None = None


class TagRequest(BaseModel):
    alpha_ids: list[AlphaId] = Field(min_length=1, max_length=MAX_TAGGED)
    tags: list[str] = Field(min_length=1, max_length=20)


class TagResult(Out):
    tagged: list[str]
    failed: dict[str, str]


class SubmitResult(Out):
    alpha_id: str
    submitted: bool
    status: str | None
    stage: str | None
    date_submitted: str | None
    failed_checks: list[dict[str, Any]]
    #: The regions a region-agnostic parent took in with it; BRAIN leaves out those that fail.
    submitted_regions: list[str]


type Fetch = Callable[[], Awaitable[dict[str, Any]]]


async def _stored(state: State, key: str) -> BrainCache | None:
    async with state.db.session() as session:
        return await session.get(BrainCache, key)


async def _store(state: State, key: str, body: dict[str, Any]) -> datetime:
    now = utcnow()
    async with state.db.session() as session:
        await session.merge(BrainCache(key=key, body=body, fetched_at=now))
    return now


async def _forget(state: State, *keys: str) -> None:
    async with state.db.session() as session:
        await session.execute(delete(BrainCache).where(BrainCache.key.in_(keys)))


async def _cached(
    state: State, key: str, fetch: Fetch, *, refresh: bool
) -> tuple[dict[str, Any], datetime]:
    """A cached BRAIN answer, fetched and stored when missing or when ``refresh``."""
    if not refresh and (row := await _stored(state, key)) is not None:
        return row.body, row.fetched_at
    body = await fetch()
    return body, await _store(state, key, body)


def _copy(row: BrainCache) -> str:
    return f"showing the copy from {row.fetched_at:%b %d, %H:%M} UTC."


def _unanswered(exc: BrainError, row: BrainCache) -> str:
    reason = exc.message if isinstance(exc, BrainBusy) else f"BRAIN did not answer ({exc.message})"
    return f"{reason}; {_copy(row)}"


async def _kept(
    state: State, key: str, fetch: Fetch, *, refresh: bool, cached_only: bool
) -> BrainPayload:
    """A kept answer stamped with ``fetchedAt``, or ``{"cached": false}`` when ``cached_only``
    finds none."""
    if cached_only:
        row = await _stored(state, key)
        if row is None:
            return BrainPayload({"cached": False})
        body, fetched = row.body, row.fetched_at
    else:
        body, fetched = await _cached(state, key, fetch, refresh=refresh)
    return BrainPayload(body | {"cached": True, "fetchedAt": fetched.isoformat()})


async def _is_checks(
    state: State, alpha_id: str, simulated: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """The last Check Submission's answer, quota check and all. Before one is kept, the
    Alpha's own checks, each replaced by the vault's resolved copy where it holds one."""
    if (row := await _stored(state, f"check:{alpha_id}")) is not None:
        return [c for c in (row.body.get("is") or {}).get("checks") or [] if isinstance(c, dict)]
    stored = (await state.alphas.by_ids([alpha_id])).get(alpha_id) or {}
    resolved = checks_of(stored.get("checks"))
    merged: list[dict[str, Any]] = []
    for check in simulated:
        found = next((r for r in resolved if r.get("name") == check.get("name")), check)
        if found is not check:
            resolved.remove(found)
        merged.append(found)
    return merged + resolved


async def _info(state: State, alpha_id: str, body: dict[str, Any]) -> AlphaInfo:
    regular, combo, selection = (body.get(k) for k in ("regular", "combo", "selection"))
    code = regular.get("code") if isinstance(regular, dict) else regular
    described = next((p for p in (regular, combo, selection) if isinstance(p, dict)), {})
    settings = body.get("settings") or {}
    periods = {p: dict(block) for p in PERIODS if isinstance(block := body.get(p), dict)}
    if "is" in periods:
        simulated = [c for c in periods["is"].get("checks") or [] if isinstance(c, dict)]
        periods["is"]["checks"] = await _is_checks(state, alpha_id, simulated)
    return AlphaInfo(
        alpha_id=alpha_id,
        datasets=await state.alphas.datasets.sources(
            code if isinstance(code, str) else None,
            instrument_type=settings.get("instrumentType"),
            region=settings.get("region"),
            delay=settings.get("delay"),
            universe=settings.get("universe"),
        ),
        type=body.get("type"),
        author=body.get("author"),
        code=code if isinstance(code, str) else None,
        selection=selection.get("code") if isinstance(selection, dict) else None,
        combo=combo.get("code") if isinstance(combo, dict) else None,
        description=described.get("description"),
        name=body.get("name"),
        category=body.get("category"),
        color=body.get("color"),
        tags=[t for t in body.get("tags") or [] if isinstance(t, str)],
        stage=body.get("stage"),
        status=body.get("status"),
        grade=body.get("grade"),
        date_created=body.get("dateCreated"),
        date_modified=body.get("dateModified"),
        settings=settings,
        setting_labels=chosen_labels(await state.metadata.cached_settings_schema(), settings),
        classifications=[
            AlphaClassification.model_validate(c)
            for c in body.get("classifications") or []
            if isinstance(c, dict) and c.get("id") and c.get("name")
        ],
        themes=[t for t in body.get("themes") or [] if isinstance(t, dict)],
        pyramid_themes=body.get("pyramidThemes") or None,
        periods=periods,
        children=[str(c) for c in body.get("children") or []],
        brain_url=f"{PLATFORM_ALPHA_URL}{alpha_id}",
    )


@router.get("/summary")
async def summary(state: State) -> BrainPayload:
    """Counts by stage and status — the shape of your pool at a glance."""
    return BrainPayload(await state.endpoints.alphas_summary())


@router.get("/{alpha_id}/page")
async def page(alpha_id: str, state: State) -> AlphaView:
    """The Alpha as BRAIN's own page shows it; its series come from :func:`recordset`.

    Read from BRAIN on every open, since its checks and properties change, falling back to
    the last copy when BRAIN cannot answer, or at once when a download holds its rate limit.
    """
    problems: list[str] = []
    key = f"alpha:{alpha_id}"
    stale = await _stored(state, key)
    try:
        body = await state.endpoints.alpha_body(
            alpha_id, patience=None if stale is None else STALE_PAGE_PATIENCE
        )
        await _store(state, key, body)
    except BrainError as exc:
        if stale is None:
            raise
        body = stale.body
        problems.append(_unanswered(exc, stale))
    return AlphaView(alpha=await _info(state, alpha_id, body), problems=problems)


@router.get("/{alpha_id}/recordsets/{name}")
async def recordset(alpha_id: str, name: Recordset, state: State) -> BrainPayload:
    """One of the Alpha's series as BRAIN sends it, for the chart and the yearly table.

    An in-sample series never changes, so it is read once. A submitted Alpha's grows a day
    at a time, so its copy is read again once it is :data:`GROWING_SERIES_AGE` old. A copy
    that could not be refreshed comes back with ``problem`` saying so.
    """
    key = f"{RECORDSETS[name]}:{alpha_id}"
    kept = await _stored(state, key)
    alpha = await _stored(state, f"alpha:{alpha_id}")
    growing = alpha is not None and alpha.body.get("stage") not in (None, "IS")
    if kept is not None and not (growing and utcnow() - kept.fetched_at > GROWING_SERIES_AGE):
        return BrainPayload(kept.body)
    try:
        body = await state.endpoints.recordset_body(
            alpha_id, name, patience=None if kept is None else STALE_PAGE_PATIENCE
        )
    except BrainError as exc:
        if kept is None:
            raise
        return BrainPayload(kept.body | {"problem": _unanswered(exc, kept)})
    await _store(state, key, body)
    return BrainPayload(body)


@router.patch("/{alpha_id}")
async def update_properties(alpha_id: str, body: AlphaProperties, state: State) -> AlphaInfo:
    """Save the Alpha's name, category, colour, tags and descriptions on BRAIN.

    Normalised the way the platform's own client sends them: a blank or ``NONE`` colour,
    a blank name or category become null; an empty description is left out.
    """
    blank = lambda v: v if v and v.strip() and v != "NONE" else None  # noqa: E731
    patch: dict[str, Any] = {
        "name": blank(body.name),
        "category": blank(body.category),
        "color": blank(body.color),
        "tags": [t.strip() for t in body.tags if t.strip()],
    }
    for part, text in (
        ("regular", body.description),
        ("selection", body.selection_description),
        ("combo", body.combo_description),
    ):
        if text and text.strip():
            patch[part] = {"description": text}
    updated = await state.endpoints.update_alpha(alpha_id, patch)
    if not updated.get("id"):
        updated = await state.endpoints.alpha_body(alpha_id)
    await _store(state, f"alpha:{alpha_id}", updated)
    return await _info(state, alpha_id, updated)


@router.post("/tags")
async def add_tags(body: TagRequest, state: State) -> TagResult:
    """Add tags to each Alpha on BRAIN, beside the ones it has, and change nothing else.

    Each Alpha's tags are read from BRAIN first: saving replaces the whole list, and the
    vault's copy can be older than an edit made on BRAIN since.
    """
    wanted = list(dict.fromkeys(t.strip() for t in body.tags if t.strip()))
    if not wanted:
        raise refuse(422, "no_tag", "Write a tag to add.")
    if any(t.casefold() == POWER_POOL_TAG.casefold() for t in wanted):
        raise refuse(
            422,
            "power_pool_tag",
            f"{POWER_POOL_TAG} keeps an Alpha in the Power Pool's correlation checks for good, "
            "even once removed, so add it on each Alpha's own page.",
        )
    gate = asyncio.Semaphore(TAG_CONCURRENCY)
    tagged: dict[str, list[str]] = {}
    failed: dict[str, str] = {}

    async def one(alpha_id: str) -> None:
        async with gate:
            try:
                current = await state.endpoints.alpha_body(alpha_id)
                had = [t for t in current.get("tags") or [] if isinstance(t, str)]
                if missing := [t for t in wanted if t not in had]:
                    current = await state.endpoints.update_alpha(alpha_id, {"tags": had + missing})
                    if not current.get("id"):
                        current = await state.endpoints.alpha_body(alpha_id)
            except BrainError as exc:
                failed[alpha_id] = exc.message
                return
        await _store(state, f"alpha:{alpha_id}", current)
        now = [t for t in current.get("tags") or [] if isinstance(t, str)]
        if any(t not in now for t in wanted):
            failed[alpha_id] = "BRAIN answered, but did not keep the tag."
        else:
            tagged[alpha_id] = now

    await asyncio.gather(*(one(a) for a in dict.fromkeys(body.alpha_ids)))
    await state.alphas.save_tags(tagged)
    return TagResult(tagged=list(tagged), failed=failed)


@router.post("/{alpha_id}/flip", status_code=201)
async def flip_sign(alpha_id: str, state: State) -> AddedTask:
    """Add a task simulating the Alpha's expression with its sign flipped, at its own settings.

    One simulation, in Full mode so a winner needs no second run before it can be submitted.
    Negated through the parser: only the last statement is the Alpha, so the steps before it
    keep their sign. Added as every tool adds its task; the screen starts it once confirmed.
    """
    body = await state.endpoints.alpha_body(alpha_id)
    regular, settings = body.get("regular"), body.get("settings")
    code = regular.get("code") if isinstance(regular, dict) else regular
    if not isinstance(code, str) or not code.strip() or not isinstance(settings, dict):
        raise refuse(422, "nothing_to_flip", f"{alpha_id} has no regular expression to flip.")
    try:
        flipped = render(negated(parse(code)))
    except ParseError as exc:
        raise refuse(
            422,
            "unreadable_expression",
            f"{alpha_id}'s expression could not be read, so it was not flipped: {exc}",
        ) from exc
    request = paste_alphas.request_of(flipped, settings | {"simulationMode": FULL_MODE})
    name = f"Flip Sign · {alpha_id}"
    added = await add_study(
        state,
        now=utcnow(),
        sampler=PASTE_ALPHAS,
        params=PasteParams(
            region=request.settings.region,
            delay=request.settings.delay,
            markets=1,
            cores=minimum_cores(request.settings.region),
        ),
        simulations=1,
        batch_size=MULTI_SIMULATION_SIZE,
        template_source=flipped,
        template_name=name,
        seeds=settings_sampler.seed_trials([request]),
    )
    async with state.db.session() as session:
        await session.execute(update(Study).where(Study.id == added.id).values(label=name))
    return added


@router.post("/{alpha_id}/description")
async def write_description(alpha_id: str, state: State) -> AlphaDescription:
    """A Power Pool description in BRAIN's template, by the model chosen in Settings.

    The model sees the expression and only the fields and operators it uses, each with BRAIN's
    own description. Nothing is saved: the page puts it in the editor, and Save sends it.
    Automatic, the choice when none is made, takes whichever model a Key can run that has the
    most requests left today.
    """
    runnable = await state.llm.runnable()
    chosen = (await preferences.load(state.db)).description_model
    if not runnable:
        raise refuse(
            400,
            "no_api_key",
            "Write with AI needs a model one of your Keys can run. Add a Key, and set up a "
            "model for it, under LLM Integration.",
        )
    if chosen and chosen not in {m["ref"] for m in runnable}:
        info = state.llm.registry.get(chosen)
        raise refuse(
            400,
            "no_api_key",
            f"{chosen} is no longer set up. Choose another model in Settings › Alphas."
            if info is None
            else f"{info.id} can't run: no enabled Key for it. Add one under LLM Integration, "
            "or choose another model in Settings › Alphas.",
        )
    body, _ = await _cached(
        state, f"alpha:{alpha_id}", lambda: state.endpoints.alpha_body(alpha_id), refresh=False
    )
    code = (body.get("regular") or {}).get("code")
    try:
        tree = parse(code) if isinstance(code, str) else None
    except ParseError:
        tree = None
    if tree is None or not isinstance(code, str):
        raise refuse(
            422,
            "unreadable_expression",
            f"{alpha_id} has no expression this app can read, so there is nothing to describe.",
        )
    fields = data_fields(tree, grouping=True)
    known = await state.queries.described(fields, str((body.get("settings") or {}).get("region")))
    listed = await state.metadata.cached_operators() or await state.metadata.refresh_operators()
    by_name = {str(o.get("name")): o for o in listed}
    user = description.message(
        code,
        [
            {
                "name": name,
                "type": (known.get(name) or {}).get("field_type"),
                "description": (known.get(name) or {}).get("description"),
            }
            for name in fields
        ],
        [by_name.get(name) or {"name": name} for name in description.operators_in(tree)],
    )
    tokens = 0
    retried = False
    while True:
        answer = await state.llm.generate(
            system=POWER_POOL_DESCRIPTION,
            user=user,
            model_ref=chosen or str(runnable[0]["ref"]),
            response_schema=description.SCHEMA,
            temperature=0.3,
        )
        tokens += answer.total_tokens
        written = description.read(answer.text)
        if written is None:
            raise refuse(
                502,
                "not_in_template",
                f"{answer.model} did not answer in the template. Try again, or choose another "
                "model in Settings › Alphas.",
            )
        if not (short := description.short(written)):
            break
        if retried:
            raise refuse(
                502,
                "too_short",
                f"{answer.model} wrote fewer than {description.MIN_PART} characters for "
                f"{', '.join(short)}, twice. Try again, or choose another model in "
                "Settings › Alphas.",
            )
        retried = True
        user += (
            f"\n\nYour last answer was too short for {', '.join(short)}. Each part needs at "
            f"least {description.MIN_PART} characters."
        )
    return AlphaDescription(description=written, model=answer.model, tokens=tokens)


@router.get("/{alpha_id}/check")
async def check_alpha(alpha_id: str, state: State) -> BrainPayload:
    """Re-run the submission checks without submitting.

    Changes nothing on the platform. It does update the local copy, so an alpha that has
    just resolved appears on the submit screen without waiting for the next backfill.
    """
    body = await state.endpoints.check_alpha(alpha_id)
    checks = ((body.get("is") or {}).get("checks")) or []
    if checks:
        await state.alphas.save_checks(alpha_id, checks)
        await _store(state, f"check:{alpha_id}", body)
    for child_id, child_checks in ((body.get("is") or {}).get("subregions") or {}).items():
        if isinstance(child_checks, list) and child_checks:
            await state.alphas.save_checks(str(child_id), child_checks)
            await _store(state, f"check:{child_id}", {"is": {"checks": child_checks}})
            await _forget(state, f"alpha:{child_id}")
    await _forget(state, f"alpha:{alpha_id}")
    return BrainPayload(body)


def _failed_checks(body: Any) -> list[dict[str, Any]]:
    block = body.get("is") if isinstance(body, dict) else None
    checks = block.get("checks") if isinstance(block, dict) else None
    return [c for c in checks or [] if isinstance(c, dict) and c.get("result") == "FAIL"]


async def _keep_submitted(state: State, body: dict[str, Any]) -> bool:
    """Save an Alpha to the caches if it is submitted, and say whether it is."""
    if body.get("status") in (None, "UNSUBMITTED"):
        return False
    alpha_id = str(body.get("id"))
    await _store(state, f"alpha:{alpha_id}", body)
    try:
        await state.alphas.save_alpha(Alpha.model_validate(body))
    except ValueError as exc:
        # The Alpha is in either way; the next sync brings the vault up to date.
        log.warning("alpha_submit_not_stored", alpha_id=alpha_id, error=str(exc))
    return True


async def _submitted_regions(state: State, children: list[Any]) -> list[str]:
    regions: list[str] = []
    for child_id in children:
        try:
            child = await state.endpoints.alpha_body(str(child_id))
        except BrainError as exc:
            log.warning("alpha_submit_child_unread", alpha_id=child_id, error=exc.message)
            continue
        if await _keep_submitted(state, child):
            regions.append(str((child.get("settings") or {}).get("region")))
    return regions


async def _submit_result(
    state: State, alpha_id: str, failed_checks: list[dict[str, Any]]
) -> SubmitResult:
    """What the Alpha itself says about its submission, saved to the vault if it went in."""
    body = await state.endpoints.alpha_body(alpha_id)
    submitted = await _keep_submitted(state, body)
    children = body.get("children") or []
    return SubmitResult(
        alpha_id=alpha_id,
        submitted=submitted,
        status=body.get("status"),
        stage=body.get("stage"),
        date_submitted=body.get("dateSubmitted"),
        failed_checks=[] if submitted else failed_checks,
        submitted_regions=await _submitted_regions(state, children) if submitted else [],
    )


@router.post("/{alpha_id}/submit")
async def submit_alpha(alpha_id: AlphaId, state: State) -> SubmitResult:
    """Submit one Alpha to BRAIN and wait for the outcome. **Irreversible**, and counts toward
    the daily cap.

    ``submitted`` is read from the Alpha afterwards; ``failedChecks`` says why BRAIN refused.
    On an error or timeout, ask ``GET`` on this path before submitting again.
    """
    before = await state.endpoints.alpha_body(alpha_id)
    if before.get("type") == "RA_CHILD":
        raise refuse(422, "region_child", "Only the parent region-agnostic Alpha can be submitted.")
    if before.get("status") != "UNSUBMITTED":
        raise refuse(
            409, "not_unsubmitted", f"{alpha_id} is {before.get('status')}, so it was not sent."
        )
    log.info("alpha_submit", alpha_id=alpha_id)
    try:
        await state.endpoints.start_submission(alpha_id)
    except BrainForbidden as exc:
        if not (failed := _failed_checks(exc.body)):
            raise
        return await _submit_result(state, alpha_id, failed)
    except BrainError as exc:
        # BRAIN may have taken it before the connection broke, so look instead of reporting failure.
        if not exc.maybe_delivered:
            raise
        log.warning("alpha_submit_unanswered", alpha_id=alpha_id, error=exc.message)
    result = await submission(alpha_id, state)
    log.info("alpha_submit_settled", alpha_id=alpha_id, submitted=result.submitted)
    return result


@router.get("/{alpha_id}/submit")
async def submission(alpha_id: AlphaId, state: State) -> SubmitResult:
    """Follow a submission already started, and say whether the Alpha is in. Never submits."""
    try:
        failed = _failed_checks(await state.endpoints.submission(alpha_id))
    except BrainForbidden as exc:
        if not (failed := _failed_checks(exc.body)):
            raise
    return await _submit_result(state, alpha_id, failed)


@router.get("/{alpha_id}/correlations/{kind}")
async def correlations(
    alpha_id: str,
    kind: CorrelationKind,
    state: State,
    refresh: Refresh = False,
    cached_only: CachedOnly = False,
) -> BrainPayload:
    """Correlation against your own submitted Alphas, the Power Pool, or production.

    A slow, rate-limited job, so the answer is kept and returned with ``fetchedAt``; only
    ``refresh`` asks BRAIN again. ``cachedOnly`` answers ``{"cached": false}`` when nothing
    is kept, so a page can show old answers without asking.
    """
    return await _kept(
        state,
        f"correlation:{kind}:{alpha_id}",
        lambda: state.endpoints.correlations(alpha_id, kind),
        refresh=refresh,
        cached_only=cached_only,
    )


@router.get("/{alpha_id}/performance")
async def performance(
    alpha_id: str, state: State, refresh: Refresh = False, cached_only: CachedOnly = False
) -> BrainPayload:
    """Your pool's stats before and after this Alpha joins it, kept until refreshed."""
    return await _kept(
        state,
        f"performance:{alpha_id}",
        lambda: state.endpoints.before_and_after(alpha_id),
        refresh=refresh,
        cached_only=cached_only,
    )
