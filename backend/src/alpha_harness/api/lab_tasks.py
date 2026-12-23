"""Tasks: what the labs added, run from one place.

A lab only adds a task. Here a task runs: it waits until its cores fit in the free slots,
runs until its simulations are spent, across days if it has to, and can be paused,
stopped, changed or removed. Search Lab, Template Lab and Evolution Lab add scheduler.
"""

import asyncio
import contextlib
import itertools
import math
from collections import Counter
from functools import partial
from typing import Annotated, Any, Literal

import msgspec
import structlog
from fastapi import APIRouter, Query, Response
from pydantic import BaseModel, Field
from sqlalchemy import case, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer

from ..brain.errors import BrainError, BrainRateLimited
from ..brain.platform import (
    MULTI_SIMULATION_SIZE,
    POWER_POOL_CORRELATION_CEILING,
    POWER_POOL_ESCAPE,
    REGION_AGNOSTIC_REGION,
    SIMULATION_SLOTS,
    SUPER_ALPHA_SLOTS,
)
from ..db.models import (
    BrainCache,
    SimStatus,
    SimulationRecord,
    Study,
    StudyStatus,
    TaskQuota,
    Trial,
    TrialState,
    utcnow,
)
from ..db.sqlite import loads
from ..engine.lifecycle import SLOT_COST, resource_failure, simulation_error
from ..labs import scheduler, search
from ..labs.objectives import FAILURE, OBJECTIVES, StudyNotFoundError
from ..labs.params import (
    CORRELATION_BREAKER,
    FIELDS_SAMPLER,
    LLM_REMIX_LAB,
    SEARCH_SAMPLER,
    SETTINGS_SAMPLER,
    SUPER_LAB,
    TASK_SAMPLERS,
    TEMPLATE_SAMPLER,
    task_params,
)
from ..labs.study import ranked
from ..schemas import Out
from ..tasks import Task
from ..tools import fields_sampler, power_pool
from ..vault.yields import checks_of, clean, gating_results, is_submitted
from .deps import State, refuse

log = structlog.get_logger(__name__)

router = APIRouter(prefix="/api/lab-tasks", tags=["lab-tasks"])

ONE_EXPRESSION = frozenset({SETTINGS_SAMPLER, CORRELATION_BREAKER, FIELDS_SAMPLER, LLM_REMIX_LAB})

RUNNABLE = (StudyStatus.IDLE, StudyStatus.PAUSED, StudyStatus.FAILED)
FINISHED = (StudyStatus.COMPLETE, StudyStatus.FAILED)


class TaskChange(BaseModel):
    cores: int | None = Field(default=None, ge=1, le=SIMULATION_SLOTS)
    simulations: int | None = Field(default=None, ge=1, le=search.MAX_SIMULATIONS)


class TaskName(BaseModel):
    name: str | None = Field(default=None, max_length=128)


class Failure(Out):
    reason: str
    count: int


MAX_REASONS = 3


def _reason(message: str | None) -> str:
    return simulation_error(message) or "BRAIN gave no reason."


class LabTask(Out):
    id: int
    name: str | None
    lab: str
    lab_name: str
    template_name: str | None
    template: str | None
    status: StudyStatus
    stopping: bool
    message: str | None
    region: str | None
    delay: int | None
    alpha_id: str | None = None
    markets: int | None = None
    truncation: float | None = None
    truncation_agent: bool = False
    nan_handling: str | None = None
    test_period: str | None = None
    expression: str | None = None
    universe: str | None
    seeds: int
    population: int | None
    mutation_rate: float | None
    decay: int | None
    visualization: bool = False
    decays: list[int] = Field(default_factory=list[int])
    cores: int
    dataset_ids: list[str]
    fields: int
    target: int
    simulated: int
    cached: int
    full_runs: int = 0
    queued: int
    running: int
    failed: int
    resource_retries: int
    failures: list[Failure]
    best: float | None
    objective_label: str
    created_at: str | None
    queued_at: str | None = None
    started_at: str | None
    finished_at: str | None
    llm_models: dict[str, int] = Field(default_factory=dict[str, int])
    remix_axes: dict[str, dict[str, int]] = Field(default_factory=dict[str, dict[str, int]])


class LabTasks(Out):
    slots: int
    tasks: list[LabTask]


class TaskRemoved(Out):
    removed: int


class RankedAlpha(Out):
    trial_id: int
    number: int
    alpha_id: str | None
    expression: str | None
    settings: dict[str, Any] | None
    value: float
    sharpe: float | None
    fitness: float | None
    turnover: float | None
    returns: float | None
    drawdown: float | None
    margin: float | None
    long_count: int | None = None
    short_count: int | None = None
    after_cost_sharpe: float | None = None
    test_sharpe: float | None = None
    test_fitness: float | None = None
    train_sharpe: float | None = None
    prod_correlation: float | None = None
    failed_checks: list[str]
    refused_by: list[str]
    submitted: bool = False
    submittable: bool
    pending: bool = False
    quick: bool = False
    errored: bool = False
    limits: dict[str, float] = Field(default_factory=dict)


class WorkflowStarted(Out):
    task_id: str


class AlphaIds(BaseModel):
    """An explicit set of Alphas, for the panes that are not one task's results."""

    alpha_ids: list[str] = Field(min_length=1, max_length=20_000, alias="alphaIds")

    model_config = {"populate_by_name": True}


class PowerPoolRow(Out):
    """One of the task's Alphas, against the submitted Power Pool of its own region."""

    alpha_id: str
    region: str
    universe: str | None
    delay: int | None
    sharpe: float | None
    correlation: float | None
    against: int
    closest: str | None
    closest_sharpe: float | None
    needed: float | None
    verdict: Literal["clear", "beats", "blocked", "unmeasured"]


class PowerPoolScope(Out):
    """One region: the pool its Alphas are measured against."""

    region: str
    pool: list[str]
    pool_without_pnl: list[str]
    pool_no_pnl_on_brain: list[str]


class PowerPoolCorrelation(Out):
    """What the Power Pool panel shows for one task."""

    ceiling: float
    sharpe_edge: float
    pool_size: int
    power_pool_alphas: int
    other_alphas: int
    without_pnl: list[str]
    rows: list[PowerPoolRow]
    scopes: list[PowerPoolScope]


async def _rows(state: Any) -> list[Study]:
    """Every task, without its parameters and source: megabytes for a Search Lab space or a
    long paste, and the list is read every few seconds. :func:`_setups` reads what it shows."""
    async with state.db.session() as session:
        return list(
            (
                await session.scalars(
                    select(Study)
                    .options(defer(Study.sampler_params), defer(Study.template_source))
                    .where(Study.sampler.in_(TASK_SAMPLERS))
                    .order_by(Study.id.desc())
                )
            ).all()
        )


async def _one(state: Any, task_id: int) -> Study:
    row = await state.optimizer.get(task_id)
    if row is None or row.sampler not in TASK_SAMPLERS:
        raise StudyNotFoundError(task_id)
    return row


_SETTLED_PROGRESS: dict[int, tuple[tuple[Any, ...], dict[str, Any]]] = {}
SETTLED = (StudyStatus.COMPLETE, StudyStatus.PAUSED, StudyStatus.FAILED, StudyStatus.IDLE)


async def _progress(state: Any, rows: list[Study]) -> dict[int, dict[str, Any]]:
    """Trials by state, trials answered for free, and the best value per task, counted in SQL.

    A long task holds tens of thousands of trials; reading them all to count them would
    slow the list down with every day the task runs. A settled task is counted once.
    """
    out: dict[int, dict[str, Any]] = {}
    ids: set[int] = set()
    for row in rows:
        kept = _SETTLED_PROGRESS.get(row.id)
        if kept is not None and kept[0] == _settled_key(row):
            out[row.id] = kept[1]
        else:
            out[row.id] = {"states": {}, "free": 0, "fullRuns": 0, "best": None, "failures": {}}
            ids.add(row.id)
    if not ids:
        return out
    value = Trial.score
    answered = Trial.state.in_([TrialState.COMPLETE, TrialState.FAIL])
    async with state.db.session() as session:
        states = await session.execute(
            select(Trial.study_id, Trial.state, func.count())
            .where(Trial.study_id.in_(ids))
            .group_by(Trial.study_id, Trial.state)
        )
        for study_id, trial_state, n in states.all():
            out[study_id]["states"][str(trial_state)] = int(n)
        counted = await session.execute(
            select(
                Trial.study_id,
                func.count().filter(answered, Trial.message == scheduler.FREE),
                func.count().filter(
                    answered,
                    or_(Trial.message.is_(None), Trial.message != scheduler.FREE),
                    scheduler.full_run(),
                ),
                func.max(value).filter(
                    Trial.state == TrialState.COMPLETE,
                    value > FAILURE,
                    or_(Trial.generation.is_(None), Trial.generation != 0),
                ),
            )
            .where(Trial.study_id.in_(ids))
            .group_by(Trial.study_id)
        )
        for study_id, free, full_runs, best in counted.all():
            out[study_id]["free"] = int(free or 0)
            out[study_id]["fullRuns"] = int(full_runs or 0)
            out[study_id]["best"] = None if best is None else float(best)
        failures = await session.execute(
            select(Trial.study_id, Trial.message, func.count())
            .where(Trial.study_id.in_(ids), Trial.state == TrialState.FAIL)
            .group_by(Trial.study_id, Trial.message)
        )
        for study_id, message, n in failures.all():
            found = out[study_id]["failures"]
            found[_reason(message)] = found.get(_reason(message), 0) + int(n)
        for row in rows:
            if (
                row.id in ids
                and row.sampler == FIELDS_SAMPLER
                and row.status == StudyStatus.FAILED
                and any(map(resource_failure, out[row.id]["failures"]))
            ):
                out[row.id]["retries"] = len(await fields_sampler.resource_retries(session, row))
        running = {r.task: r.id for r in rows if r.status == StudyStatus.RUNNING}
        if running:
            for task in await session.scalars(
                select(TaskQuota.name).where(
                    TaskQuota.name.in_(running), TaskQuota.individual.is_(True)
                )
            ):
                out[running[task]]["individual"] = True
        if running and not state.engine.lend_idle_cores:
            queued = await session.execute(
                select(SimulationRecord.task, func.min(SLOT_COST))
                .where(
                    SimulationRecord.task.in_(running),
                    SimulationRecord.status == SimStatus.QUEUED,
                )
                .group_by(SimulationRecord.task)
            )
            for task, cost in queued:
                out[running[task]]["minimum"] = cost
    for row in rows:
        states = out.get(row.id, {}).get("states", {})
        out_on_brain = states.get(TrialState.QUEUED, 0) + states.get(TrialState.RUNNING, 0)
        if row.id in ids and row.status in SETTLED and not out_on_brain:
            _SETTLED_PROGRESS[row.id] = (_settled_key(row), out[row.id])
    return out


def _settled_key(row: Study) -> tuple[Any, ...]:
    return (row.status, row.max_trials, row.updated_at)


def _fields(space: Any) -> int:
    """Fields a task searches: its pool, or each variable's for a typed Template Lab template."""
    if not isinstance(space, dict):
        return 0
    pooled = len(space.get("fields") or {})
    variables = space.get("variables")
    if pooled or not isinstance(variables, list):
        return pooled
    return sum(len(v.get("fields") or {}) for v in variables if isinstance(v, dict))


def _setup(sampler: str, source: str, params: dict[str, Any]) -> dict[str, Any]:
    """What a task's entry reads from its parameters and source."""
    space = params.get("space")
    searched = space.get("decays") if isinstance(space, dict) else None
    decays = params.get("decays") or (searched if searched and len(searched) > 1 else [])
    return {
        "template": source if sampler == TEMPLATE_SAMPLER else None,
        "stopping": bool(params.get("stopping")),
        "region": params.get("region"),
        "delay": params.get("delay"),
        "universe": params.get("universe"),
        "seeds": len(params.get("seeds") or []),
        "population": params.get("population"),
        "mutationRate": params.get("mutationRate"),
        "decay": None if decays else params.get("decay"),
        "decays": decays,
        "visualization": bool(params.get("visualization")),
        "alphaId": params.get("alphaId"),
        "markets": params.get("markets"),
        "truncation": params.get("truncation"),
        "truncationAgent": bool(params.get("truncationAgent")),
        "nanHandling": params.get("nanHandling"),
        "testPeriod": params.get("testPeriod"),
        "expression": source if sampler in ONE_EXPRESSION else None,
        "cores": params.get("cores") or 1,
        "datasetIds": params.get("datasetIds") or [],
        "fields": _fields(params.get("space")),
        "llmModels": (params.get("llm") or {}).get("byModel") or {},
        "remixAxes": (params.get("llm") or {}).get("axes") or {},
        "queuedAt": params.get("queuedAt"),
    }


_SETUPS: dict[int, tuple[Any, dict[str, Any]]] = {}


async def _setups(state: Any, rows: list[Study]) -> dict[int, dict[str, Any]]:
    """Each of ``rows``' :func:`_setup`. A task deleted since they were read may be missing."""
    changed = [r.id for r in rows if r.id not in _SETUPS or _SETUPS[r.id][0] != r.updated_at]
    if not changed:
        return {r.id: _SETUPS[r.id][1] for r in rows}
    source = case(
        (Study.sampler.in_(ONE_EXPRESSION | {TEMPLATE_SAMPLER}), Study.template_source),
        else_="",
    )

    def decode(batch: list[Any]) -> dict[int, tuple[Any, dict[str, Any]]]:
        return {
            task_id: (updated, _setup(sampler, text, loads(raw) or {}))
            for task_id, updated, sampler, text, raw in batch
        }

    async with state.db.session() as session:
        for chunk in itertools.batched(changed, 32, strict=False):
            batch = await session.execute(
                select(
                    Study.id,
                    Study.updated_at,
                    Study.sampler,
                    source,
                    scheduler.raw_json(Study.sampler_params),
                ).where(Study.id.in_(chunk))
            )
            _SETUPS.update(await asyncio.to_thread(decode, list(batch)))
    return {r.id: _SETUPS[r.id][1] for r in rows if r.id in _SETUPS}


def _task(row: Study, progress: dict[str, Any], setup: dict[str, Any] | None = None) -> LabTask:
    """A task's entry; ``setup`` is its :func:`_setup`, read from ``row`` when not given."""
    states = progress["states"]
    told = states.get(TrialState.COMPLETE, 0) + states.get(TrialState.FAIL, 0)
    template = row.sampler == TEMPLATE_SAMPLER
    objective = OBJECTIVES.get((row.objectives or ["sharpe"])[0], OBJECTIVES["sharpe"])
    if setup is None:
        setup = _setup(row.sampler, row.template_source, row.sampler_params or {})
    message = row.message
    retries = progress.get("retries", 0)
    if progress.get("individual") and not message:
        message = (
            "BRAIN reported excessive resource use in a batch. "
            "This task is sending the remaining simulations individually."
        )
    if row.status == StudyStatus.FAILED and any(map(resource_failure, progress["failures"])):
        if retries:
            message = (
                f"BRAIN reported excessive resource use. Retry up to {retries} simulations "
                "individually within the remaining task target."
            )
        elif message and message.startswith("None of its"):
            message = (
                "No Alpha scored. BRAIN reported excessive resource use. "
                "Try a simpler expression or shorter lookbacks."
            )
    minimum = progress.get("minimum", 1)
    if minimum > int(setup["cores"]):
        message = f"Edit this task to give its queued simulations at least {minimum} cores."
    return LabTask.model_validate(
        setup
        | {
            "id": row.id,
            "name": row.label,
            "lab": row.sampler,
            "labName": TASK_SAMPLERS.get(row.sampler, row.sampler),
            "templateName": row.template_name if template else None,
            "status": row.status,
            "message": message,
            "target": row.max_trials,
            "simulated": told - progress["free"] - progress["fullRuns"],
            "cached": progress["free"],
            "fullRuns": progress["fullRuns"],
            "queued": states.get(TrialState.QUEUED, 0),
            "running": states.get(TrialState.RUNNING, 0),
            "failed": states.get(TrialState.FAIL, 0),
            "resourceRetries": retries,
            "failures": [
                {"reason": reason, "count": n}
                for reason, n in sorted(progress["failures"].items(), key=lambda kv: -kv[1])[
                    :MAX_REASONS
                ]
            ],
            "best": progress["best"],
            "objectiveLabel": objective.label,
            "createdAt": row.created_at.isoformat() if row.created_at else None,
            "startedAt": row.started_at.isoformat() if row.started_at else None,
            "finishedAt": row.finished_at.isoformat() if row.finished_at else None,
        }
    )


async def _payload(state: Any, task_id: int) -> LabTask:
    row = await _one(state, task_id)
    return _task(row, (await _progress(state, [row]))[row.id])


@router.get("")
async def list_tasks(state: State) -> LabTasks:
    """Every task, newest first, and the slots they share."""
    rows = await _rows(state)
    progress = await _progress(state, rows)
    setups = await _setups(state, rows)
    return LabTasks(
        slots=state.engine.slots,
        tasks=[_task(r, progress[r.id], setups[r.id]) for r in rows if r.id in setups],
    )


async def _prepare_run(session: AsyncSession, row: Study, retry_resources: int) -> None:
    sweep = row.status == StudyStatus.FAILED and row.sampler == FIELDS_SAMPLER
    if retry_resources:
        candidates = await fields_sampler.resource_retries(session, row) if sweep else []
        if len(candidates) != retry_resources:
            raise refuse(409, "retry_changed", "Refresh Tasks to check what can retry.")
        await fields_sampler.retry_individually(session, row, candidates)
    if row.status not in (StudyStatus.FAILED, StudyStatus.PAUSED):
        return
    reasons = await session.scalars(
        select(Trial.message)
        .where(Trial.study_id == row.id, Trial.state == TrialState.FAIL)
        .distinct()
    )
    if any(map(resource_failure, reasons)):
        if sweep and not retry_resources:
            unfinished = await session.scalar(
                select(Trial.id)
                .where(Trial.study_id == row.id, Trial.state != TrialState.FAIL)
                .limit(1)
            )
            if unfinished is None:
                raise refuse(
                    409,
                    "sweep_exhausted",
                    "No variants remain. Use Retry individually if available or "
                    "start a new sweep with a simpler Alpha.",
                )
        quota = await session.get(TaskQuota, row.task)
        if quota is None:
            quota = TaskQuota(name=row.task, max_slots=0)
            session.add(quota)
        quota.individual = True
    row.message = None
    row.finished_at = None


async def queue_tasks(state: Any, ids: list[int], *, retry_resources: int = 0) -> None:
    """Hand tasks to the scheduler. Each starts as soon as its cores fit."""
    queued_at = utcnow().isoformat()
    async with contextlib.AsyncExitStack() as stack:
        for task_id in sorted(ids):
            await stack.enter_async_context(state.optimizer.lock(task_id))
        async with state.db.session() as session:
            for task_id in ids:
                row = await session.get(Study, task_id)
                if row is not None and row.status in RUNNABLE:
                    await _prepare_run(session, row, retry_resources)
                    row.status = StudyStatus.QUEUED
                    params = task_params(row)
                    if row.sampler == TEMPLATE_SAMPLER and not state.engine.lend_idle_cores:
                        minimum = scheduler.minimum_cores(params.region)
                        if params.cores < minimum:
                            params.cores = minimum
                            row.batch_size = minimum * MULTI_SIMULATION_SIZE
                    params.queued_at = queued_at
                    row.sampler_params = params.dump()
            await session.commit()
    await scheduler.start_waiting(state.optimizer)
    await state.optimizer.notify()


@router.post("/run-all")
async def run_all(state: State) -> LabTasks:
    """Run every task not started yet, oldest first. What does not fit waits its turn."""
    fresh = sorted(r.id for r in await _rows(state) if r.status == StudyStatus.IDLE)
    await queue_tasks(state, fresh)
    return await list_tasks(state)


@router.post("/power-pool-workflow", status_code=202)
async def power_pool_workflow(body: AlphaIds, state: State) -> WorkflowStarted:
    """Narrow these Alphas in three steps, each on what the one before kept: unsubmitted, then
    no check FAIL or ERROR, then Power Pool Correlation passed. The survivors get After-Cost
    Sharpe.

    PnL alone decides Power Pool Correlation, so it comes first: two requests per Alpha (BRAIN
    answers the first with a Retry-After while it builds the series), and only in a region
    where a submitted Power Pool Alpha exists to collide with. Turnover and yearly-stats, one
    each, follow only for the Alphas that pass: After-Cost Sharpe on one the Power Pool
    refuses is requests spent on nothing. None of it spends quota.
    """
    alpha_ids = list(dict.fromkeys(body.alpha_ids))

    async def work(task: Task) -> str:
        stored = await state.alphas.by_ids(alpha_ids)
        unsubmitted = [a for a in alpha_ids if a in stored and not is_submitted(stored[a])]
        survivors = [a for a in unsubmitted if clean(checks_of(stored[a].get("checks")))]
        judged = [a for a in survivors if power_pool.is_power_pool(stored[a])]
        pool = await _pool_members(state)
        wanted = {power_pool.scope_of(stored[a]) for a in judged}
        contested = ({power_pool.scope_of(r) for r in pool.values()} & wanted) - {None}
        need = [a for a in judged if power_pool.scope_of(stored[a]) in contested] + [
            a for a, r in pool.items() if power_pool.scope_of(r) in contested
        ]
        failed = await state.backfill.fetch_each(
            task, await state.alphas.lacking_pnl(need), state.backfill.fetch_pnl, what="PnL"
        )
        found = await _power_pool(state, judged)
        passed = [r.alpha_id for r in found.rows if r.verdict in SATISFIED]
        failed += await state.backfill.fetch_each(
            task,
            await state.alphas.lacking_series(passed),
            state.backfill.fetch_returns,
            what="Turnover",
        )
        detail = (
            f"{len(unsubmitted)} Unsubmitted Alphas → {len(survivors)} with no Checks FAIL or "
            f"ERROR → {len(passed)} Pass Power Pool Correlation"
        )
        return detail + (f". {len(failed)} could not be downloaded" if failed else "")

    try:
        started = await state.backfill.start_job("power-pool-workflow", "Power Pool Workflow", work)
    except RuntimeError as exc:
        raise refuse(409, "already_running", str(exc)) from exc
    return WorkflowStarted(task_id=started)


PROD_WAIT = 300.0
PAUSED_WAIT = 10.0


def _prod_key(alpha_id: str) -> str:
    return f"correlation:prod:{alpha_id}"


async def _prod_correlations(
    state: State, alpha_ids: list[str], checks: dict[str, list[dict[str, Any]]]
) -> dict[str, float]:
    """Production Correlation where BRAIN has given one: a kept answer from its correlation
    check, else the PROD_CORRELATION submission check."""
    known: dict[str, float] = {}
    for alpha_id, rows in checks.items():
        for check in rows:
            value = check.get("value")
            if check.get("name") == "PROD_CORRELATION" and isinstance(value, int | float):
                known[alpha_id] = float(value)
    async with state.db.session() as session:
        for chunk in itertools.batched(alpha_ids, TRIAL_CHUNK, strict=False):
            kept = await session.execute(
                select(BrainCache.key, func.json_extract(BrainCache.body, "$.max")).where(
                    BrainCache.key.in_([_prod_key(a) for a in chunk])
                )
            )
            for key, value in kept.tuples():
                if isinstance(value, int | float):
                    known[key.removeprefix(_prod_key(""))] = float(value)
    return known


@router.post("/prod-correlation", status_code=202)
async def check_prod_correlation(body: AlphaIds, state: State) -> WorkflowStarted:
    """Ask BRAIN for the Production Correlation of each unsubmitted Alpha here it has not given
    one for, in the order sent. BRAIN limits these checks per hour, so a long list waits that
    out and takes hours. No simulation quota."""
    alpha_ids = list(dict.fromkeys(body.alpha_ids))

    async def work(task: Task) -> str:
        stored = await state.alphas.by_ids(alpha_ids)
        checks = {a: checks_of(r.get("checks")) for a, r in stored.items()}
        known = await _prod_correlations(state, list(stored), checks)
        wanted = [
            a for a in alpha_ids if a in stored and not is_submitted(stored[a]) and a not in known
        ]
        failed = 0
        for done, alpha_id in enumerate(wanted):
            progress = f"{done} of {len(wanted)}"
            await state.tasks.update(task, progress=done / len(wanted), detail=progress)
            while True:
                link = state.client.connection
                if not link.open:
                    await state.tasks.update(task, detail=f"{progress} · waiting for BRAIN")
                    await asyncio.sleep(PAUSED_WAIT)
                    continue
                try:
                    answer = await state.endpoints.correlations(alpha_id, "prod")
                except BrainRateLimited as exc:
                    if not exc.retryable:
                        raise
                    wait = min(max(exc.retry_after or 0.0, PROD_WAIT), 3600.0)
                    minutes = math.ceil(wait / 60)
                    await state.tasks.update(
                        task, detail=f"{progress} · BRAIN's hourly limit, next in {minutes} min"
                    )
                    await asyncio.sleep(wait)
                    continue
                except BrainError as exc:
                    if not state.client.connection.open:
                        continue
                    log.warning("prod_correlation.failed", alpha_id=alpha_id, error=exc.message)
                    failed += 1
                    break
                async with state.db.session() as session:
                    await session.merge(
                        BrainCache(key=_prod_key(alpha_id), body=answer, fetched_at=utcnow())
                    )
                break
        detail = f"Production Correlation for {len(wanted) - failed} Alphas"
        return detail + (f". BRAIN could not check {failed}" if failed else "")

    try:
        started = await state.backfill.start_job("prod-correlation", "Production Correlation", work)
    except RuntimeError as exc:
        raise refuse(409, "already_running", str(exc)) from exc
    return WorkflowStarted(task_id=started)


@router.post("/power-pool-workflow/stop", status_code=204)
async def stop_power_pool_workflow(state: State) -> None:
    """Stop the workflow. PnL and turnover already downloaded stay."""
    state.backfill.cancel_job("power-pool-workflow")


@router.post("/prod-correlation/stop", status_code=204)
async def stop_prod_correlation(state: State) -> None:
    """Stop asking BRAIN. Every answer already back is kept."""
    state.backfill.cancel_job("prod-correlation")


@router.post("/power-pool-correlation")
async def power_pool_correlation_for(body: AlphaIds, state: State) -> PowerPoolCorrelation:
    """The same measurement over an explicit set of Alphas, for the panes that span tasks."""
    return await _power_pool(state, body.alpha_ids)


class SubmissionPick(Out):
    """One Alpha of the simulated order, as it stood when its turn came."""

    alpha_id: str
    region: str | None
    sharpe: float | None
    after_cost_sharpe: float | None
    correlation: float | None
    closest: str | None
    verdict: str
    blocks: int


class Blocked(Out):
    alpha_id: str
    by: str
    sharpe: float | None
    passes_first: bool


class SubmissionOrder(Out):
    """Greedy submission, best After-Cost Sharpe first, worked out without submitting. A
    blocked Alpha says when submitting it before its blocker would keep both."""

    candidates: int
    picks: list[SubmissionPick]
    blocked: list[Blocked]
    unmeasured: list[str]


@router.post("/power-pool-order")
async def power_pool_order(body: AlphaIds, state: State) -> SubmissionOrder:
    """How many of these Alphas could be submitted one after another: each pick joins its
    region's Power Pool, and the rest are judged again against it, as BRAIN would after a
    submission and a Portfolio sync. Nothing is submitted and nothing is downloaded."""
    pool_meta = await _pool_members(state)
    stored = await state.alphas.by_ids(list(dict.fromkeys(body.alpha_ids)))
    candidates = {
        a: r for a, r in stored.items() if power_pool.is_power_pool(r) and not is_submitted(r)
    }
    pools: dict[str, list[str]] = {}
    for alpha_id, row in pool_meta.items():
        if (region := power_pool.scope_of(row)) is not None:
            pools.setdefault(region, []).append(alpha_id)
    meta = candidates | pool_meta
    last_days = await state.alphas.last_days([*candidates, *pool_meta])
    since = power_pool.correlation_floor(last_days, meta, pools, list(candidates))
    grid = await state.alphas.pnl_grid([*candidates, *pool_meta], since=since)
    picks, blocked, unmeasured = await asyncio.to_thread(
        power_pool.submission_order, grid, meta, list(candidates), pools, last_days=last_days
    )
    blocks = Counter(blocked.values())
    return SubmissionOrder(
        candidates=len(candidates),
        picks=[
            SubmissionPick(
                alpha_id=row["alphaId"],
                region=power_pool.scope_of(meta[row["alphaId"]]),
                sharpe=row.get("sharpe"),
                after_cost_sharpe=meta[row["alphaId"]].get("after_cost_5bps"),
                correlation=row.get("correlation"),
                closest=row.get("closest"),
                verdict=row.get("verdict", "clear"),
                blocks=blocks[row["alphaId"]],
            )
            for row in picks
        ],
        blocked=[
            Blocked(
                alpha_id=a,
                by=by,
                sharpe=meta[a].get("sharpe"),
                passes_first=power_pool.passes_first(meta, a, by),
            )
            for a, by in blocked.items()
        ],
        unmeasured=unmeasured,
    )


@router.post("/{task_id}/run")
async def run(
    task_id: int,
    state: State,
    retry_resources: Annotated[int, Query(alias="retryResources", ge=0)] = 0,
) -> LabTask:
    """Run a task, resume a paused one, or retry a failed one. It starts once its cores fit."""
    row = await _one(state, task_id)
    if row.status not in RUNNABLE:
        raise refuse(409, "not_runnable", "Only a task not started, paused or failed can run.")
    await queue_tasks(state, [task_id], retry_resources=retry_resources)
    return await _payload(state, task_id)


@router.post("/{task_id}/pause")
async def pause(task_id: int, state: State) -> LabTask:
    """Queue nothing more for now. Simulations already sent finish; the rest wait for Run."""
    await _one(state, task_id)
    if await scheduler.pause(state.optimizer, task_id) is None:
        raise refuse(409, "not_running", "Only a running or waiting task can pause.")
    return await _payload(state, task_id)


@router.post("/{task_id}/stop")
async def stop(task_id: int, state: State) -> LabTask:
    """Finish a task early. Simulations already sent still finish and are scored.

    Pressed on a task that is *already* stopping, it forces: what is out on BRAIN is
    cancelled where it can be, the trials close whatever their simulations are doing, and
    the cores come back. There is no separate button because there is no separate
    intention — the second press means the first one did not work.
    """
    row = await _one(state, task_id)
    if row.status not in (StudyStatus.RUNNING, StudyStatus.PAUSED, StudyStatus.QUEUED):
        raise refuse(409, "not_started", "Only a task that has been run can stop.")
    await scheduler.stop_task(state.optimizer, row, force=task_params(row).stopping)
    return await _payload(state, task_id)


@router.patch("/{task_id}")
async def change(task_id: int, body: TaskChange, state: State) -> LabTask:
    """Change a task's cores or simulations. A running task takes them from its next round."""
    row = await _one(state, task_id)
    if row.status in FINISHED:
        raise refuse(409, "finished", "A finished task can't change.")
    if (
        body.cores
        and row.sampler in (SEARCH_SAMPLER, TEMPLATE_SAMPLER)
        and not state.engine.lend_idle_cores
    ):
        minimum = scheduler.minimum_cores(task_params(row).region)
        if body.cores < minimum:
            raise refuse(422, "too_few_cores", f"This task needs at least {minimum} cores.")
    if body.cores and row.sampler == SUPER_LAB and body.cores > SUPER_ALPHA_SLOTS:
        raise refuse(
            422,
            "too_many_cores",
            f"BRAIN runs {SUPER_ALPHA_SLOTS} SuperAlpha simulations at once, so a Super Lab "
            f"task cannot hold {body.cores} cores.",
        )
    if body.simulations is not None and body.simulations < (
        used := await scheduler.simulations_used(state.optimizer, row.id)
    ):
        raise refuse(
            422,
            "below_spent",
            f"This task has already used {used:,} simulations, so its target can't be lower.",
        )
    cores = body.cores or scheduler.cores_of(row)
    free = await scheduler.resize_task(state.optimizer, row, cores, body.simulations)
    if free is not None:
        raise refuse(409, "no_cores", f"Only {free} more cores are free right now.")
    return await _payload(state, task_id)


@router.put("/{task_id}/name")
async def rename(task_id: int, body: TaskName, state: State) -> LabTask:
    """Name a task, whatever its state. Nothing it runs changes."""
    await _one(state, task_id)
    async with state.db.session() as session:
        await session.execute(
            update(Study).where(Study.id == task_id).values(label=(body.name or "").strip() or None)
        )
    return await _payload(state, task_id)


@router.delete("/{task_id}")
async def remove(task_id: int, state: State) -> TaskRemoved:
    """Remove a task that is not running. The Alphas it found stay in Alphas."""
    async with state.optimizer.lock(task_id):
        row = await _one(state, task_id)
        async with state.db.session() as session:
            out = await session.scalar(
                select(func.count())
                .select_from(SimulationRecord)
                .where(
                    SimulationRecord.task == row.task,
                    SimulationRecord.status.in_([SimStatus.PENDING, SimStatus.RUNNING]),
                )
            )
        if row.status in (StudyStatus.RUNNING, StudyStatus.QUEUED) or out:
            raise refuse(409, "running", "Pause or stop the task first: simulations are still out.")
        await state.engine.drop_queued(row.task)
        await state.optimizer.delete(task_id)
        await state.engine.set_quota(row.task, 0, enabled=False)
    _SETTLED_PROGRESS.pop(task_id, None)
    _SETUPS.pop(task_id, None)
    await state.optimizer.notify()
    return TaskRemoved(removed=task_id)


@router.get("/{task_id}/top", response_model=list[RankedAlpha])
async def top(
    task_id: int,
    state: State,
    limit: Annotated[int, Query(ge=1, le=5000)] = 20,
) -> Response:
    """The task's best Alphas on what it searches for. Seeds are not among them."""
    async with state.db.session() as session:
        exists = await session.scalar(
            select(Study.id).where(Study.id == task_id, Study.sampler.in_(TASK_SAMPLERS))
        )
        if exists is None:
            raise StudyNotFoundError(task_id)
        best = list(
            (
                await session.scalars(
                    select(Trial)
                    .where(
                        Trial.study_id == task_id,
                        Trial.state == TrialState.COMPLETE,
                        or_(Trial.generation.is_(None), Trial.generation != 0),
                    )
                    .order_by(Trial.score.desc(), Trial.number)
                    .limit(limit)
                )
            ).all()
        )
    stored = await state.alphas.by_ids([t.alpha_id for t in best if t.alpha_id])
    current = {a: checks_of(r.get("checks")) for a, r in stored.items() if r.get("checks")}
    current |= await state.alphas.family_checks(stored)
    prod = await _prod_correlations(state, list(stored), current)

    def encode() -> bytes:
        rows = [r | _from_vault(r["alphaId"], stored, prod) for r in ranked(best, current)]
        return msgspec.json.encode(rows)

    return Response(await asyncio.to_thread(encode), media_type="application/json")


def _from_vault(
    alpha_id: str, stored: dict[str, dict[str, Any]], prod: dict[str, float]
) -> dict[str, Any]:
    """What a ranked row adds from the vault and from BRAIN's correlation check."""
    vault = stored.get(alpha_id) or {}
    return {
        "longCount": vault.get("long_count"),
        "shortCount": vault.get("short_count"),
        "afterCostSharpe": vault.get("after_cost_5bps"),
        "testSharpe": vault.get("test_sharpe"),
        "testFitness": vault.get("test_fitness"),
        "trainSharpe": vault.get("train_sharpe"),
        "prodCorrelation": prod.get(alpha_id),
        "submitted": is_submitted(vault),
    }


SATISFIED = frozenset({"clear", "beats"})


async def _pool_members(state: State) -> dict[str, dict[str, Any]]:
    """Your submitted Power Pool Alphas, by id."""
    submitted = await state.alphas.by_ids(
        [str(r["alpha_id"]) for r in await state.alphas.submitted_members()]
    )
    return {a: r for a, r in submitted.items() if power_pool.is_power_pool(r)}


async def _power_pool(state: State, alpha_ids: list[str]) -> PowerPoolCorrelation:
    """Correlate these Alphas against the submitted Power Pool, region by region."""
    pool_meta = await _pool_members(state)
    stored = await state.alphas.by_ids(list(dict.fromkeys(alpha_ids)))
    candidates = {a: r for a, r in stored.items() if power_pool.is_power_pool(r)}
    by_region: dict[str, list[str]] = {}
    for alpha_id, r in pool_meta.items():
        region = power_pool.scope_of(r)
        if region is not None:
            by_region.setdefault(region, []).append(alpha_id)

    meta = candidates | pool_meta
    last_days = await state.alphas.last_days([*candidates, *pool_meta])
    since = power_pool.correlation_floor(last_days, meta, by_region)
    grid = await state.alphas.pnl_grid([*candidates, *pool_meta], since=since)
    has_pnl = set(grid[0])
    without_pnl: list[str] = []
    wanted: dict[str, list[str]] = {}
    unopposed: dict[str, list[str]] = {}
    for alpha_id in dict.fromkeys(alpha_ids):
        row = candidates.get(alpha_id)
        region = power_pool.scope_of(row) if row else None
        if region is None:
            continue
        if region not in by_region:
            unopposed.setdefault(region, []).append(alpha_id)
            continue
        measurable = wanted.setdefault(region, [])
        if alpha_id in has_pnl:
            measurable.append(alpha_id)
        else:
            without_pnl.append(alpha_id)

    scopes: list[PowerPoolScope] = []
    measured: list[PowerPoolRow] = [
        PowerPoolRow.model_validate(r | {"region": region})
        for region, ids in unopposed.items()
        for r in power_pool.correlate(grid, meta, ids, [], last_days=last_days)
    ]
    scopes.extend(
        PowerPoolScope(region=region, pool=[], pool_without_pnl=[], pool_no_pnl_on_brain=[])
        for region in unopposed
    )
    on_brain = await state.alphas.pnl_absent([m for m in pool_meta if m not in has_pnl])
    for region in sorted(wanted, key=lambda r: (-len(wanted[r]), r)):
        members = by_region[region]
        found = await asyncio.to_thread(
            partial(power_pool.correlate, grid, meta, wanted[region], members, last_days=last_days)
        )
        measured.extend(PowerPoolRow.model_validate(r | {"region": region}) for r in found)
        scopes.append(
            PowerPoolScope(
                region=region,
                pool=members,
                pool_without_pnl=[m for m in members if m not in has_pnl | on_brain],
                pool_no_pnl_on_brain=[m for m in members if m in on_brain],
            )
        )

    return PowerPoolCorrelation(
        ceiling=POWER_POOL_CORRELATION_CEILING,
        sharpe_edge=POWER_POOL_ESCAPE,
        pool_size=len(pool_meta),
        power_pool_alphas=len(candidates),
        other_alphas=len(stored) - len(candidates),
        without_pnl=without_pnl,
        rows=measured,
        scopes=scopes,
    )


class TaskAlpha(RankedAlpha):
    """A submittable Alpha, with the task that found it."""

    task_id: int
    task_name: str


TRIAL_CHUNK = 900

_REFUSED: dict[tuple[int, str | None], bool] = {}


async def _not_refused(session: Any, ids: list[tuple[int, str | None]]) -> list[int]:
    """The trials of ``ids`` BRAIN did not refuse when they ran, judged once per trial."""
    unknown = [i for i, alpha_id in ids if (i, alpha_id) not in _REFUSED]
    raw: list[tuple[int, str | None, str | None, str | None]] = []
    for chunk in itertools.batched(unknown, TRIAL_CHUNK, strict=False):
        raw += (
            await session.execute(
                select(
                    Trial.id,
                    Trial.alpha_id,
                    func.json_extract(Trial.result, "$.checks"),
                    func.json_extract(Trial.settings, "$.region"),
                ).where(Trial.id.in_(chunk))
            )
        ).tuples()

    def judge() -> None:
        for trial_id, alpha_id, checks, region in raw:
            refused = region != REGION_AGNOSTIC_REGION and (
                "FAIL" in gating_results(loads(checks) if checks else [])
            )
            _REFUSED[trial_id, alpha_id] = refused

    await asyncio.to_thread(judge)
    return [i for i, alpha_id in ids if not _REFUSED.get((i, alpha_id), False)]


@router.get("/submittable")
async def submittable_alphas(state: State) -> list[TaskAlpha]:
    """Every Alpha from every task that nothing BRAIN reports refuses: each check PASS, WARNING
    or PENDING, apart from the ones that never gate (``vault.yields.IGNORED_CHECKS``).

    Judged on the vault's checks where it has them, as a task's own list is. Each Alpha once,
    from the task that found it first.
    """
    tasks = {row.id: row for row in await _rows(state)}
    async with state.db.session() as session:
        ids = sorted(
            (
                await session.execute(
                    select(Trial.id, Trial.alpha_id).where(
                        Trial.study_id.in_(list(tasks)),
                        Trial.state == TrialState.COMPLETE,
                        Trial.alpha_id.is_not(None),
                        or_(Trial.generation.is_(None), Trial.generation != 0),
                    )
                )
            ).tuples(),
            key=lambda found: found[0],
        )
        kept = await _not_refused(session, ids)
        trials: list[Trial] = []
        for chunk in itertools.batched(kept, TRIAL_CHUNK, strict=False):
            trials += (await session.scalars(select(Trial).where(Trial.id.in_(chunk)))).all()
    trials.sort(key=lambda t: (t.study_id, t.number))
    stored = await state.alphas.by_ids(list({str(t.alpha_id) for t in trials}))
    current = {a: checks_of(r.get("checks")) for a, r in stored.items() if r.get("checks")}
    current |= await state.alphas.family_checks(stored)
    prod = await _prod_correlations(state, list(stored), current)
    by_trial = {t.id: t.study_id for t in trials}
    out: list[TaskAlpha] = []
    seen: set[str] = set()
    for r in ranked(trials, current):
        alpha_id = str(r["alphaId"])
        if not r["submittable"] or alpha_id in seen:
            continue
        seen.add(alpha_id)
        task = tasks[by_trial[r["trialId"]]]
        out.append(
            TaskAlpha.model_validate(
                r
                | _from_vault(alpha_id, stored, prod)
                | {
                    "taskId": task.id,
                    "taskName": task.label
                    or task.template_name
                    or TASK_SAMPLERS.get(task.sampler, task.sampler),
                }
            )
        )
    return out


if __name__ == "__main__":
    import sys

    from pydantic import TypeAdapter

    trial = Trial(
        id=1,
        study_id=1,
        number=0,
        state=TrialState.COMPLETE,
        alpha_id="a",
        expression="rank(close)",
        settings={"region": "USA"},
        params={},
        values=[2],
        result={"stats": {"sharpe": 2}, "checks": [{"name": "LOW_SHARPE", "limit": 1.25}]},
    )
    rows = [r | _from_vault(r["alphaId"], {}, {}) for r in ranked([trial])]
    shape = TypeAdapter(list[RankedAlpha])
    modelled = shape.dump_json(shape.validate_python(rows), by_alias=True)
    checks = {
        "a ranked row has every field of the response, and only those": set(rows[0])
        == {field.alias for field in RankedAlpha.model_fields.values()},
        "encoded as it is, it reads as the model writes it": msgspec.json.decode(
            msgspec.json.encode(rows)
        )
        == msgspec.json.decode(modelled),
    }
    if failed := [name for name, ok in checks.items() if not ok]:
        raise SystemExit(f"lab_tasks self-check failed: {'; '.join(failed)}")
    sys.stdout.write(f"{len(checks)} cases as expected\n")
