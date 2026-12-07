"""Pyramids: a dataset category in one region and delay.

BRAIN pays a multiplier per pyramid and counts one as formulated once three Alphas are
submitted in it in a quarter. Both numbers come from the account's activity endpoints, and
the quarters from its consultant summary; whether a pyramid can be researched here comes
from the downloaded fields.
"""

import math
import time
from datetime import date, datetime, timedelta
from typing import TYPE_CHECKING, Any

import structlog

from ..brain.errors import BrainError
from ..brain.filters import PLATFORM_TZ
from ..brain.platform import PYRAMID_MIN_ALPHAS
from ..labs.fastexpr import ParseError, data_fields, parse
from .queries import Tuple4

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from ..brain.endpoints import BrainEndpoints
    from ..db.duck import Catalog
    from .queries import CatalogQueries

log = structlog.get_logger(__name__)

MULTIPLIERS_TTL = 6 * 3600
COUNTS_TTL = 600

_cache: dict[str, tuple[float, Any]] = {}


async def _cached(key: str, ttl: float, fetch: Callable[[], Awaitable[Any]]) -> Any:
    hit = _cache.get(key)
    if hit is not None and time.monotonic() - hit[0] < ttl:
        return hit[1]
    value = await fetch()
    _cache[key] = (time.monotonic(), value)
    return value


def quarter_start(today: date) -> date:
    return date(today.year, 3 * ((today.month - 1) // 3) + 1, 1)


def next_quarter_start(today: date) -> date:
    start = quarter_start(today)
    return date(start.year + 1, 1, 1) if start.month == 10 else date(start.year, start.month + 3, 1)


def _mean(values: list[float] | None) -> float:
    """Average of what BRAIN offers. Nothing offered ranks last rather than ranking as zero,
    which a literal 0.0 would not do if BRAIN ever sent a multiplier at or below it."""
    return sum(values) / len(values) if values else -math.inf


def assemble(
    multipliers: list[dict[str, Any]],
    counts: list[dict[str, Any]],
    synced: set[tuple[str, str, int]],
) -> dict[str, Any]:
    """Merge the two activity lists and the download state into one grid.

    The multipliers decide which pyramids exist: they are the ones BRAIN will pay for, and
    they match the markets the account can simulate. Submitted-alpha counts only fill in
    pyramids already on the grid — that list also carries regions the account has no access
    to, which would otherwise show as columns nothing can ever be researched in.
    """
    cells: dict[tuple[str, str, int], dict[str, Any]] = {}
    categories: dict[str, str] = {}

    def cell(item: dict[str, Any], *, create: bool) -> dict[str, Any] | None:
        category = item.get("category") or {}
        category_id, region, delay = category.get("id"), item.get("region"), item.get("delay")
        if not category_id or not region or delay is None:
            return None
        key = (category_id, region, int(delay))
        if not create:
            return cells.get(key)
        categories.setdefault(category_id, category.get("name") or category_id)
        return cells.setdefault(
            key,
            {
                "categoryId": category_id,
                "region": region,
                "delay": int(delay),
                "multiplier": None,
                "alphaCount": 0,
            },
        )

    for item in multipliers:
        if (found := cell(item, create=True)) is not None:
            found["multiplier"] = item.get("multiplier")
    for item in counts:
        if (found := cell(item, create=False)) is not None:
            found["alphaCount"] = int(item.get("alphaCount") or 0)

    for key, found in cells.items():
        found["synced"] = key in synced

    by_category: dict[str, list[float]] = {}
    by_column: dict[tuple[str, int], list[float]] = {}
    for found in cells.values():
        if found["multiplier"] is None:
            continue
        by_category.setdefault(found["categoryId"], []).append(found["multiplier"])
        by_column.setdefault((found["region"], found["delay"]), []).append(found["multiplier"])

    columns = sorted(
        {(c["region"], c["delay"]) for c in cells.values()},
        key=lambda column: (-_mean(by_column.get(column)), column[0], column[1]),
    )
    ordered = sorted(
        categories.items(), key=lambda item: (-_mean(by_category.get(item[0])), item[1])
    )
    return {
        "columns": [{"region": region, "delay": delay} for region, delay in columns],
        "categories": [{"id": cid, "name": name} for cid, name in ordered],
        "cells": list(cells.values()),
        "alphasPerPyramid": PYRAMID_MIN_ALPHAS,
    }


ALL_TIME = "all"


class UnknownPeriodError(ValueError):
    pass


async def _quarters(endpoints: BrainEndpoints) -> list[dict[str, str]]:
    """BRAIN's quarters, newest first. An account BRAIN gives no consultant summary gets the
    calendar quarter in progress, which is what BRAIN's own site falls back to."""
    try:
        listed = await _cached("quarters", COUNTS_TTL, endpoints.quarters)
    except BrainError:
        log.warning("pyramids.quarters_failed", exc_info=True)
        listed = []
    if listed:
        return listed
    today = datetime.now(PLATFORM_TZ).date()
    start = quarter_start(today)
    return [
        {
            "name": f"{start.year}-Q{(start.month - 1) // 3 + 1}",
            "startDate": start.isoformat(),
            "endDate": (next_quarter_start(today) - timedelta(days=1)).isoformat(),
        }
    ]


async def pyramid_grid(
    endpoints: BrainEndpoints, catalog: Catalog, period: str | None = None
) -> dict[str, Any]:
    """The grid for ``period``: a quarter's name, :data:`ALL_TIME`, or the current quarter."""
    quarters = await _quarters(endpoints)
    if period == ALL_TIME:
        start = end = None
    else:
        chosen = (
            quarters[0] if not period else next((q for q in quarters if q["name"] == period), None)
        )
        if chosen is None:
            raise UnknownPeriodError(period)
        period, start = chosen["name"], chosen["startDate"]
        end = (date.fromisoformat(chosen["endDate"]) + timedelta(days=1)).isoformat()
    multipliers = await _cached("multipliers", MULTIPLIERS_TTL, endpoints.pyramid_multipliers)
    counts = await _cached(
        f"alphas:{period}", COUNTS_TTL, lambda: endpoints.pyramid_alphas(start, end)
    )
    rows = await catalog.query(
        "SELECT DISTINCT category_id, region, delay FROM data_field WHERE category_id IS NOT NULL"
    )
    synced = {(r["category_id"], r["region"], int(r["delay"])) for r in rows}
    return assemble(multipliers, counts, synced) | {
        "period": period,
        "quarters": [
            {"name": q["name"], "start": q["startDate"], "end": q["endDate"]} for q in quarters
        ],
    }


async def infer_pyramids(
    queries: CatalogQueries, expression: str, settings: dict[str, Any]
) -> list[str] | None:
    """Candidate pyramid names from downloaded fields, not BRAIN eligibility checks."""
    return (await infer_pyramids_batch(queries, [(expression, settings)]))[0]


async def infer_pyramids_batch(
    queries: CatalogQueries, alphas: list[tuple[str, dict[str, Any]]]
) -> list[list[str] | None]:
    """Resolve each market's distinct fields once; incomplete catalogues remain retryable."""
    results: list[list[str] | None] = [None] * len(alphas)
    groups: dict[tuple[str, int, str], list[tuple[int, list[str]]]] = {}
    for i, (expression, settings) in enumerate(alphas):
        try:
            fields = data_fields(parse(expression))
            scope = Tuple4(
                region=settings["region"],
                delay=settings["delay"],
                universe=settings["universe"],
            )
        except (ParseError, KeyError, ValueError):
            continue
        if not fields:
            results[i] = []
            continue
        groups.setdefault((scope.region, scope.delay, scope.universe), []).append((i, fields))

    for (region, delay, universe), members in groups.items():
        scope = Tuple4(region=region, delay=delay, universe=universe)
        wanted = sorted({field for _, fields in members for field in fields})
        rows = await queries.fields_by_id(scope, wanted)
        categories = {row["field_id"]: row.get("category_id") for row in rows}
        for i, fields in members:
            if all(categories.get(field) for field in fields):
                results[i] = sorted(
                    {f"{region}/D{delay}/{str(categories[field]).upper()}" for field in fields}
                )
    return results
