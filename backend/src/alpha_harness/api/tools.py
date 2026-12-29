"""Tools: helpers that act on an Alpha the consultant already has.

The Settings Sampler re-runs one proven expression everywhere BRAIN will accept it. The
Correlation Breaker does the opposite — it holds the settings still and re-shapes the
expression, for an Alpha the platform says is already in the production pool. Neither
simulates on its own: previews only read, and queueing hands work to the scheduler like any
lab.
"""

import random
import re
import time
from typing import Annotated, Any, Literal, Self

from fastapi import APIRouter
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import select

from ..brain.platform import (
    DEFAULT_TRUNCATION,
    MAX_DECAY,
    MULTI_SIMULATION_SIZE,
    REGION_AGNOSTIC_REGION,
    SIMULATION_SLOTS,
    TEST_PERIOD_PATTERN,
)
from ..brain.schemas import QUICK_MODE
from ..db.models import Study, Trial, TrialState, utcnow
from ..labs.launch import NO_NEUTRALIZATION, AddedTask, add_study
from ..labs.params import (
    CORRELATION_BREAKER,
    FIELDS_SAMPLER,
    PASTE_ALPHAS,
    SETTINGS_SAMPLER,
    BreakerParams,
    FieldsSamplerParams,
    PasteParams,
    SettingsParams,
)
from ..labs.search import MAX_SIMULATIONS
from ..schemas import Out
from ..tools import (
    correlation_breaker,
    fields_sampler,
    paste_alphas,
    paste_reader,
    settings_sampler,
)
from .deps import State, refuse
from .portfolio import CopiedAlphas, copied_alphas
from .vault import AlphaSettings

router = APIRouter(prefix="/api/tools", tags=["tools"])


def alpha_id_of(text: str) -> str:
    """An Alpha ID as typed, or a plain refusal: an expression pasted here would reach BRAIN
    as ``GET /alphas/<expression>`` and come back as "not found"."""
    alpha_id = text.strip()
    if not re.fullmatch(r"[A-Za-z0-9]{1,64}", alpha_id):
        raise refuse(
            422,
            "not_an_alpha_id",
            "That looks like an expression, not an Alpha ID. Paste the Alpha's ID or its BRAIN "
            "link here; to try an expression at other settings, use the Settings Sampler.",
        )
    return alpha_id


class Pair(Out):
    max_trade: str
    max_position: str


class MarketRow(Out):
    region: str
    delay: int
    universe: str
    coverage: float
    total: int
    agent_truncation: float


class RegionPlan(Out):
    region: str
    delays: list[int]
    universes: list[str]
    neutralizations: list[str]
    pairs: list[Pair]
    position_available: bool
    cost: int
    markets: list[MarketRow]
    total: int


class PlanTotals(Out):
    total: int
    batches: int


class SourceSettings(Out):
    region: str | None
    universe: str | None
    delay: int | None
    neutralization: str | None
    decay: int | None
    truncation: float | None
    pasteurization: str
    nan_handling: str
    test_period: str
    max_trade: str
    max_position: str


class SettingsPlan(Out):
    alpha_id: str
    expression: str
    data_fields: list[str]
    grouping_fields: list[str]
    settings: SourceSettings
    regions: list[RegionPlan]
    totals: PlanTotals
    max_cores: int
    problems: list[str]
    warnings: list[str]


class PreviewRequest(BaseModel):
    """An Alpha to read, or a bare expression with the decay and truncation to hold it at."""

    alpha_id: str = Field(default="", max_length=10_000, alias="alphaId")
    expression: str | None = Field(default=None, max_length=20_000)
    decay: int | None = Field(default=None, ge=0, le=MAX_DECAY)
    truncation: float | None = Field(default=None, ge=0, le=1)
    pasteurization: Literal["ON", "OFF"] | None = None
    nan_handling: Literal["ON", "OFF"] | None = Field(default=None, alias="nanHandling")
    test_period: str | None = Field(default=None, alias="testPeriod", pattern=TEST_PERIOD_PATTERN)

    model_config = {"populate_by_name": True}

    @model_validator(mode="after")
    def _one_source(self) -> Self:
        if bool(self.alpha_id.strip()) == bool((self.expression or "").strip()):
            raise ValueError("Give either an Alpha ID or an expression.")
        return self

    async def plan(self, state: Any) -> dict[str, Any]:
        return await settings_sampler.plan(
            state,
            alpha_id_of(self.alpha_id) if self.alpha_id.strip() else "",
            expression=self.expression.strip() if self.expression else None,
            decay=self.decay,
            truncation=self.truncation,
            pasteurization=self.pasteurization,
            nan_handling=self.nan_handling,
            test_period=self.test_period,
        )


class MarketPick(BaseModel):
    region: str
    delay: int
    universe: str


class PairPick(BaseModel):
    max_trade: Literal["ON", "OFF"] = Field(alias="maxTrade")
    max_position: Literal["ON", "OFF"] = Field(alias="maxPosition")

    model_config = {"populate_by_name": True}

    @model_validator(mode="after")
    def _one_at_most(self) -> Self:
        if self.max_trade == "ON" and self.max_position == "ON":
            raise ValueError("Max Trade and Max Position cannot both be ON.")
        return self


class SampleRequest(PreviewRequest):
    """What to queue. An empty market or pair list means "everything the plan offers"; an
    empty neutralization list is refused, since nobody chose what to run."""

    markets: list[MarketPick] = Field(default_factory=list, max_length=500)
    neutralizations: list[str] = Field(default_factory=list, max_length=50)
    pairs: list[PairPick] = Field(default_factory=list, max_length=4)
    cores: int = Field(default=SIMULATION_SLOTS, ge=1, le=SIMULATION_SLOTS)
    market_neutral_only: bool = Field(default=True, alias="marketNeutralOnly")
    truncation_agent: bool = Field(default=False, alias="truncationAgent")
    decays: list[Annotated[int, Field(ge=0, le=MAX_DECAY)]] = Field(
        default_factory=list[int], max_length=10
    )
    visualization: bool = False


@router.post("/settings-sampler/preview")
async def preview(body: PreviewRequest, state: State) -> SettingsPlan:
    """Where one Alpha's expression could also run, and what that would cost.

    Reads the Alpha from BRAIN rather than the vault, because the vault stores no
    maxTrade/maxPosition and may not hold the Alpha at all.
    """
    found = await body.plan(state)
    return SettingsPlan.model_validate({**found, "maxCores": state.engine.slots})


@router.post("/settings-sampler/tasks", status_code=201)
async def add_task(body: SampleRequest, state: State) -> AddedTask:
    """Add the chosen settings as a background task."""
    if not body.neutralizations:
        raise refuse(422, "no_neutralization", NO_NEUTRALIZATION)
    found = await body.plan(state)
    if found["problems"]:
        raise refuse(422, "settings_sampler_blocked", found["problems"][0])

    chosen = {(m.region, m.delay, m.universe) for m in body.markets} or {
        (str(m["region"]), int(m["delay"]), str(m["universe"]))
        for r in found["regions"]
        if r["region"] != REGION_AGNOSTIC_REGION
        for m in r["markets"]
    }
    source: dict[str, Any] = {
        **found["settings"],
        "expression": found["expression"],
        "visualization": body.visualization,
    }
    requests = settings_sampler.expand(
        found["regions"],
        chosen,
        set(body.neutralizations),
        {(p.max_trade, p.max_position) for p in body.pairs},
        source,
        market_neutral_only=body.market_neutral_only,
        truncation_agent=body.truncation_agent,
        decays=body.decays,
    )
    if not requests:
        raise refuse(
            422,
            "no_simulations",
            "Nothing to run: choose a market, a neutralization and a "
            "Max Trade / Max Position pair.",
        )

    markets = len(chosen)
    return await add_study(
        state,
        now=utcnow(),
        sampler=SETTINGS_SAMPLER,
        params=SettingsParams(
            region=str(found["settings"]["region"] or ""),
            delay=int(found["settings"]["delay"] or 0),
            alpha_id=body.alpha_id,
            markets=markets,
            decay=int(found["settings"]["decay"] or 0),
            decays=sorted(set(body.decays)),
            truncation=(
                DEFAULT_TRUNCATION
                if found["settings"]["truncation"] is None
                else float(found["settings"]["truncation"])
            ),
            truncation_agent=body.truncation_agent,
            nan_handling=str(found["settings"]["nanHandling"] or "ON"),
            test_period=str(found["settings"]["testPeriod"] or ""),
            visualization=body.visualization,
            cores=body.cores,
        ),
        simulations=len(requests),
        batch_size=(body.cores + 1) * MULTI_SIMULATION_SIZE,
        template_source=found["expression"],
        template_name=f"Settings Sampler · {body.alpha_id or 'Expression'}",
        seeds=settings_sampler.seed_trials(requests),
    )


class BreakerRecipe(Out):
    id: str
    name: str
    custom: bool = False
    why: str
    caution: str
    transform: str
    blocked: str
    operators: int
    data_fields: int
    over_power_pool: str
    over_single_dataset: str = ""
    judged: int = 0
    worked: int = 0
    gave_up: bool = False


class BreakerPlan(Out):
    alpha_id: str
    expression: str
    bound: str
    settings: AlphaSettings
    correlation: dict[str, Any] | None
    power_pool: bool
    single_dataset: bool = False
    operators: int | None
    data_fields: int | None
    recipes: list[BreakerRecipe]
    problems: list[str]


class CustomReshape(BaseModel):
    """A re-shape the consultant wrote around ``alpha``, or a built-in one edited."""

    id: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    name: str = Field(max_length=10_000)
    code: str = Field(max_length=100_000)


class BreakerRequest(BaseModel):
    alpha_id: str = Field(min_length=1, max_length=10_000, alias="alphaId")
    recipes: list[str] = Field(default_factory=list, max_length=100)
    custom: list[CustomReshape] = Field(default_factory=list, max_length=50)
    max_operators: int | None = Field(default=None, ge=0, alias="maxOperators")
    max_data_fields: int | None = Field(default=None, ge=0, alias="maxDataFields")
    cores: int = Field(default=SIMULATION_SLOTS, ge=1, le=SIMULATION_SLOTS)

    model_config = {"populate_by_name": True}

    def plan(self, state: Any) -> Any:
        return correlation_breaker.plan(
            state,
            alpha_id_of(self.alpha_id),
            [(c.id, c.name.strip(), c.code) for c in self.custom],
            max_operators=self.max_operators,
            max_fields=self.max_data_fields,
        )


@router.post("/correlation-breaker/preview")
async def breaker_preview(body: BreakerRequest, state: State) -> BreakerPlan:
    """The Alpha, the settings its re-shapes will hold, and every recipe's expression.

    Free: reads the Alpha and the catalog, simulates nothing.
    """
    return BreakerPlan.model_validate(await body.plan(state))


@router.post("/correlation-breaker/tasks")
async def breaker_task(body: BreakerRequest, state: State) -> AddedTask:
    """Queue one simulation per chosen recipe, every one at the Alpha's own settings."""
    found = await body.plan(state)
    if found["problems"]:
        raise refuse(422, "correlation_breaker_blocked", found["problems"][0])

    wanted = set(body.recipes)
    runnable = {r["id"] for r in found["recipes"] if not r["blocked"]}
    chosen = [r for r in found["recipeSet"] if r.id in runnable and (not wanted or r.id in wanted)]
    if not chosen:
        raise refuse(
            422,
            "no_simulations",
            "Nothing to run: every chosen re-shape is over your limits, or needs an operator or "
            "a field this market does not have.",
        )

    compressed = correlation_breaker.compress(found["expression"])
    requests = correlation_breaker.requests(compressed, chosen, found["rawSettings"])
    settings = found["settings"]
    return await add_study(
        state,
        now=utcnow(),
        sampler=CORRELATION_BREAKER,
        params=BreakerParams(
            region=str(settings["region"] or ""),
            delay=int(settings["delay"] or 0),
            alpha_id=body.alpha_id,
            universe=str(settings["universe"] or ""),
            neutralization=str(settings["neutralization"] or ""),
            decay=int(settings["decay"] or 0),
            truncation=(
                DEFAULT_TRUNCATION
                if settings["truncation"] is None
                else float(settings["truncation"])
            ),
            recipes=[r.id for r in chosen],
            cores=body.cores,
        ),
        simulations=len(requests),
        batch_size=(body.cores + 1) * MULTI_SIMULATION_SIZE,
        template_source=found["expression"],
        template_name=f"Correlation Breaker · {body.alpha_id}",
        seeds=settings_sampler.seed_trials(requests),
    )


class SwapCandidate(Out):
    field: str
    dataset: str
    tier: str
    coverage: float | None


class FieldSlot(Out):
    field: str
    candidates: list[SwapCandidate]
    problem: str


class SwapCount(Out):
    field: str
    count: int


class ProvenSettings(Out):
    """Another set of settings the same expression is submitted at."""

    alpha_id: str
    status: str | None
    settings: AlphaSettings
    raw_settings: dict[str, Any]
    setting_labels: dict[str, str]
    swaps: list[SwapCount]


class FieldsPlan(Out):
    alpha_id: str
    expression: str
    settings: AlphaSettings
    raw_settings: dict[str, Any]
    setting_labels: dict[str, str]
    slots: list[FieldSlot]
    others: list[ProvenSettings]
    bucketable: bool
    problems: list[str]


class FieldsRequest(BaseModel):
    alpha_id: str = Field(min_length=1, max_length=10_000, alias="alphaId")
    mode: fields_sampler.Mode = "sweep"
    k: int = Field(default=10, ge=1, le=50)
    fields: list[str] = Field(default_factory=list, max_length=50)
    alphas: list[str] = Field(default_factory=list, max_length=50)
    budget: int | None = Field(default=None, ge=1, le=MAX_SIMULATIONS)
    cores: int = Field(default=SIMULATION_SLOTS, ge=1, le=SIMULATION_SLOTS)

    model_config = {"populate_by_name": True}


@router.post("/fields-sampler/preview")
async def fields_preview(body: FieldsRequest, state: State) -> FieldsPlan:
    """The Alpha, the settings it holds, and what each of its fields could be swapped for.

    Free: reads the Alpha and the catalog, simulates nothing.
    """
    found = await fields_sampler.plan(state, alpha_id_of(body.alpha_id), body.mode, body.k)
    return FieldsPlan.model_validate(found)


@router.post("/fields-sampler/tasks")
async def fields_task(body: FieldsRequest, state: State) -> AddedTask:
    """Queue the chosen fields' swaps, and let every winner be swept the same way after."""
    return await add_study(state, now=utcnow(), **await fields_task_args(body, state))


async def fields_task_args(body: FieldsRequest, state: Any) -> dict[str, Any]:
    """What :func:`add_study` stores for these swaps, refused as adding them would be. Nothing
    is written, so a caller can plan several tasks before adding any."""
    found = await fields_sampler.plan(state, alpha_id_of(body.alpha_id), body.mode, body.k)
    if found["problems"]:
        raise refuse(422, "fields_sampler_blocked", found["problems"][0])
    wanted = set(body.fields)
    fields = [s["field"] for s in found["slots"] if not wanted or s["field"] in wanted]
    include = set(body.alphas)
    sources = [found["rawSettings"]] + [
        o["rawSettings"] for o in found["others"] if o["alphaId"] in include
    ]
    bucketed = body.mode == fields_sampler.BUCKETS
    if bucketed:
        fields = [s["field"] for s in found["slots"]]
    seen: set[fields_sampler.Identity] = set()
    groups = []
    for held in sources:
        swaps = await fields_sampler.swaps_at(state.queries, held, fields, body.mode, body.k)
        groups.append(
            fields_sampler.grid(found["expression"], held, swaps, body.k, seen)
            if bucketed
            else fields_sampler.variants(found["expression"], held, swaps, seen)
        )
    chosen = fields_sampler.taking_turns(groups, MULTI_SIMULATION_SIZE)
    if not chosen:
        raise refuse(422, "no_simulations", "Nothing to run: no chosen field has a swap.")
    one_sweep = body.mode == fields_sampler.SWEEP and len(found["slots"]) == 1
    budget = min(
        body.budget or MAX_SIMULATIONS, len(chosen) if one_sweep or bucketed else MAX_SIMULATIONS
    )
    chosen = chosen[:budget]
    settings = found["settings"]
    return {
        "sampler": FIELDS_SAMPLER,
        "params": FieldsSamplerParams(
            region=str(settings["region"] or ""),
            delay=int(settings["delay"] or 0),
            alpha_id=body.alpha_id,
            universe=str(settings["universe"] or ""),
            neutralization=str(settings["neutralization"] or ""),
            decay=int(settings["decay"] or 0),
            truncation=(
                DEFAULT_TRUNCATION
                if settings["truncation"] is None
                else float(settings["truncation"])
            ),
            mode=body.mode,
            k=body.k,
            fields=fields,
            alphas=[o["alphaId"] for o in found["others"] if o["alphaId"] in include],
            cores=body.cores,
        ),
        "simulations": budget,
        "batch_size": (body.cores + 1) * MULTI_SIMULATION_SIZE,
        "template_source": found["expression"],
        "template_name": f"Fields Sampler · {body.alpha_id}"
        + (f" +{len(sources) - 1}" if len(sources) > 1 else ""),
        "seeds": fields_sampler.seed_trials(chosen),
    }


class ReadRequest(BaseModel):
    text: str = Field(min_length=1, max_length=2_000_000)
    model: str | None = None


class PasteDraft(Out):
    expression: str = Field(max_length=20_000)
    given: dict[str, str] = Field(default_factory=dict[str, str])
    verbatim: bool = True


class ReadAlphas(Out):
    alphas: list[PasteDraft]
    model: str | None
    tokens: int
    seconds: float
    problems: list[str]


class PasteFill(BaseModel):
    region: str | None = None
    delay: int | None = Field(default=None, ge=0, le=1)
    universe: str | None = None
    neutralization: str | None = None
    decay: int | None = Field(default=None, ge=0, le=MAX_DECAY)
    truncation: float | None = Field(default=None, ge=0, le=1)
    draws: int = Field(default=1, ge=1, le=paste_alphas.MAX_RUNS)
    everywhere: bool = False


class PasteRequest(BaseModel):
    alphas: list[PasteDraft] = Field(max_length=MAX_SIMULATIONS)
    fill: PasteFill = Field(default_factory=PasteFill)
    cores: int = Field(default=SIMULATION_SLOTS, ge=1, le=SIMULATION_SLOTS)
    seed: int = Field(default=0, ge=0, le=2**31)
    source: str = Field(default="", max_length=2_000_000)


class PastedRun(Out):
    settings: dict[str, Any]
    labels: dict[str, str]


class PastedAlpha(Out):
    number: int
    expression: str
    runs: list[PastedRun]
    explored: list[str]
    categories: list[str]
    defaulted: list[str]
    problems: list[str]
    duplicate_of: int | None
    verbatim: bool


class PastePlan(Out):
    alphas: list[PastedAlpha]
    simulations: int
    batches: int
    max_cores: int
    problems: list[str]


async def _schema(state: Any) -> dict[str, Any]:
    metadata = state.metadata
    return await metadata.cached_settings_schema() or await metadata.refresh_metadata()


@router.post("/paste-alphas/read")
async def paste_read(body: ReadRequest, state: State) -> ReadAlphas:
    """The Alphas in pasted text and the settings it gives each. With a ``model``, a model
    reads it, however it is laid out; without one, it must be in the shape Copy Alphas
    writes. Spends one model request per piece of the text, and simulates nothing."""
    started = time.monotonic()
    problems: list[str] = []
    if body.model:
        try:
            schema = await state.metadata.cached_settings_schema()
            found = await paste_reader.read(state.llm, body.text, body.model, schema)
        except paste_reader.Unreadable as exc:
            raise refuse(502, "paste_unreadable", str(exc)) from exc
        drafts, model, tokens = found["alphas"], found["model"], found["tokens"]
        if not drafts:
            problems.append(f"{model} found no Alpha in the text.")
    else:
        drafts = [d | {"verbatim": True} for d in paste_alphas.parse(body.text)]
        model, tokens = None, 0
        if not drafts:
            problems.append(
                "No Alpha found. Without a model, each one must start with a line reading "
                '"Alpha Expression:". Choose a model to read any layout.'
            )
    return ReadAlphas(
        alphas=[PasteDraft.model_validate(d) for d in drafts],
        model=model,
        tokens=tokens,
        seconds=round(time.monotonic() - started, 1),
        problems=problems,
    )


async def _paste_plan(state: Any, body: PasteRequest) -> dict[str, Any]:
    fill = paste_alphas.Fill(**body.fill.model_dump())
    drafts = [d.model_dump() for d in body.alphas]
    found = await paste_alphas.plan(
        await _schema(state), state.queries, drafts, fill, random.Random(body.seed)
    )
    problems: list[str] = []
    if not found["alphas"]:
        problems.append("No Alpha to run. Read the text first.")
    elif not found["requests"]:
        problems.append("None of the Alphas can run as they are.")
    elif len(found["requests"]) > MAX_SIMULATIONS:
        problems.append(f"At most {MAX_SIMULATIONS:,} simulations can run in one task.")
    read = {a["number"]: paste_alphas.fields_of(a["expression"]) for a in found["alphas"]}
    regions = {str(r["settings"].get("region")) for a in found["alphas"] for r in a["runs"]}
    described = {
        region: await state.queries.described(
            sorted(
                {
                    f
                    for a in found["alphas"]
                    if any(r["settings"].get("region") == region for r in a["runs"])
                    for f in read[a["number"]]
                }
            ),
            region,
        )
        for region in regions
    }
    for a in found["alphas"]:
        known: dict[str, Any] = {}
        for run in a["runs"]:
            known |= described.get(str(run["settings"].get("region")), {})
        a["categories"] = sorted(
            {str(c) for f in read[a["number"]] if (c := (known.get(f) or {}).get("category_name"))}
        )
    return found | {"problems": problems}


@router.post("/paste-alphas/preview")
async def paste_preview(body: PasteRequest, state: State) -> PastePlan:
    """Every read Alpha, the simulations it runs and why any cannot. Free: simulates nothing.
    What is explored is drawn from ``seed``, so the task queues what the preview showed."""
    found = await _paste_plan(state, body)
    return PastePlan.model_validate(
        found | {"simulations": len(found["requests"]), "maxCores": state.engine.slots}
    )


@router.post("/paste-alphas/tasks", status_code=201)
async def paste_task(body: PasteRequest, state: State) -> AddedTask:
    """Queue every simulation the read Alphas can run, ordered to finish soonest."""
    found = await _paste_plan(state, body)
    if found["problems"]:
        raise refuse(422, "paste_alphas_blocked", found["problems"][0])
    requests = found["requests"]
    first = requests[0].settings
    return await add_study(
        state,
        now=utcnow(),
        sampler=PASTE_ALPHAS,
        params=PasteParams(
            region=first.region,
            delay=first.delay,
            markets=len({markets_of(r) for r in requests}),
            cores=body.cores,
        ),
        simulations=len(requests),
        batch_size=(body.cores + 1) * MULTI_SIMULATION_SIZE,
        template_source=body.source
        or "\n\n".join(a["expression"] for a in found["alphas"] if a["runs"]),
        template_name=f"Paste Alphas · {len(found['alphas'])} Alphas",
        seeds=settings_sampler.seed_trials(requests),
    )


def markets_of(request: Any) -> tuple[str, int, str]:
    return request.settings.region, request.settings.delay, request.settings.universe


class PasteResults(CopiedAlphas):
    alphas: int
    failed: int
    waiting: int
    downloading: int


@router.post("/paste-alphas/tasks/{task_id}/copy")
async def paste_copy(task_id: int, state: State) -> PasteResults:
    """The task's results as Copy Alphas writes them, each with its checks, then the
    simulations that failed with BRAIN's reason. No glossaries: the LLM already has them."""
    async with state.db.session() as session:
        row = await session.get(Study, task_id)
        if row is None or row.sampler != PASTE_ALPHAS:
            raise refuse(404, "not_found", "No Paste Alphas task with that id.")
        trials = (
            await session.scalars(
                select(Trial).where(Trial.study_id == task_id).order_by(Trial.number)
            )
        ).all()
    full_runs = {
        int(t.params["fullOf"]): t for t in trials if (t.params or {}).get("fullOf") is not None
    }
    alpha_ids: list[str] = []
    failures: list[dict[str, Any]] = []
    waiting = 0
    for trial in trials:
        if (trial.params or {}).get("fullOf") is not None:
            continue
        full = full_runs.get(trial.number)
        alpha_id = (full.alpha_id if full is not None else None) or trial.alpha_id
        if alpha_id:
            alpha_ids.append(alpha_id)
        elif trial.state == TrialState.FAIL:
            failures.append(
                {"expression": trial.expression, "settings": trial.settings, "error": trial.message}
            )
        elif trial.state != TrialState.PRUNED or trial.message == settings_sampler.PENDING_SEND:
            waiting += 1
    stored = await state.alphas.by_ids(alpha_ids)
    lacking = [
        a
        for a in await state.alphas.lacking_series(alpha_ids)
        if (stored.get(a) or {}).get("region") != REGION_AGNOSTIC_REGION
        and (stored.get(a) or {}).get("simulation_mode") != QUICK_MODE
    ]
    state.backfill.schedule_returns(lacking)
    copied = await copied_alphas(state, alpha_ids, glossaries=False, failures=failures)
    return PasteResults(
        text=copied.text,
        unsynced=copied.unsynced,
        alphas=len(alpha_ids),
        failed=len(failures),
        waiting=waiting,
        downloading=len(lacking),
    )
