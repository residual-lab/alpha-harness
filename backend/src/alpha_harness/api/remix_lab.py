"""LLM Remix Lab: a parent Alpha, the axes to search along, a model, cores and simulations,
then add the task to Tasks.

Nothing here calls the LLM or simulates; the preview reads the parent from BRAIN and the
catalog, and shows the exact first prompt.
"""

import time
from typing import Any

from fastapi import APIRouter
from pydantic import BaseModel, Field

from ..brain.platform import DEFAULT_TRUNCATION
from ..db.models import utcnow
from ..labs import power_pool, remix, search
from ..labs.launch import NO_SIMULATIONS, OPERATORS_UNREAD, AddedTask, account_operators, add_study
from ..labs.params import LLM_REMIX_LAB, RemixParams
from ..llm.prompts import LLM_REMIX_LAB as SYSTEM
from ..llm.text import estimate_tokens
from ..schemas import Out
from ..tools.correlation_breaker import held_settings
from ..vault.yields import verdict
from .deps import State, refuse
from .power_pool_lab import PowerPoolPrompt
from .tools import alpha_id_of
from .vault import AlphaSettings

router = APIRouter(prefix="/api/remix-lab", tags=["remix-lab"])

BODY_SECONDS = 120.0
_bodies: dict[str, tuple[float, dict[str, Any]]] = {}


class RemixRequest(BaseModel):
    alpha_id: str = Field(min_length=1, max_length=10_000)
    axes: list[str] = Field(default_factory=lambda: list(remix.AXES), max_length=20)
    tiers: list[str] = Field(default_factory=lambda: list(remix.TIERS), max_length=10)
    promote_below: float = Field(default=0.7, ge=0.3, le=0.95)
    model: str | None = None
    only_model: bool = False
    idea: str = Field(default="", max_length=2000)
    cores: int = Field(default=search.MAX_CORES, ge=1, le=search.MAX_CORES)
    simulations: int = Field(default=0, ge=0, le=search.MAX_SIMULATIONS)


class ParentField(Out):
    field: str
    dataset: str | None
    subcategory: str | None
    category: str | None
    type: str | None
    description: str


class RemixAxis(Out):
    id: str
    label: str


class RemixTier(Out):
    tier: str
    fields: int


class RemixPreview(Out):
    alpha_id: str
    expression: str
    settings: AlphaSettings
    stats: dict[str, float]
    verdict: str | None
    parent_fields: list[ParentField]
    axes: list[RemixAxis]
    tiers: list[RemixTier]
    markets: int
    operators: int
    llm_calls: int
    prompt: PowerPoolPrompt | None
    problems: list[str]
    warnings: list[str]


async def _alpha_body(state: Any, alpha_id: str) -> dict[str, Any]:
    """The parent's BRAIN body, read once for :data:`BODY_SECONDS`: the preview runs again
    on every change to the form, and the parent does not change between them."""
    now = time.monotonic()
    kept = _bodies.get(alpha_id)
    if kept is not None and now - kept[0] < BODY_SECONDS:
        return kept[1]
    found = await state.endpoints.alpha_body(alpha_id)
    _bodies.clear()
    _bodies[alpha_id] = (now, found)
    return found


async def _plan(body: RemixRequest, state: Any) -> dict[str, Any]:
    alpha_id = alpha_id_of(body.alpha_id)
    parent = await remix.parent_from(state.queries, alpha_id, await _alpha_body(state, alpha_id))
    problems = list(parent.problems)
    warnings: list[str] = []
    judged = verdict(parent.checks) if parent.checks else None
    if parent.expression and judged not in ("submittable", "pending"):
        warnings.append(
            "BRAIN does not judge this Alpha submittable"
            + (f" ({judged})" if judged else "")
            + ". Its children start from a weaker place; a submittable parent searches best."
        )

    operators = await account_operators(state, refresh=False)
    if not operators:
        problems.append(OPERATORS_UNREAD)
    metadata = state.metadata
    schema = await metadata.cached_settings_schema() or await metadata.refresh_metadata()
    models = {m["ref"]: m for m in await state.llm.runnable()}
    ref = body.model or next(iter(models), "")
    info = state.llm.registry.get(ref)
    if not ref:
        problems.append("No model is set up. Set one up under LLM Integration › Models.")
    elif info is None:
        problems.append(f"{ref} is not set up. Set it up under LLM Integration › Models.")
    elif info.ref not in models:
        problems.append(f"{info.id} can't run: no enabled Key for it. Add one in LLM Integration.")

    axes = [a for a in remix.AXES if a in set(body.axes)]
    tiers = [t for t in remix.TIERS if t in set(body.tiers)]
    if not axes:
        problems.append("Allow at least one axis.")
    if "fields" in axes and not tiers:
        problems.append("Choose where new fields may come from.")

    counts = dict.fromkeys(tiers, 0)
    markets = 0
    prompt = None
    if parent.expression and not parent.problems:
        run = RemixParams(
            region=str(parent.settings.get("region") or ""),
            delay=int(parent.settings.get("delay") or 0),
            axes=axes,
            tiers=tiers,
            idea=body.idea.strip(),
        )
        root = remix.Origin(
            None, parent.expression, remix.held(parent.settings), parent.stats, None, 0
        )
        menu = await remix.field_menu(state.catalog, root.settings, parent, root, tiers)
        for f in menu:
            counts[f.tier] = counts.get(f.tier, 0) + 1
        by = await remix.markets_of(state.queries, root)
        markets = sum(len(universes) for universes in by.values())
        lines = remix.market_lines(schema, by) if schema and "settings" in axes else []
        if ("fields" in axes or "composition" in axes) and not menu:
            warnings.append(
                f"No other field near its own is downloaded in {remix.short(root.settings)}. "
                "Download its datasets' neighbours in Data to search fields."
            )
        if info is not None and operators:
            user, _ = remix.user_prompt(
                parent, root, run, operators, lines, menu, "None yet.", 0, info.prompt_tokens
            )
            prompt = {"system": SYSTEM, "user": user, "tokens": estimate_tokens(SYSTEM + user)}

    calls = -(-body.simulations // power_pool.PER_CALL)
    left = models[info.ref]["remainingToday"] if info and info.ref in models else None
    if info is not None and left is not None and calls > left:
        warnings.append(
            f"About {calls:,} LLM calls; {info.id} has {left:,} left today, "
            f"so the task waits for its day to reset at midnight, {info.reset_timezone}."
        )
    return {
        "alphaId": alpha_id,
        "expression": parent.expression,
        "settings": held_settings(parent.settings),
        "rawSettings": parent.settings,
        "stats": parent.stats,
        "verdict": judged,
        "parentFields": [
            {
                "field": f.id,
                "dataset": f.dataset,
                "subcategory": f.subcategory,
                "category": f.category,
                "type": f.type,
                "description": f.description,
            }
            for f in parent.fields
        ],
        "axes": [{"id": a, "label": label} for a, label in remix.AXES.items()],
        "tiers": [{"tier": t, "fields": n} for t, n in counts.items()],
        "chosenAxes": axes,
        "chosenTiers": tiers,
        "markets": markets,
        "operators": len(operators),
        "llmCalls": calls,
        "prompt": prompt,
        "problems": problems,
        "warnings": warnings,
        "model": info.ref if info else ref,
    }


@router.post("/preview")
async def preview(body: RemixRequest, state: State) -> RemixPreview:
    """The parent, the space around it and what a task would send. Free: no LLM call, no
    simulation."""
    return RemixPreview.model_validate(await _plan(body, state))


@router.post("/tasks", status_code=201)
async def add_task(body: RemixRequest, state: State) -> AddedTask:
    if body.simulations < 1:
        raise refuse(422, "no_simulations", NO_SIMULATIONS)
    plan = await _plan(body, state)
    if plan["problems"]:
        raise refuse(422, "remix_blocked", plan["problems"][0])
    settings = plan["settings"]
    truncation = settings["truncation"]
    return await add_study(
        state,
        now=utcnow(),
        sampler=LLM_REMIX_LAB,
        params=RemixParams(
            region=str(settings["region"] or ""),
            delay=int(settings["delay"] or 0),
            alpha_id=plan["alphaId"],
            expression=plan["expression"],
            parent_settings=plan["rawSettings"],
            universe=str(settings["universe"] or ""),
            neutralization=str(settings["neutralization"] or ""),
            decay=int(settings["decay"] or 0),
            truncation=DEFAULT_TRUNCATION if truncation is None else float(truncation),
            stats=plan["stats"],
            axes=plan["chosenAxes"],
            tiers=plan["chosenTiers"],
            promote_below=body.promote_below,
            model=plan["model"],
            only_model=body.only_model,
            idea=body.idea.strip(),
            cores=body.cores,
            llm={"calls": 0},
        ),
        simulations=body.simulations,
        batch_size=body.cores * 10,
        template_source=plan["expression"],
        template_name=f"LLM Remix Lab · {plan['alphaId']}",
    )
