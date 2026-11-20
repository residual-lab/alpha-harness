"""Yield Rate: how much of the allowance each lab turns into submittable alphas.

The objective function::

    Y = submittable alphas / simulated alphas,   target Y >= 0.1%

At the full daily allowance that is five submittable alphas a day. Yield rather than
Sharpe, because compute is the resource actually being spent: ranking labs by the quality
of their best result would fund the expensive one forever.

Only *finished* simulations count in the denominator. Counting queued work would make
every lab look worse the moment it was funded.
"""

import asyncio
import json
import re
from collections import Counter
from itertools import accumulate
from typing import TYPE_CHECKING, Any, Literal

import structlog
from sqlalchemy import select

from ..brain.platform import (
    IGNORED_CHECKS,
    IMPLAUSIBLE_SHARPE,
    PLATFORM_ALPHA_URL,
    POWER_POOL_CHECK,
    QUOTA_CHECKS,
    RA_MIN_PASSING_CHILDREN,
)
from ..brain.schemas import QUICK_MODE
from ..db.models import SimulationRecord
from ..db.sqlite import loads

if TYPE_CHECKING:
    from ..db.sqlite import Database
    from .store import AlphaVault

log = structlog.get_logger(__name__)


def is_power_pool(checks: list[dict[str, Any]]) -> bool:
    """Whether BRAIN judges this Alpha as a Power Pool Alpha.

    Matched on the whole name: ``POWER_POOL_DESCRIPTION_LENGTH`` and
    ``POWER_POOL_DESCRIPTION_FORMAT`` share the prefix and say nothing about eligibility.
    """
    return any(str(c.get("name", "")).upper() == POWER_POOL_CHECK for c in checks)


REFUSING = frozenset({"FAIL", "ERROR"})

Verdict = Literal["submittable", "pending", "refused"]


def without_quota_checks(checks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The checks worth keeping: everything but :data:`QUOTA_CHECKS`."""
    return [c for c in checks if str(c.get("name", "")).upper() not in QUOTA_CHECKS]


def checks_of(checks_json: str | None) -> list[dict[str, Any]]:
    """The stored checks array, or empty when missing or unreadable.

    Quota checks are dropped here as well as on the way in, so rows written before they were
    refused still read as if they never carried one. Nothing has to be migrated for that.
    """
    if not checks_json:
        return []
    try:
        checks = loads(checks_json)
    except json.JSONDecodeError, TypeError:
        return []
    if not isinstance(checks, list):
        return []
    return without_quota_checks([c for c in checks if isinstance(c, dict)])


LIMITED_CHECKS = ("LOW_SHARPE", "LOW_FITNESS", "LOW_TURNOVER", "HIGH_TURNOVER")


def limits_of(checks: list[dict[str, Any]]) -> dict[str, float]:
    """The limits BRAIN set this Alpha's figures, by check name. Read off its own checks, not
    a table: they differ by region, delay, universe and the account."""
    return {
        str(c["name"]): float(limit)
        for c in checks
        if c.get("name") in LIMITED_CHECKS
        and isinstance(limit := c.get("limit"), int | float)
        and not isinstance(limit, bool)
    }


def gating_results(checks: list[dict[str, Any]]) -> set[str]:
    """The results of the checks that decide anything: every one but :data:`IGNORED_CHECKS`."""
    return {
        str(c.get("result", "")).upper()
        for c in checks
        if str(c.get("name", "")).upper() not in IGNORED_CHECKS
    }


def children_check(children: list[dict[str, Any]]) -> dict[str, Any]:
    """A region-agnostic parent judged as BRAIN judges it, as one check: ``PASS`` once two
    children pass every check, ``PENDING`` while two still could, ``FAIL`` otherwise.

    The parent's own checks cannot say: it is simulated with none that decide anything, and
    the submitted Alpha's listing carries only labels.
    """
    verdicts = [verdict(checks_of(c.get("checks")), c.get("simulation_mode")) for c in children]
    passing = sum(v == "submittable" for v in verdicts)
    possible = passing + sum(v == "pending" for v in verdicts)
    result = (
        "PASS"
        if passing >= RA_MIN_PASSING_CHILDREN
        else "PENDING"
        if possible >= RA_MIN_PASSING_CHILDREN
        else "FAIL"
    )
    return {
        "name": "MIN_SUBMITTABLE_CHILDREN",
        "result": result,
        "value": passing,
        "limit": RA_MIN_PASSING_CHILDREN,
    }


def verdict(checks: list[dict[str, Any]], simulation_mode: str | None = None) -> Verdict | None:
    """The one rule for whether an alpha can be submitted, from BRAIN's checks.

    ``None`` when nothing gating was reported (no checks, or only labels): not shown to be good,
    which callers must never read as fine. Otherwise any refusal decides it, then anything
    still ``PENDING``; an alpha whose every gating check is ``PASS`` or ``WARNING`` is
    submittable.

    ``simulation_mode`` is needed because the checks alone cannot answer for a quick-mode
    alpha: BRAIN sends it the performance checks and *omits* every submission check, so one
    that beats every threshold would otherwise read as submittable when the platform will not
    even check it, let alone take it.
    """
    if simulation_mode == QUICK_MODE:
        return "refused"
    results = gating_results(checks)
    if not results:
        return None
    if results & REFUSING:
        return "refused"
    if results <= {"PASS", "WARNING"}:
        return "submittable"
    return "pending"


def implausible(*sharpes: Any) -> bool:
    """Whether any of these Sharpe figures, missing ones skipped, is beyond
    :data:`IMPLAUSIBLE_SHARPE` either way. Such an Alpha stays in the vault but is not offered
    for submission, and the searches score it as a failure (labs.objectives)."""
    return any(isinstance(s, int | float) and abs(s) > IMPLAUSIBLE_SHARPE for s in sharpes)


SUBMITTED = "(a.status IS NOT NULL AND a.status <> 'UNSUBMITTED')"


def is_submitted(row: dict[str, Any] | None) -> bool:
    """:data:`SUBMITTED`, for a stored row already read."""
    status = (row or {}).get("status")
    return bool(status) and str(status) != "UNSUBMITTED"


CLEAN = frozenset({"submittable", "pending"})


def clean(checks: list[dict[str, Any]], simulation_mode: str | None = None) -> bool:
    """Whether BRAIN reported something gating and none of it refuses this alpha."""
    return verdict(checks, simulation_mode) in CLEAN


async def submittable(
    db: Database,
    alphas: AlphaVault,
    *,
    region: str | None = None,
    delay: int | None = None,
    universe: str | None = None,
    instrument_type: str | None = None,
    limit: int = 50,
    shortlist: bool = True,
    show_implausible: bool = False,
) -> dict[str, Any]:
    """Every alpha that passed all of BRAIN's submission checks, best Sharpe first, and
    a shortlist of the few worth submitting. Without ``shortlist``, only the counts: no PnL is
    read for the shortlist, which across every market is most of the work.

    An Alpha with an :func:`implausible` Sharpe in any period is left out and counted, unless
    ``show_implausible``: a test-years step function would otherwise top the list.

    Alphas already submitted are left out, so nobody submits the same idea twice. Best
    Sharpe first is also most overfit first, so the shortlist ignores it: only Alphas
    that held up in the test years, ranked by :func:`stability_order`, each kept
    unless it moves with a better-ranked pick.
    """
    clauses = [f"NOT {SUBMITTED}"]
    params: list[Any] = []
    for column, value in (
        ("region", region),
        ("delay", delay),
        ("universe", universe),
        ("instrument_type", instrument_type),
    ):
        if value is not None:
            clauses.append(f"a.{column} = ?")
            params.append(value)

    ready_ids, pending, near_ids = await _tally(
        alphas, f"{' AND '.join(clauses)} AND a.checks IS NOT NULL", params
    )

    async def best_first(ids: list[str]) -> list[dict[str, Any]]:
        if not ids:
            return []
        placeholders = ", ".join("?" for _ in ids)
        return await alphas.catalog.query(
            f"SELECT a.* FROM alpha a WHERE a.alpha_id IN ({placeholders}) "  # noqa: S608
            "ORDER BY a.sharpe DESC NULLS LAST",
            ids,
        )

    def plausible(row: dict[str, Any]) -> bool:
        return not implausible(row.get("train_sharpe"), row.get("test_sharpe"), row.get("sharpe"))

    ready, near = await best_first(ready_ids), await best_first(near_ids)
    flagged = {str(r["alpha_id"]) for r in ready if not plausible(r)}
    hidden = 0 if show_implausible else len(flagged)
    if hidden:
        ready = [r for r in ready if str(r["alpha_id"]) not in flagged]
    if not show_implausible:
        near = [r for r in near if plausible(r)]
    total = len(ready)

    from ..labs.ga import independent, series_of

    validated = [r for r in ready if r.get("test_sharpe") is not None]
    held = [r for r in validated if held_out_ok(r)]
    chosen = ready[:limit]
    by_id = {str(r["alpha_id"]): r for r in ready}
    order = stability_order(held) if shortlist else []
    wanted = [*order, *(str(r["alpha_id"]) for r in chosen)] if shortlist else []
    days = await alphas.daily_pnl(list(dict.fromkeys(wanted)))
    picks = await asyncio.to_thread(
        independent,
        order,
        {
            a: {str(by_id[a].get("region") or ""): pnl}
            for a in order
            if a in days and (pnl := series_of(days[a]))
        },
        SHORTLIST,
        SHORTLIST_MAX_CORRELATION,
    )
    walked = order.index(picks[-1]) + 1 if picks else 0

    near_shown = near[:limit] if shortlist else []
    ids = list(dict.fromkeys([*picks, *(str(r["alpha_id"]) for r in [*chosen, *near_shown])]))
    labs = await _labs_for(db, ids)
    series = {a: _sparkline(list(d.values())) for a, d in days.items()}

    def entry(row: dict[str, Any]) -> dict[str, Any]:
        alpha_id = str(row["alpha_id"])
        return {
            "alphaId": alpha_id,
            "expression": row.get("expression"),
            "lab": labs.get(alpha_id),
            "dateCreated": (row["date_created"].isoformat() if row.get("date_created") else None),
            "settings": {
                "region": row.get("region"),
                "universe": row.get("universe"),
                "delay": row.get("delay"),
                "neutralization": row.get("neutralization"),
                "decay": row.get("decay"),
                "truncation": row.get("truncation"),
            },
            "sharpe": row.get("sharpe"),
            "fitness": row.get("fitness"),
            "turnover": row.get("turnover"),
            "returns": row.get("returns"),
            "drawdown": row.get("drawdown"),
            "margin": row.get("margin"),
            "trainSharpe": row.get("train_sharpe"),
            "testSharpe": row.get("test_sharpe"),
            "checks": checks_of(row.get("checks")),
            "pnl": series.get(alpha_id, []),
            "brainUrl": f"{PLATFORM_ALPHA_URL}{alpha_id}",
        }

    return {
        "shortlist": [entry(by_id[a]) for a in picks],
        "alphas": [entry(row) for row in chosen],
        "total": total,
        "markets": [
            {"instrumentType": i, "region": r, "delay": d, "universe": u, "count": n}
            for (i, r, d, u), n in Counter(
                (row["instrument_type"], row["region"], row["delay"], row["universe"])
                for row in ready
            ).most_common()
        ],
        "pending": pending,
        "implausibleHidden": hidden,
        "nearMisses": len(near),
        "nearMissAlphas": [entry(row) for row in near_shown],
        "heldOutFailed": len(validated) - len(held),
        "unvalidated": len(ready) - len(validated),
        "correlatedPruned": walked - len(picks),
        "pnlMissing": [a for a in order if a not in days],
    }


async def _labs_for(db: Database, alpha_ids: list[str]) -> dict[str, str]:
    """Which lab produced each alpha, read back off the task name."""
    if not alpha_ids:
        return {}
    async with db.session() as session:
        rows = (
            await session.execute(
                select(SimulationRecord.alpha_id, SimulationRecord.task).where(
                    SimulationRecord.alpha_id.in_(alpha_ids)
                )
            )
        ).all()
    return {str(a): lab_of(str(t)) for a, t in rows if a}


FIXABLE_CHECKS = frozenset(
    {
        "HIGH_TURNOVER",
        "LOW_TURNOVER",
        "LOW_FITNESS",
        "CONCENTRATED_WEIGHT",
        "LOW_SUB_UNIVERSE_SHARPE",
        "SELF_CORRELATION",
    }
)

SPARK_POINTS = 120


_JUDGED: dict[str, tuple[tuple[int, str | None], Verdict | None, bool]] = {}
_RESCAN = 500


async def _tally(
    alphas: AlphaVault, where: str, params: list[Any]
) -> tuple[list[str], int, list[str]]:
    """Submittable ids, promising count and near-miss ids, judging only rows not seen as-is.

    Judged by :func:`verdict`. A near miss is one or two fixable failures and nothing else
    wrong.
    """
    table = await alphas.catalog.arrow(
        f"SELECT a.alpha_id, hash(a.checks) AS h, a.simulation_mode FROM alpha a WHERE {where}",  # noqa: S608
        params,
    )
    keys = list(
        zip(
            table.column("alpha_id").to_pylist(),
            table.column("h").to_pylist(),
            table.column("simulation_mode").to_pylist(),
            strict=True,
        )
    )
    stale = [
        alpha_id
        for alpha_id, h, mode in keys
        if (seen := _JUDGED.get(alpha_id)) is None or seen[0] != (h, mode)
    ]
    columns = "a.alpha_id, a.checks, a.simulation_mode, hash(a.checks) AS h"
    if len(stale) > _RESCAN:
        rows = await alphas.catalog.query(f"SELECT {columns} FROM alpha a WHERE {where}", params)  # noqa: S608
    elif stale:
        marks = ", ".join("?" for _ in stale)
        rows = await alphas.catalog.query(
            f"SELECT {columns} FROM alpha a WHERE a.alpha_id IN ({marks})",  # noqa: S608
            stale,
        )
    else:
        rows = []
    await asyncio.to_thread(_judge, rows)

    ready: list[str] = []
    near: list[str] = []
    pending = 0
    for alpha_id, _, _ in keys:
        if (judged := _JUDGED.get(alpha_id)) is None:
            continue
        _, found, is_near = judged
        if found == "submittable":
            ready.append(alpha_id)
        elif found == "pending":
            pending += 1
        if is_near:
            near.append(alpha_id)
    return ready, pending, near


def _judge(rows: list[dict[str, Any]]) -> None:
    for row in rows:
        checks = checks_of(row.get("checks"))
        found = verdict(checks, row.get("simulation_mode"))
        failed = {
            name
            for c in checks
            if str(c.get("result", "")).upper() in REFUSING
            and (name := str(c.get("name", "")).upper()) not in IGNORED_CHECKS
        }
        near = found == "refused" and bool(failed) and failed <= FIXABLE_CHECKS and len(failed) <= 2
        _JUDGED[str(row["alpha_id"])] = ((row["h"], row.get("simulation_mode")), found, near)


def _sparkline(values: list[float]) -> list[float]:
    """Daily PnL as a cumulative curve, thinned by taking every nth point."""
    cumulative = [round(total, 2) for total in accumulate(values)]
    if len(cumulative) <= SPARK_POINTS:
        return cumulative
    step = len(cumulative) / SPARK_POINTS
    thinned = [cumulative[int(i * step)] for i in range(SPARK_POINTS)]
    thinned[-1] = cumulative[-1]
    return thinned


SHORTLIST = 5
SHORTLIST_MAX_CORRELATION = 0.7
HELD_OUT_KEEP = 0.5


def held_out_ok(row: dict[str, Any]) -> bool:
    """Whether an Alpha held up in the test years its search never saw.

    False when there is no test Sharpe: an Alpha that was never tested has not held up.
    """
    test, train = row.get("test_sharpe"), row.get("train_sharpe")
    if test is None or test <= 0:
        return False
    return train is None or test >= HELD_OUT_KEEP * train


def sub_universe_margin(checks_json: str | None) -> float | None:
    """How far ``LOW_SUB_UNIVERSE_SHARPE`` cleared its limit, as value over limit."""
    for check in checks_of(checks_json):
        if str(check.get("name", "")).upper() != "LOW_SUB_UNIVERSE_SHARPE":
            continue
        value, limit = check.get("value"), check.get("limit")
        if isinstance(value, int | float) and isinstance(limit, int | float) and limit > 0:
            return value / limit
    return None


def stability_order(rows: list[dict[str, Any]]) -> list[str]:
    """Alpha ids, most stable first: the mean percentile rank of test-years Sharpe and
    sub-universe margin.

    Ranks rather than a weighted sum, so no measure needs a scale. A missing measure ranks
    last on that measure.
    """
    ids = [str(r["alpha_id"]) for r in rows]
    measures = [
        {str(r["alpha_id"]): r.get("test_sharpe") for r in rows},
        {str(r["alpha_id"]): sub_universe_margin(r.get("checks")) for r in rows},
    ]
    score = dict.fromkeys(ids, 0.0)
    for measure in measures:
        known = sorted((v, a) for a in ids if (v := measure.get(a)) is not None)
        for place, (_, alpha_id) in enumerate(known, start=1):
            score[alpha_id] += place / len(ids)
    return sorted(ids, key=lambda a: -score[a])


def lab_of(task: str) -> str:
    """Which lab a task name belongs to.

    Task names are the lab and then a stamp (``settings-sampler-260922115019156223``),
    because quotas and progress are keyed by task while yield is judged per lab across days.
    """
    return re.split(r"-\d", task, maxsplit=1)[0] or "manual"


if __name__ == "__main__":
    import sys

    def near_miss(checks: list[dict[str, Any]], mode: str | None = None) -> bool:
        _judge([{"alpha_id": "a", "checks": json.dumps(checks), "simulation_mode": mode, "h": 0}])
        return _JUDGED["a"][2]

    passing = [{"name": "LOW_SHARPE", "result": "PASS"}]
    checks = {
        "a Quick-mode Alpha that fails nothing is no near miss": not near_miss(passing, QUICK_MODE),
        "one fixable failure is one": near_miss(
            [*passing, {"name": "HIGH_TURNOVER", "result": "FAIL"}]
        ),
        "a Sharpe that is not there is not": not near_miss(
            [{"name": "LOW_SHARPE", "result": "FAIL"}]
        ),
    }
    if failed := [name for name, ok in checks.items() if not ok]:
        raise SystemExit(f"yields self-check failed: {'; '.join(failed)}")
    sys.stdout.write(f"{len(checks)} cases as expected\n")
