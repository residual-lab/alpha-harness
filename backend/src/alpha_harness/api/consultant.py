"""What BRAIN says about the consultant: standing, notifications, streak, activity and pay.

The first two are passed through as BRAIN sends them, because neither shape is documented.
"""

from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query

from ..schemas import Out
from .deps import State

router = APIRouter(prefix="/api/consultant", tags=["consultant"])

ActivityName = Literal["simulations", "submissions", "base-payment", "other-payment"]
MessageKind = Literal["NOTIFICATION", "ANNOUNCEMENT"]
MAX_MESSAGES = 50


class Message(Out):
    id: str
    type: str | None = None
    title: str
    description: str | None = None
    date_created: str
    read: bool = True


class Messages(Out):
    count: int
    results: list[Message]


class StreakFreeze(Out):
    eligible: bool = False
    used_date: str | None = None


class Streak(Out):
    active: int
    active_today: bool
    max: int
    freeze: StreakFreeze | None = None


class ActivityPeriod(Out):
    start: str
    end: str
    value: float
    regular_alpha: float | None = None
    super_alpha: float | None = None


class ActivityRow(Out):
    date: str
    value: float
    regular_alpha: float | None = None
    super_alpha: float | None = None
    type: str | None = None


class Activity(Out):
    currency: str | None
    yesterday: ActivityPeriod | None = None
    current: ActivityPeriod | None = None
    previous: ActivityPeriod | None = None
    ytd: ActivityPeriod | None = None
    total: ActivityPeriod | None = None
    rows: list[ActivityRow]


class CategoryAlphas(Out):
    id: str
    name: str
    alphas: int


class DelayAlphas(Out):
    delay: int
    alphas: int
    categories: list[CategoryAlphas]


class RegionAlphas(Out):
    region: str
    alphas: int
    delays: list[DelayAlphas]


class Distribution(Out):
    count: int
    regions: list[RegionAlphas]


@router.get("")
async def consultant(state: State) -> dict[str, Any]:
    """``leaderboard`` holds ``valueFactor``, ``weightFactor`` and ``dailyOsmosisRank``."""
    return await state.endpoints.consultant()


@router.get("/summary")
async def summary(state: State) -> dict[str, Any]:
    """Genius performance by quarter and Osmosis points by region and delay."""
    return await state.endpoints.consultant_summary()


@router.get("/messages")
async def messages(
    state: State,
    kind: MessageKind = "NOTIFICATION",
    limit: Annotated[int, Query(ge=1, le=MAX_MESSAGES)] = 5,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> Messages:
    """Messages to this account, or BRAIN's announcements to everyone, newest first.

    Reading them here does not mark them read.
    """
    return Messages.model_validate(await state.endpoints.messages(kind, limit, offset))


@router.get("/streak")
async def streak(state: State) -> Streak:
    return Streak.model_validate(await state.endpoints.streak())


@router.get("/activities/{name}")
async def activity(name: ActivityName, state: State) -> Activity:
    """Simulations, submissions or pay: totals by period and one row per day that had any."""
    body = await state.endpoints.activity(name)
    records = body.get("records") or {}
    columns = [p["name"] for p in (records.get("schema") or {}).get("properties") or []]
    rows = [dict(zip(columns, r, strict=False)) for r in records.get("records") or []]
    for row in rows:
        # Base pay is split by Alpha type, with no total of its own.
        row.setdefault("value", (row.get("regularAlpha") or 0) + (row.get("superAlpha") or 0))
    return Activity.model_validate({**body, "currency": body.get("currency"), "rows": rows})


@router.get("/distribution")
async def distribution(state: State) -> Distribution:
    """Active Alphas by region, then delay, then data category.

    An Alpha counts once in every category it reads, so categories can sum past their delay.
    """
    body = await state.endpoints.alpha_distribution()
    regions: dict[str, RegionAlphas] = {}
    delays: dict[tuple[str, int], DelayAlphas] = {}
    for row in body.get("alphas") or []:
        name, delay, alphas = row["region"], row.get("delay"), row["alphaCount"]
        region = regions.setdefault(name, RegionAlphas(region=name, alphas=0, delays=[]))
        if delay is None:
            region.alphas = alphas
            continue
        if (name, delay) not in delays:
            delays[name, delay] = DelayAlphas(delay=delay, alphas=0, categories=[])
            region.delays.append(delays[name, delay])
        category = row.get("dataCategory") or {}
        if category.get("id") is None:
            delays[name, delay].alphas = alphas
        else:
            delays[name, delay].categories.append(
                CategoryAlphas(id=category["id"], name=category["name"], alphas=alphas)
            )
    return Distribution(count=body.get("count") or 0, regions=list(regions.values()))
