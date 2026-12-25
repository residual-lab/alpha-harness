"""BRAIN's leaderboards: the consultant board, Genius, SPC and each competition.

BRAIN describes each board's columns, groupings and filters itself, so a column it adds or
renames shows up here on its own.
"""

import asyncio
import re
from datetime import datetime
from typing import Annotated, Any, Literal

import structlog
from fastapi import APIRouter, Query
from pydantic import Field

from ..brain.errors import (
    BrainNotFound,
    BrainServerError,
    BrainServiceUnavailable,
    BrainTransportError,
    BrainValidationError,
)
from ..brain.filters import PLATFORM_TZ
from ..catalog.pyramids import quarter_start
from ..schemas import Out
from .deps import State, refuse

log = structlog.get_logger(__name__)

router = APIRouter(prefix="/api/leaderboards", tags=["leaderboards"])

BoardName = Literal["consultant", "genius", "spc", "competitions"]
Period = Annotated[
    str | None,
    Query(
        pattern=r"^[A-Za-z0-9_-]{1,40}$",
        description="A quarter's first day, an SPC month as YYYYMM, or a competition's id.",
    ),
]
MAX_ROWS = 100
MAX_MARKS = 6
MARK_CONCURRENCY = 4
LOOK_BACK = 3
#: How BRAIN answers for a period it has not opened, or cannot serve just now.
UNAVAILABLE = (
    BrainNotFound,
    BrainValidationError,
    BrainServerError,
    BrainServiceUnavailable,
    BrainTransportError,
)


class BoardChoice(Out):
    value: str
    label: str


class BoardColumn(Out):
    name: str
    label: str
    description: str | None = None
    type: str
    rounding: int | None = None
    choices: list[BoardChoice] = Field(default_factory=list)


class BoardGrouping(Out):
    value: str
    label: str
    columns: list[str]
    filters: list[str]


class Board(Out):
    periods: list[BoardChoice]
    period: str | None
    groupings: list[BoardGrouping]
    columns: dict[str, BoardColumn]


class Mark(Out):
    median: float | None
    top_tenth: float | None


class Place(Out):
    place: int
    count: int


class BoardRows(Out):
    count: int
    results: list[dict[str, Any]]


def _source(name: BoardName, period: str | None) -> tuple[str, dict[str, Any]]:
    """The BRAIN path of a board, and the parameters that pick its period."""
    match name:
        case "consultant":
            return "/consultant/boards/leader", {}
        case "genius":
            return "/consultant/boards/genius", {"date": period}
        case "spc":
            return "/consultant/boards/spc", {"board": period}
        case "competitions":
            return f"/competitions/{period}/boards/leader", {}


async def _periods(state: State, name: BoardName) -> list[BoardChoice]:
    if name == "genius":
        listed = [
            BoardChoice(value=q["startDate"][:10], label=q["name"])
            for q in await state.endpoints.quarters()
            if q.get("startDate")
        ]
        # BRAIN's own list can lag a day or more behind a new quarter.
        start = quarter_start(datetime.now(PLATFORM_TZ).date())
        if all(q.value < start.isoformat() for q in listed):
            label = f"{start.year}-Q{(start.month - 1) // 3 + 1}"
            listed.insert(0, BoardChoice(value=start.isoformat(), label=label))
        return listed
    if name == "spc":
        fields = await state.endpoints.board_fields(*_source(name, None))
        return [
            BoardChoice.model_validate(c) for c in (fields.get("board") or {}).get("choices") or []
        ]
    if name == "competitions":
        listed = await state.endpoints.competitions()
        listed.sort(key=lambda c: str(c.get("startDate") or ""), reverse=True)
        return [
            BoardChoice(value=str(c["id"]), label=str(c.get("name") or c["id"])) for c in listed
        ]
    return []


async def _fields(state: State, name: BoardName, period: str | None) -> dict[str, dict[str, Any]]:
    """What BRAIN offers for one period, or nothing while it cannot serve that board."""
    try:
        return await state.endpoints.board_fields(*_source(name, period))
    except UNAVAILABLE as exc:
        if name == "consultant":
            raise
        log.warning("leaderboard_unavailable", board=name, period=period, error=exc.message)
        return {}


async def _has_rows(state: State, name: BoardName, period: str) -> bool:
    path, params = _source(name, period)
    try:
        body = await state.endpoints.board_rows(path, {**params, "aggregate": "user", "limit": 1})
    except UNAVAILABLE:
        return False
    return bool(body.get("results"))


async def _latest(state: State, name: BoardName, periods: list[BoardChoice]) -> str | None:
    """The newest period with anyone on it: BRAIN lists a new one before it fills."""
    recent = [p.value for p in periods[:LOOK_BACK]]
    filled = await asyncio.gather(*(_has_rows(state, name, p) for p in recent))
    return next((p for p, ok in zip(recent, filled, strict=True) if ok), None)


@router.get("/{name}")
async def board(name: BoardName, state: State, period: Period = None) -> Board:
    """How a board can be read: its periods, groupings, columns and filters.

    Without ``period`` it is the newest one BRAIN has filled. ``groupings`` is empty while
    BRAIN cannot serve the period asked for.
    """
    periods = await _periods(state, name)
    chosen = period or await _latest(state, name, periods)
    if chosen is None and periods:
        return Board(periods=periods, period=periods[0].value, groupings=[], columns={})
    fields = await _fields(state, name, chosen) if chosen or name != "competitions" else {}
    groupings = [
        BoardGrouping(
            value=g["value"],
            label=g["label"],
            columns=[c for row in g.get("properties") or [] for c in row],
            filters=g.get("filters") or [],
        )
        for g in (fields.get("aggregate") or {}).get("choices") or []
    ]
    used = {n for g in groupings for n in (*g.columns, *g.filters)}
    return Board(
        periods=periods,
        period=chosen,
        groupings=groupings,
        columns={
            n: BoardColumn.model_validate({"label": n, "type": "string", **f, "name": n})
            for n, f in fields.items()
            if n in used
        },
    )


@router.get("/{name}/rows")
async def rows(
    name: BoardName,
    state: State,
    grouping: Annotated[str, Query(pattern=r"^[A-Za-z]+$")] = "user",
    period: Period = None,
    order: Annotated[str | None, Query(pattern=r"^-?\w+$")] = None,
    where: Annotated[
        list[Annotated[str, Query(pattern=r"^\w+[:~].+$")]] | None,
        Query(
            description="``filter:value`` for the whole value, or several split by U+001F; "
            "``filter~text`` for any value containing the text."
        ),
    ] = None,
    limit: Annotated[int, Query(ge=1, le=MAX_ROWS)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> BoardRows:
    """One page of a board. ``order`` is a column name, with a leading ``-`` for highest first."""
    path, chosen = _choose_period(name, period)
    exact: dict[str, Any] = {}
    containing: dict[str, str] = {}
    for clause in where or []:
        column, op, value = re.split(r"([:~])", clause, maxsplit=1)
        (exact if op == ":" else containing)[column] = value
    params = exact | chosen
    params |= {"aggregate": grouping, "order": order, "limit": limit, "offset": offset}
    return BoardRows.model_validate(await state.endpoints.board_rows(path, params, containing))


def _figure(row: dict[str, Any] | None, column: str) -> float | None:
    value = (row or {}).get(column)
    return float(value) if isinstance(value, int | float) else None


def _choose_period(name: BoardName, period: str | None) -> tuple[str, dict[str, Any]]:
    if period is None and name != "consultant":
        raise refuse(422, "no_period", f"Choose which {name} board to read.")
    return _source(name, period)


@router.get("/{name}/marks")
async def marks(
    name: BoardName,
    state: State,
    column: Annotated[
        list[Annotated[str, Query(pattern=r"^\w+$")]], Query(min_length=1, max_length=MAX_MARKS)
    ],
    period: Period = None,
) -> dict[str, Mark]:
    """The median and the top-tenth figure of each column, over everyone on the board.

    BRAIN reports no averages, so each is the one row that far down the sorted board.
    """
    path, chosen = _choose_period(name, period)
    users = chosen | {"aggregate": "user", "limit": 1}
    count = int((await state.endpoints.board_rows(path, users)).get("count") or 0)
    gate = asyncio.Semaphore(MARK_CONCURRENCY)

    async def at(field: str, share: float) -> float | None:
        async with gate:
            body = await state.endpoints.board_rows(
                path, users | {"order": f"-{field}", "offset": int(count * share)}
            )
        return _figure(next(iter(body.get("results") or []), None), field)

    async def mark(field: str) -> Mark:
        median, top = await asyncio.gather(at(field, 0.5), at(field, 0.1))
        return Mark(median=median, top_tenth=top)

    return dict(zip(column, await asyncio.gather(*map(mark, column)), strict=True))


@router.get("/{name}/place")
async def place(
    name: BoardName,
    state: State,
    user: Annotated[str, Query(pattern=r"^\w+$")],
    order: Annotated[str, Query(pattern=r"^-?\w+$")],
    period: Period = None,
) -> Place:
    """Where a user stands when the board is sorted by ``order``: one below everyone ahead.

    BRAIN cannot filter by a figure, so this halves the sorted board until it finds theirs.
    """
    path, chosen = _choose_period(name, period)
    users = chosen | {"aggregate": "user"}
    column, highest_first = order.lstrip("-"), order.startswith("-")
    found = await state.endpoints.board_rows(path, users | {"user": user, "limit": 1})
    own = _figure(next(iter(found.get("results") or []), None), column)
    if own is None:
        raise refuse(404, "not_placed", f"{user} has no figure to place in this column.")

    async def page(index: int) -> tuple[list[dict[str, Any]], int]:
        body = await state.endpoints.board_rows(
            path, users | {"order": order, "limit": MAX_ROWS, "offset": index * MAX_ROWS}
        )
        return body.get("results") or [], int(body.get("count") or 0)

    rows, count = await page(0)
    blanks_first = bool(rows) and _figure(rows[0], column) is None

    def ahead(row: dict[str, Any]) -> bool:
        value = _figure(row, column)
        if value is None:
            return blanks_first
        return value > own if highest_first else value < own

    low, high, index = 0, max(0, (count - 1) // MAX_ROWS), 0
    while True:
        before = sum(map(ahead, rows))
        if rows and before == len(rows) and index < high:
            low = index + 1
        elif before == 0 and index > low:
            high = index - 1
        else:
            return Place(place=index * MAX_ROWS + before + 1, count=count)
        index = (low + high) // 2
        rows, _ = await page(index)
