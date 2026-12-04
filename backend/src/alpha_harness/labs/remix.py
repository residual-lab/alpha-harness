"""LLM Remix Lab: an LLM searches the space around one Alpha along every axis at once.

A submittable Alpha opens a space far too large to search: every market and neutralization it
could run at, every operator of each family it uses, every field near each one it reads, every
lookback, grouping, outer shape, second signal and sign. Each axis alone has a tool; together
they multiply. So a model searches it, 20 children a call, shown a menu for every axis and what
the children before scored.

What it is steered toward is a child that is submittable *and not a copy*: BRAIN refuses an
Alpha whose daily PnL correlates 0.7 or more with one already submitted, so a child that only
tweaks its parent's decay is worth little however well it scores. Each submittable child's
correlation with the parent is measured here from both daily PnLs, and one below the task's
threshold becomes a parent in turn, so the search climbs away from where it started.

A child is checked offline before it waits for cores: settings BRAIN allows, every field
downloaded in the market it chose, the account's own operators, a VECTOR field inside a vec_
operator, and some axis moved. Its axes are read from the code where they can be (settings,
fields, grouping, operators, parameters, direction) and taken from the model for the two that
cannot (wrappers, composition). Calls never happen inside ``advance``.
"""

import json
import time
from collections import Counter
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import structlog
from sqlalchemy import func, or_, select

from ..brain.platform import GROUPING_FIELDS, INSTRUMENT_TYPE
from ..brain.schemas import SimulationSettings
from ..brain.settings_schema import valid_values
from ..catalog.queries import CatalogQueries, Tuple4
from ..db.models import Study, StudyStatus, Trial, TrialState, utcnow
from ..llm.keys import BudgetExhaustedError, LLMError, LLMUnavailable
from ..llm.prompts import LLM_REMIX_LAB
from ..tasks import spawn
from ..tools import paste_alphas
from ..tools.fields_sampler import technical, winner
from . import scheduler
from .fastexpr import (
    ParseError,
    data_fields,
    explicit,
    operator_table,
    parse,
    render,
    validate,
    walk_with_parents,
)
from .ga import correlation, series_of
from .objectives import FAILURE
from .params import RemixParams, params_of
from .power_pool import (
    FIELDS_PER_CALL,
    PER_CALL,
    PROPOSED,
    Rejected,
    note,
    operators_text,
    parse_alphas,
    pause,
    vectors_wrapped,
)

if TYPE_CHECKING:  # pragma: no cover
    import asyncio

    from .study import Optimizer

log = structlog.get_logger(__name__)

AXES: dict[str, str] = {
    "settings": "Settings",
    "operators": "Operators",
    "fields": "Fields",
    "parameters": "Parameters",
    "grouping": "Grouping",
    "wrappers": "Wrappers",
    "composition": "Composition",
    "direction": "Direction",
}
DECLARED_ONLY = ("wrappers", "composition")
TIERS = ("dataset", "subcategory", "category")
SETTING_NAMES = ("region", "universe", "delay", "neutralization", "decay", "truncation")
STATS = ("sharpe", "fitness", "turnover", "returns", "drawdown", "margin")
PARENTS_KEPT = 5
CORRELATED_PER_TICK = 40
ROOT = "root"

_PAIRS: dict[str, Any] = {
    "type": "array",
    "items": {
        "type": "object",
        "properties": {
            "name": {"type": "string", "enum": list(SETTING_NAMES)},
            "value": {"type": "string"},
        },
        "required": ["name", "value"],
        "additionalProperties": False,
    },
}
SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "alphas": {
            "type": "array",
            "minItems": PER_CALL,
            "maxItems": PER_CALL,
            "items": {
                "type": "object",
                "properties": {
                    "expression": {"type": "string"},
                    "settings": _PAIRS,
                    "axes": {"type": "array", "items": {"type": "string", "enum": list(AXES)}},
                },
                "required": ["expression", "settings", "axes"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["alphas"],
    "additionalProperties": False,
}

_calls: dict[int, asyncio.Task[None]] = {}
_retry: dict[int, float] = {}


@dataclass(frozen=True, slots=True)
class ParentField:
    id: str
    dataset: str | None
    subcategory: str | None
    category: str | None
    type: str | None
    description: str


@dataclass(frozen=True, slots=True)
class Parent:
    """The Alpha a task starts from, as BRAIN holds it."""

    alpha_id: str
    expression: str
    settings: dict[str, Any]
    stats: dict[str, float]
    checks: list[dict[str, Any]]
    fields: tuple[ParentField, ...]
    problems: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class Origin:
    """The parent one call writes children of: the task's own, or a child promoted since.
    ``number`` is the promoted child's trial, ``None`` for the task's own parent."""

    number: int | None
    expression: str
    settings: dict[str, Any]
    stats: dict[str, float]
    correlation: float | None
    generation: int

    @property
    def key(self) -> str:
        return ROOT if self.number is None else str(self.number)


@dataclass(frozen=True, slots=True)
class MenuField:
    id: str
    type: str
    coverage: float | None
    dataset: str
    tier: str
    description: str


def stats_of(body: dict[str, Any]) -> dict[str, float]:
    """The in-sample numbers BRAIN reported for an Alpha, the ones the prompt shows."""
    measured = body.get("is")
    found: dict[str, float] = {}
    if isinstance(measured, dict):
        for name in STATS:
            value: object = measured.get(name)
            if isinstance(value, int | float) and not isinstance(value, bool):
                found[name] = float(value)
    return found


def checks_in(body: dict[str, Any]) -> list[dict[str, Any]]:
    measured = body.get("is")
    raw: object = measured.get("checks") if isinstance(measured, dict) else None
    return [c for c in raw if isinstance(c, dict)] if isinstance(raw, list) else []


def scope_of(settings: dict[str, Any]) -> Tuple4:
    return Tuple4(
        instrument_type=str(settings.get("instrumentType") or INSTRUMENT_TYPE),
        region=str(settings.get("region") or ""),
        delay=int(settings.get("delay") or 0),
        universe=str(settings.get("universe") or ""),
    )


async def parent_from(queries: CatalogQueries, alpha_id: str, body: dict[str, Any]) -> Parent:
    """The parent as BRAIN's ``GET /alphas/{id}`` holds it, each field it reads found in the
    downloaded catalog of its own market."""
    regular = body.get("regular")
    code: object = regular.get("code") if isinstance(regular, dict) else None
    settings = dict(body.get("settings") or {})
    stats, checks = stats_of(body), checks_in(body)

    def refused(why: str) -> Parent:
        return Parent(alpha_id, "", settings, stats, checks, (), (why,))

    if not isinstance(code, str) or not code.strip():
        return refused(
            f"{alpha_id} has no regular expression. LLM Remix Lab takes a regular Alpha."
        )
    try:
        tree = parse(code)
    except ParseError as exc:
        return refused(f"Its expression could not be parsed: {exc}")
    scope = scope_of(settings)
    if scope.instrument_type != INSTRUMENT_TYPE:
        return refused(f"LLM Remix Lab writes {INSTRUMENT_TYPE} Alphas; {alpha_id} is not one.")
    problems: list[str] = []
    fields: list[ParentField] = []
    for name in data_fields(tree):
        row = await queries.field(scope, name)
        if row is None:
            problems.append(
                f"{name} is not in the downloaded catalog for {scope.label}. Download it in Data."
            )
            fields.append(ParentField(name, None, None, None, None, ""))
            continue
        fields.append(
            ParentField(
                name,
                str(row["dataset_id"]),
                str(row.get("subcategory_id") or "") or None,
                str(row.get("category_id") or "") or None,
                str(row["field_type"]),
                str(row.get("description") or ""),
            )
        )
    return Parent(alpha_id, code, settings, stats, checks, tuple(fields), tuple(problems))


def held(settings: dict[str, Any]) -> dict[str, Any]:
    """Settings as a child runs at them: BRAIN's request, the mode left to Settings."""
    kept = {k: v for k, v in settings.items() if k != "simulationMode"}
    return SimulationSettings.model_validate(kept).model_dump(by_alias=True, exclude_none=True)


def root_of(run: RemixParams) -> Origin:
    return Origin(None, run.expression, held(run.parent_settings), run.stats, None, 0)


def short(settings: dict[str, Any]) -> str:
    """Settings in one line: market, neutralization, decay, truncation."""
    return (
        f"{settings.get('region')} {settings.get('universe')} D{settings.get('delay')} · "
        f"{settings.get('neutralization')} · decay {settings.get('decay')} · "
        f"truncation {settings.get('truncation')}"
    )


def numbers_line(stats: dict[str, Any]) -> str:
    parts = [
        f"{name.title()} {float(stats[name]):.2f}"
        for name in STATS
        if isinstance(stats.get(name), int | float)
    ]
    return " · ".join(parts) or "not measured"


def _same(a: object, b: object) -> bool:
    return str(a).strip().casefold() == str(b).strip().casefold()


def axes_between(
    before: Origin | str,
    after: str,
    settings_before: dict[str, Any],
    settings_after: dict[str, Any],
) -> set[str]:
    """The axes the code shows ``after`` moved along from ``before``."""
    old = parse(before if isinstance(before, str) else before.expression)
    new = parse(after)

    def operators(tree: Any) -> Counter[str]:
        return Counter(
            f"{n.kind}:{n.value}"
            for _, n, _ in walk_with_parents(tree)
            if n.kind in ("call", "binary", "ternary")
        )

    def numbers(tree: Any) -> list[float]:
        return sorted(float(n.value) for _, n, _ in walk_with_parents(tree) if n.kind == "num")

    def minus(tree: Any) -> int:
        return sum(1 for _, n, _ in walk_with_parents(tree) if n.kind == "unary" and n.value == "-")

    def groups(tree: Any) -> set[str]:
        return set(data_fields(tree, grouping=True)) - set(data_fields(tree))

    moved: set[str] = set()
    if any(not _same(settings_before.get(n), settings_after.get(n)) for n in SETTING_NAMES):
        moved.add("settings")
    if set(data_fields(old)) != set(data_fields(new)):
        moved.add("fields")
    if groups(old) != groups(new):
        moved.add("grouping")
    if operators(old) != operators(new):
        moved.add("operators")
    if numbers(old) != numbers(new):
        moved.add("parameters")
    if minus(old) % 2 != minus(new) % 2:
        moved.add("direction")
    return moved


def setting_pairs(raw: object) -> dict[str, str]:
    found: dict[str, str] = {}
    if not isinstance(raw, list):
        return found
    for item in raw:
        if not isinstance(item, dict):
            continue
        name, value = item.get("name"), item.get("value")
        if (
            isinstance(name, str)
            and name in SETTING_NAMES
            and isinstance(value, str)
            and value.strip()
        ):
            found.setdefault(name, value.strip())
    return found


type Market = tuple[str, int, str]
type FieldsAt = dict[Market, dict[str, str]]


async def fields_at(catalog: Any, market: Market, cache: FieldsAt) -> dict[str, str]:
    """Every field downloaded in one market, by type."""
    if market not in cache:
        rows = await catalog.query(
            f"SELECT field_id, field_type FROM data_field WHERE {Tuple4.WHERE}",  # noqa: S608
            [INSTRUMENT_TYPE, *market],
        )
        cache[market] = {str(r["field_id"]): str(r["field_type"]) for r in rows}
    return cache[market]


async def check(
    item: dict[str, Any],
    node: Origin,
    run: RemixParams,
    table: dict[str, Any],
    schema: dict[str, Any],
    catalog: Any,
    cache: FieldsAt,
) -> tuple[str, dict[str, Any], list[str]]:
    """A child's canonical expression, settings and axes, or :class:`Rejected` saying why it
    cannot run as written."""
    text = str(item.get("expression") or "").strip()
    try:
        tree = parse(text)
    except ParseError as exc:
        raise Rejected(f"Could not be read: {exc}") from exc
    asked = setting_pairs(item.get("settings"))
    changed = {n: v for n, v in asked.items() if not _same(v, node.settings.get(n))}
    if changed and "settings" not in run.axes:
        raise Rejected("Changes its settings, which this task keeps as the parent's.")
    given = {
        n: str(node.settings[n]) for n in paste_alphas.TITLES if node.settings.get(n) is not None
    } | changed
    found = paste_alphas.resolve(schema, given)
    if found["problems"]:
        raise Rejected(found["problems"][0])
    settings = held(found["settings"])
    market = (str(settings["region"]), int(settings["delay"]), str(settings["universe"]))
    names = await fields_at(catalog, market, cache)
    where = f"{market[0]} D{market[1]} {market[2]}"
    if stray := [f for f in data_fields(tree, grouping=True) if f not in names]:
        raise Rejected(f"{stray[0]} is not a field downloaded in {where}.")
    if "fields" not in run.axes and (
        new := sorted(set(data_fields(tree)) - set(data_fields(parse(node.expression))))
    ):
        raise Rejected(f"Reads {new[0]}, but this task keeps the parent's fields.")
    if problems := validate(tree, table, set(names)):
        raise Rejected(problems[0])
    vectors_wrapped(tree, names)
    expression = render(explicit(tree, table))
    declared: object = item.get("axes")
    moved = axes_between(node, expression, node.settings, settings)
    if isinstance(declared, list):
        moved |= {a for a in declared if a in DECLARED_ONLY and a in run.axes}
    if not moved:
        raise Rejected("Same as its parent.")
    return expression, settings, [a for a in AXES if a in moved]


async def field_menu(
    catalog: Any, settings: dict[str, Any], parent: Parent, node: Origin, tiers: list[str]
) -> list[MenuField]:
    """The fields a child could bring in at ``settings``' market, nearest tier first and the
    best covered first within one: the parent's datasets, then their subcategories, then
    their categories. Fields ``node`` reads already and dates or identifiers are left out."""
    wanted = [t for t in TIERS if t in tiers]
    found = {
        "dataset": {f.dataset for f in parent.fields if f.dataset},
        "subcategory": {f.subcategory for f in parent.fields if f.subcategory},
        "category": {f.category for f in parent.fields if f.category},
    }
    columns = {"dataset": "dataset_id", "subcategory": "subcategory_id", "category": "category_id"}
    clauses: list[str] = []
    values: list[Any] = []
    for tier in wanted:
        ids = sorted(found[tier])
        if ids:
            clauses.append(f"{columns[tier]} IN ({', '.join('?' for _ in ids)})")
            values.extend(ids)
    if not clauses:
        return []
    scope = scope_of(settings)
    rows = await catalog.query(
        f"""
        SELECT field_id, dataset_id, subcategory_id, category_id, field_type, coverage,
               description FROM data_field
        WHERE {Tuple4.WHERE} AND field_type IN ('MATRIX', 'VECTOR') AND ({" OR ".join(clauses)})
        """,  # noqa: S608
        [*scope.params, *values],
    )
    own = set(data_fields(parse(node.expression)))
    menu: list[MenuField] = []
    for r in rows:
        field_id = str(r["field_id"])
        if field_id in own or technical(field_id):
            continue
        tier = next((t for t in wanted if str(r.get(columns[t]) or "") in found[t]), None)
        if tier is None:
            continue
        menu.append(
            MenuField(
                field_id,
                str(r["field_type"]),
                r["coverage"],
                str(r["dataset_id"]),
                tier,
                str(r.get("description") or "")[:140],
            )
        )
    menu.sort(key=lambda f: (TIERS.index(f.tier), -(f.coverage or 0.0), f.id))
    return menu


def menu_line(f: MenuField) -> str:
    coverage = "?" if f.coverage is None else f"{f.coverage * 100:.0f}%"
    return f"{f.id} · {f.type} · {coverage} · {f.dataset} · {f.tier} · {f.description}"


type Markets = dict[tuple[str, int], list[str]]


async def markets_of(queries: CatalogQueries, node: Origin) -> Markets:
    """The universes holding every field ``node`` reads, by region and delay."""
    placed = data_fields(parse(node.expression), grouping=True)
    by: Markets = {}
    for region, delay, universe in sorted(await paste_alphas.markets_holding(queries, placed, {})):
        by.setdefault((region, delay), []).append(universe)
    return by


def market_lines(schema: dict[str, Any], by: Markets) -> list[str]:
    """A line per region and delay: its universes, and the neutralizations BRAIN offers."""
    lines: list[str] = []
    for (region, delay), universes in by.items():
        market = {"instrumentType": INSTRUMENT_TYPE, "region": region, "delay": delay}
        offered = [str(n) for n in valid_values(schema, "neutralization", market) if n != "NONE"]
        lines.append(
            f"{region} D{delay}: universes {', '.join(universes)}"
            + (f" · neutralizations {', '.join(offered)}" if offered else "")
        )
    return lines


AXIS_HINTS: dict[str, str] = {
    "settings": "the markets and neutralizations listed below; decay 0 to 512; truncation 0 to 1",
    "operators": "the operators listed, one family for another",
    "fields": "the fields listed below, nearest tier first",
    "parameters": "lookbacks and constants",
    "grouping": "the grouping fields listed, or a bucket of a field",
    "wrappers": "rank, zscore, scale, smoothing, trade_when, residuals",
    "composition": "a second signal from the fields listed",
    "direction": "the sign of the whole or a part",
}


def user_prompt(
    parent: Parent,
    node: Origin,
    run: RemixParams,
    operators: list[dict[str, Any]],
    markets: list[str],
    menu: list[MenuField],
    memory: str,
    offset: int,
    budget: int,
) -> tuple[str, int]:
    """The user turn, and how many menu fields it shows.

    What every call of the task repeats comes first, for the providers' prompt caches: the
    axes allowed, the operators, the task's own parent. Then this call's parent and its menus,
    and what changes on every call last.
    """
    allowed = [a for a in AXES if a in run.axes]
    head = "\n\n".join(
        [
            "AXES ALLOWED\n" + "\n".join(f"{a}: {AXIS_HINTS[a]}" for a in allowed),
            "OPERATORS\n" + operators_text(operators),
            "GROUPING FIELDS\n" + ", ".join(GROUPING_FIELDS),
            f"THE TASK'S PARENT · {parent.alpha_id}\n{parent.expression}\n"
            f"{short(held(parent.settings))}\nIn sample: {numbers_line(parent.stats)}",
        ]
    )
    this = (
        "THIS CALL'S PARENT · the task's own"
        if node.number is None
        else f"THIS CALL'S PARENT · child {node.number}, generation {node.generation}, "
        f"correlation with the task's parent {node.correlation:.2f}"
        if node.correlation is not None
        else f"THIS CALL'S PARENT · child {node.number}, generation {node.generation}"
    )
    middle = "\n\n".join(
        [
            f"{this}\n{node.expression}\n{short(node.settings)}\n"
            f"In sample: {numbers_line(node.stats)}",
            *(
                ["MARKETS HOLDING ITS FIELDS\n" + ("\n".join(markets) or "Only its own.")]
                if "settings" in run.axes
                else []
            ),
        ]
    )
    ask = f"Write {PER_CALL} children of this call's parent, along the axes allowed."
    tail = "\n\n".join(
        [
            f"WHAT EARLIER CHILDREN DID\n{memory}",
            *(["DIRECTION\n" + run.idea, f"{ask} Follow the direction."] if run.idea else [ask]),
        ]
    )
    room = budget * 4 - len(LLM_REMIX_LAB) - len(head) - len(middle) - len(tail) - 300
    total = len(menu) if "fields" in run.axes or "composition" in run.axes else 0
    start = offset % total if total else 0
    ordered = menu[start:] + menu[:start] if total else []
    lines: list[str] = []
    for f in ordered[:FIELDS_PER_CALL]:
        line = menu_line(f)
        if room - len(line) < 0:
            break
        room -= len(line) + 1
        lines.append(line)
    fields = (
        [
            f"FIELDS NEAR ITS OWN · {start + 1}-{start + len(lines)} of {total:,}, "
            "nearest tier first, best covered first\n" + "\n".join(lines)
        ]
        if lines
        else []
    )
    return "\n\n".join([head, middle, *fields, tail]), len(lines)


def axis_tally(llm: dict[str, Any]) -> dict[str, dict[str, int]]:
    raw: object = llm.get("axes")
    found: dict[str, dict[str, int]] = {}
    if isinstance(raw, dict):
        for axis, counts in raw.items():
            if axis in AXES and isinstance(counts, dict):
                found[str(axis)] = {str(k): int(v) for k, v in counts.items()}
    return found


def tally_text(tally: dict[str, dict[str, int]]) -> str:
    lines = [
        f"{axis}: {c.get('tried', 0)} simulated, {c.get('winners', 0)} submittable, "
        f"{c.get('promoted', 0)} far enough from the parent to become parents"
        for axis in AXES
        if (c := tally.get(axis)) and c.get("tried")
    ]
    return "\n".join(lines)


async def memory_of(optimizer: Optimizer, study_id: int, tally: dict[str, dict[str, int]]) -> str:
    """What the task's children did, as the few lines the prompt shows: the axes paying off,
    the best children with what failed and how close they sit to the parent, what waits to
    be simulated and what was thrown away."""
    mine = Trial.study_id == study_id
    async with optimizer.db.session() as session:
        done = (
            await session.scalars(
                select(Trial)
                .where(mine, Trial.state == TrialState.COMPLETE, Trial.score > FAILURE)
                .order_by(Trial.score.desc(), Trial.number)
                .limit(15)
            )
        ).all()
        waiting = (
            await session.scalars(
                select(Trial)
                .where(
                    mine,
                    or_(
                        Trial.state.in_([TrialState.QUEUED, TrialState.RUNNING]),
                        Trial.message == PROPOSED,
                    ),
                )
                .order_by(Trial.number.desc())
                .limit(10)
            )
        ).all()[::-1]
        thrown = (
            await session.scalars(
                select(Trial)
                .where(mine, func.json_extract(Trial.params, "$.rejected") == 1)
                .order_by(Trial.number.desc())
                .limit(6)
            )
        ).all()[::-1]
    parts: list[str] = []
    if text := tally_text(tally):
        parts.append("By axis:\n" + text)
    if done:
        parts.append("Best simulated, by Sharpe:\n" + "\n".join(_done_line(t) for t in done))
    if waiting:
        parts.append(
            "Not simulated yet:\n"
            + "\n".join(
                f"{(t.expression or '')[:240]} | {short(t.settings or {})}" for t in waiting
            )
        )
    if thrown:
        parts.append(
            "Thrown away before simulating:\n"
            + "\n".join(f"{(t.expression or '')[:200]} | {(t.message or '')[:120]}" for t in thrown)
        )
    return "\n\n".join(parts) or "None yet."


def _done_line(t: Trial) -> str:
    params = t.params or {}
    result = t.result or {}
    failed = [str(c) for c in result.get("failedChecks") or []]
    corr = params.get("corr")
    verdict = (
        "submittable"
        if params.get("winner")
        else ("failed " + ", ".join(failed[:4]) if failed else "not submittable")
    )
    return " | ".join(
        [
            numbers_line(result.get("stats") or {}),
            verdict,
            f"correlation with parent {float(corr):.2f}"
            if corr is not None
            else "correlation not measured",
            "axes " + (", ".join(params.get("axes") or []) or "?"),
            (t.expression or "")[:240],
            short(t.settings or {}),
        ]
    )


async def parents_of(optimizer: Optimizer, row: Study, run: RemixParams) -> list[Origin]:
    """The task's own parent, then the best of the children promoted since."""
    async with optimizer.db.session() as session:
        promoted = (
            await session.scalars(
                select(Trial)
                .where(
                    Trial.study_id == row.id,
                    func.json_extract(Trial.params, "$.promoted") == 1,
                )
                .order_by(Trial.score.desc(), Trial.number)
                .limit(PARENTS_KEPT)
            )
        ).all()
    found = [root_of(run)]
    for t in promoted:
        corr = (t.params or {}).get("corr")
        found.append(
            Origin(
                t.number,
                t.expression or "",
                held(t.settings or {}),
                dict((t.result or {}).get("stats") or {}),
                None if corr is None else float(corr),
                int(t.generation or 1),
            )
        )
    return found


async def harvest(optimizer: Optimizer, row: Study) -> None:
    """Read every newly finished child once: count it against its axes, mark the submittable
    ones, measure those against the parent's daily PnL as it arrives, and promote the ones
    far enough from it to be parents. Runs inside ``advance``, under the task's lock."""
    async with optimizer.db.session() as session:
        stored = await session.get(Study, row.id)
        if stored is None:
            return
        run = params_of(stored, RemixParams)
        tally = axis_tally(run.llm)
        unread = (
            await session.scalars(
                select(Trial)
                .where(
                    Trial.study_id == row.id,
                    Trial.state == TrialState.COMPLETE,
                    Trial.read.is_(None),
                )
                .order_by(Trial.number)
                .limit(500)
            )
        ).all()
        origins = {
            int(t.params["fullOf"]) for t in unread if (t.params or {}).get("fullOf") is not None
        }
        axes_of: dict[int, list[str]] = {}
        if origins:
            for number, params in (
                await session.execute(
                    select(Trial.number, Trial.params).where(
                        Trial.study_id == row.id, Trial.number.in_(origins)
                    )
                )
            ).tuples():
                axes_of[number] = list((params or {}).get("axes") or [])
        for t in unread:
            params = dict(t.params or {})
            params["read"] = True
            full_of = params.get("fullOf")
            axes = list(params.get("axes") or [])
            if full_of is not None:
                axes = axes or axes_of.get(int(full_of), [])
                params["axes"] = axes
            counted = [a for a in axes if a in AXES]
            if full_of is None:
                for axis in counted:
                    tally.setdefault(axis, {})["tried"] = tally.get(axis, {}).get("tried", 0) + 1
            if winner(t):
                params["winner"] = True
                for axis in counted:
                    tally.setdefault(axis, {})["winners"] = (
                        tally.get(axis, {}).get("winners", 0) + 1
                    )
            t.params = params

        pending = (
            await session.scalars(
                select(Trial)
                .where(
                    Trial.study_id == row.id,
                    func.json_extract(Trial.params, "$.winner") == 1,
                    func.json_extract(Trial.params, "$.measured").is_(None),
                    Trial.alpha_id.is_not(None),
                )
                .order_by(Trial.number)
                .limit(CORRELATED_PER_TICK)
            )
        ).all()
        if pending:
            ids = [run.alpha_id, *(str(t.alpha_id) for t in pending)]
            days = await optimizer.alphas.daily_pnl(ids)
            root = series_of(days.get(run.alpha_id) or {})
            lacking = [a for a in ids if a not in days]
            if lacking and optimizer.backfill is not None:
                optimizer.backfill.schedule_returns(lacking)
            for t in pending:
                child = series_of(days.get(str(t.alpha_id)) or {})
                if root is None or child is None:
                    continue
                params = dict(t.params or {})
                params["measured"] = True
                corr = correlation(root, child)
                params["corr"] = None if corr is None else round(corr, 3)
                if corr is not None and abs(corr) < run.promote_below:
                    params["promoted"] = True
                    for axis in params.get("axes") or []:
                        if axis in AXES:
                            counts = tally.setdefault(axis, {})
                            counts["promoted"] = counts.get("promoted", 0) + 1
                t.params = params
        if unread or pending:
            run.llm = {**run.llm, "axes": tally}
            stored.sampler_params = run.dump()
        await session.commit()


async def refill(optimizer: Optimizer, row: Study, want: int, waiting: bool) -> int:
    await harvest(optimizer, row)
    await scheduler.close_refused(optimizer, row.id, PROPOSED)
    async with optimizer.db.session() as session:
        ready = list(
            (
                await session.scalars(
                    select(Trial)
                    .where(
                        Trial.study_id == row.id,
                        Trial.state == TrialState.PRUNED,
                        Trial.message == PROPOSED,
                    )
                    .order_by(Trial.number)
                )
            ).all()
        )
        batch = ready[:want] if want > 0 else []
        sent = await scheduler.send_parked(optimizer, row, batch) if batch else 0
    left = len(ready) - sent
    llm = params_of(row, RemixParams).llm
    calls = int(llm.get("calls") or 0)
    cap = max(3, 2 * -(-row.max_trials // PER_CALL))
    stop = (
        "the last 3 LLM calls wrote no new valid child"
        if int(llm.get("empty") or 0) >= 3
        else (f"it reached {cap} LLM calls" if calls >= cap else None)
    )
    busy = row.id in _calls and not _calls[row.id].done()
    if (
        not stop
        and not busy
        and left < row.batch_size
        and time.monotonic() >= _retry.get(row.id, 0.0)
    ):
        _calls[row.id] = spawn(_write(optimizer, row.id), name=f"remix-{row.id}")
    elif stop and not busy and not (waiting or sent or left):
        await scheduler.finish(optimizer, row.id, StudyStatus.COMPLETE, f"Stopped: {stop}.")
    return sent


async def _write(optimizer: Optimizer, study_id: int) -> None:
    try:
        row = await optimizer.get(study_id)
        if row is None or row.status != StudyStatus.RUNNING:
            return None
        run = params_of(row, RemixParams)
        llm = dict(run.llm)
        by = dict(llm.get("byParent") or {})
        nodes = await parents_of(optimizer, row, run)
        node = min(nodes, key=lambda n: (by.get(n.key, {}).get("calls", 0), nodes.index(n)))
        refs = [run.model]
        if not run.only_model:
            refs += [str(m["ref"]) for m in await optimizer.llm.runnable()]
        models = [m for ref in dict.fromkeys(refs) if (m := optimizer.llm.registry.get(ref))]
        operators = await optimizer.metadata.cached_operators() or []
        schema = await optimizer.metadata.cached_settings_schema()
        catalog = optimizer.alphas.catalog
        queries = CatalogQueries(catalog)
        body = {
            "regular": {"code": run.expression},
            "settings": run.parent_settings,
            "is": dict(run.stats),
        }
        parent = await parent_from(queries, run.alpha_id, body)
        if not models:
            return await pause(
                optimizer,
                study_id,
                f"{run.model} is no longer set up. Set it up again under LLM Integration › "
                "Models, then resume.",
            )
        if not operators or not schema:
            return await pause(
                optimizer,
                study_id,
                "Your BRAIN operators or settings could not be read. Sign in again, then resume.",
            )
        if parent.problems:
            return await pause(optimizer, study_id, f"{parent.problems[0]} Then resume.")

        menu = await field_menu(catalog, node.settings, parent, node, run.tiers)
        markets = (
            market_lines(schema, await markets_of(queries, node)) if "settings" in run.axes else []
        )
        memory = await memory_of(optimizer, study_id, axis_tally(llm))
        offset = int(by.get(node.key, {}).get("offset", 0))
        items: list[dict[str, Any]] = []
        answered = False
        failing: str | None = None
        spent: list[BudgetExhaustedError] = []
        down: LLMUnavailable | None = None
        entry: dict[str, Any] = {}
        model = models[0]
        shown = 0
        for model in models:
            user, shown = user_prompt(
                parent, node, run, operators, markets, menu, memory, offset, model.prompt_tokens
            )
            entry = {
                "at": utcnow().isoformat(),
                "parent": node.key,
                "model": model.id,
                "fields": shown,
            }
            try:
                answer = await optimizer.llm.generate(
                    system=LLM_REMIX_LAB,
                    user=user,
                    model_ref=model.ref,
                    response_schema=SCHEMA,
                    temperature=1.0,
                )
            except BudgetExhaustedError as exc:
                spent.append(exc)
                continue
            except LLMUnavailable as exc:
                down = exc
                continue
            except LLMError as exc:
                _retry[study_id] = time.monotonic() + 60.0
                entry["error"] = str(exc)[:300]
                llm["failed"] = int(llm.get("failed") or 0) + 1
                if llm["failed"] >= 3:
                    llm["failed"] = 0
                    failing = f"The LLM failed 3 times in a row: {exc}"
                break
            answered = True
            items = parse_alphas(answer.text)[:40]
            entry["tokens"] = answer.total_tokens
            if not items:
                entry["error"] = "The answer was not the JSON asked for: " + answer.text[:200]
            break
        else:
            if down is None:
                _retry[study_id] = time.monotonic() + max(5.0, min(e.retry_after for e in spent))
                if any(e.daily for e in spent):
                    reason = (
                        str(spent[0])
                        if len(spent) == 1
                        else f"all {len(spent)} models a Key can run have used their daily "
                        "allowance. The task carries on when the first one resets."
                    )
                    await note(optimizer, study_id, f"Waiting for LLM budget: {reason}")
                return None
            _retry[study_id] = time.monotonic() + 60.0
            entry["error"] = str(down)[:300]

        table = operator_table(operators)
        cache: FieldsAt = {}
        checked: list[tuple[str, dict[str, Any] | None, list[str], str]] = []
        for item in items:
            text = str(item.get("expression") or "").strip()
            try:
                expression, settings, axes = await check(
                    item, node, run, table, schema, catalog, cache
                )
                checked.append((expression, settings, axes, ""))
            except Rejected as exc:
                checked.append((text, None, [], str(exc)))

        async with optimizer.lock(study_id), optimizer.db.session() as session:
            stored = await session.get(Study, study_id)
            if stored is None:
                return None
            tried = (
                await session.execute(
                    select(Trial.expression, Trial.settings).where(Trial.study_id == study_id)
                )
            ).tuples()
            seen = {json.dumps([e, s or {}], sort_keys=True) for e, s in tried}
            seen.add(
                json.dumps(
                    [render(explicit(parse(run.expression), table)), root_of(run).settings],
                    sort_keys=True,
                )
            )
            last = await session.scalar(
                select(func.max(Trial.number)).where(Trial.study_id == study_id)
            )
            number = -1 if last is None else last
            valid = rejected = 0
            lineage = {"parent": node.number, "model": model.id}
            for expression, settings, axes, why in checked:
                number += 1
                key = json.dumps([expression, settings or {}], sort_keys=True)
                if settings is not None and key in seen:
                    settings, why = None, "Already written in this task."
                if settings is None:
                    rejected += 1
                    session.add(
                        Trial(
                            study_id=study_id,
                            number=number,
                            params={**lineage, "rejected": True},
                            distributions={},
                            expression=expression[:2000],
                            settings={},
                            state=TrialState.PRUNED,
                            message=why[:500],
                            finished_at=utcnow(),
                        )
                    )
                    continue
                seen.add(key)
                valid += 1
                session.add(
                    Trial(
                        study_id=study_id,
                        number=number,
                        params={**lineage, "axes": axes},
                        distributions={},
                        expression=expression,
                        settings=settings,
                        state=TrialState.PRUNED,
                        message=PROPOSED,
                        generation=node.generation + 1,
                    )
                )
            params = params_of(stored, RemixParams)
            llm = dict(params.llm) | {k: llm[k] for k in ("failed",) if k in llm}
            if items:
                llm["failed"] = 0
            if answered:
                llm["calls"] = int(llm.get("calls") or 0) + 1
                llm["empty"] = 0 if valid else int(llm.get("empty") or 0) + 1
                by = dict(llm.get("byParent") or {})
                mine = dict(by.get(node.key) or {})
                mine["calls"] = int(mine.get("calls") or 0) + 1
                total = len(menu)
                mine["offset"] = (offset % total + shown) % total if total else 0
                by[node.key] = mine
                llm["byParent"] = by
                tally = dict(llm.get("byModel") or {})
                tally[model.id] = int(tally.get(model.id) or 0) + 1
                llm["byModel"] = tally
            entry |= {"valid": valid, "rejected": rejected}
            params.llm = llm
            params.calls = [*params.calls, entry][-100:]
            stored.sampler_params = params.dump()
            if valid and stored.message and stored.message.startswith("Waiting for LLM budget"):
                stored.message = None
        await optimizer.notify()
        if failing:
            await pause(optimizer, study_id, failing)
    except Exception:
        log.exception("remix.write_failed", study_id=study_id)
        _retry[study_id] = time.monotonic() + 60.0


if __name__ == "__main__":
    import asyncio
    import random
    import sys
    import tempfile
    from datetime import date, timedelta
    from pathlib import Path
    from types import SimpleNamespace

    from ..db.models import Study as StudyRow
    from ..db.sqlite import Database
    from .params import LLM_REMIX_LAB as SAMPLER

    def choices(*values: str) -> list[dict[str, str]]:
        return [{"value": v, "label": v.title()} for v in values]

    schema: dict[str, Any] = {
        "instrumentType": {"choices": choices("EQUITY")},
        "region": {"choices": {"instrumentType": {"EQUITY": choices("USA", "ASI")}}},
        "delay": {"choices": {"region": {"USA": choices("1"), "ASI": choices("1")}}},
        "universe": {
            "choices": {"region": {"USA": choices("TOP3000"), "ASI": choices("MINVOL1M")}}
        },
        "neutralization": {
            "choices": {
                "region": {r: choices("NONE", "INDUSTRY", "SECTOR") for r in ("USA", "ASI")}
            }
        },
        "pasteurization": {"choices": choices("ON", "OFF")},
        "nanHandling": {"choices": choices("ON", "OFF")},
        "maxTrade": {"choices": choices("ON", "OFF")},
        "maxPosition": {"choices": choices("ON", "OFF")},
        "language": {"choices": choices("FASTEXPR")},
    }
    usa = {"USA": ["eps", "sales", "assets", "buzz", "industry", "sector"], "ASI": ["eps"]}
    kinds = {"buzz": "VECTOR", "industry": "GROUP", "sector": "GROUP"}

    class Catalog:
        async def query(self, sql: str, params: list[Any]) -> list[dict[str, Any]]:
            if "subcategory_id IN" in sql or "dataset_id IN" in sql:
                return [
                    {
                        "field_id": f,
                        "dataset_id": d,
                        "subcategory_id": s,
                        "category_id": "fnd",
                        "field_type": "MATRIX",
                        "coverage": c,
                        "description": f,
                    }
                    for f, d, s, c in (
                        ("sales", "fnd6", "fnd6s", 0.9),
                        ("debt", "fnd7", "fnd6s", 0.95),
                        ("cash", "fnd8", "other", 0.99),
                        ("eps", "fnd6", "fnd6s", 1.0),
                    )
                ]
            return [
                {"field_id": f, "field_type": kinds.get(f, "MATRIX")}
                for f in usa.get(params[1], [])
            ]

    settings = {
        "instrumentType": "EQUITY",
        "region": "USA",
        "universe": "TOP3000",
        "delay": 1,
        "neutralization": "INDUSTRY",
        "decay": 4,
        "truncation": 0.08,
        "pasteurization": "ON",
        "nanHandling": "OFF",
        "language": "FASTEXPR",
        "maxTrade": "OFF",
    }
    node = Origin(None, "group_rank(ts_mean(eps, 20), industry)", held(settings), {}, None, 0)
    table = operator_table(
        [
            {"name": n, "definition": d}
            for n, d in (
                ("group_rank", "group_rank(x, group)"),
                ("ts_mean", "ts_mean(x, d)"),
                ("ts_decay_linear", "ts_decay_linear(x, d)"),
                ("rank", "rank(x)"),
                ("vec_avg", "vec_avg(x)"),
                ("divide", "divide(x, y)"),
            )
        ]
    )
    everything = RemixParams(region="USA", delay=1, axes=list(AXES), tiers=list(TIERS))
    no_settings = RemixParams(
        region="USA", delay=1, axes=["fields", "parameters"], tiers=["dataset"]
    )
    no_fields = RemixParams(region="USA", delay=1, axes=["settings", "operators"], tiers=[])

    def verdict_of(item: dict[str, Any], run: RemixParams = everything) -> Any:
        try:
            expression, s, axes = asyncio.run(check(item, node, run, table, schema, Catalog(), {}))
        except Rejected as exc:
            return f"rejected: {exc}"
        return expression, s["decay"], axes

    def child(expression: str, **given: str) -> dict[str, Any]:
        return {
            "expression": expression,
            "settings": [{"name": k, "value": v} for k, v in given.items()],
            "axes": [],
        }

    menu = asyncio.run(
        field_menu(
            Catalog(),
            node.settings,
            Parent(
                "p",
                node.expression,
                settings,
                {},
                [],
                (ParentField("eps", "fnd6", "fnd6s", "fnd", "MATRIX", ""),),
                (),
            ),
            node,
            ["dataset", "subcategory"],
        )
    )
    checks: dict[str, tuple[object, object]] = {
        "a field and a lookback: both axes": (
            verdict_of(child("group_rank(ts_mean(sales, 60), industry)")),
            ("group_rank(ts_mean(sales, 60), industry)", 4, ["fields", "parameters"]),
        ),
        "a setting changes only where allowed": (
            (
                verdict_of(child("group_rank(ts_mean(eps, 20), industry)", decay="8")),
                verdict_of(
                    child("group_rank(ts_mean(sales, 20), industry)", decay="8"), no_settings
                ),
            ),
            (
                ("group_rank(ts_mean(eps, 20), industry)", 8, ["settings"]),
                "rejected: Changes its settings, which this task keeps as the parent's.",
            ),
        ),
        "a new field only where allowed": (
            verdict_of(child("group_rank(ts_mean(sales, 20), industry)"), no_fields),
            "rejected: Reads sales, but this task keeps the parent's fields.",
        ),
        "fields must be downloaded in the market chosen": (
            verdict_of(
                child("group_rank(ts_mean(sales, 20), industry)", region="ASI", universe="MINVOL1M")
            ),
            "rejected: sales is not a field downloaded in ASI D1 MINVOL1M.",
        ),
        "the operator family, the grouping and the sign are read from the code": (
            verdict_of(child("-group_rank(ts_decay_linear(eps, 20), sector)")),
            (
                "-group_rank(ts_decay_linear(eps, 20), sector)",
                4,
                ["operators", "grouping", "direction"],
            ),
        ),
        "the parent again is no child": (
            verdict_of(child("group_rank(ts_mean(eps, 20), industry)")),
            "rejected: Same as its parent.",
        ),
        "wrappers are the model's word, when allowed": (
            verdict_of(
                {**child("rank(group_rank(ts_mean(eps, 20), industry))"), "axes": ["wrappers"]}
            )[2],
            ["operators", "wrappers"],
        ),
        "a vector outside vec_ is refused": (
            verdict_of(child("group_rank(buzz, industry)")),
            "rejected: buzz is a VECTOR field: put it straight inside a vec_ operator.",
        ),
        "nearest tier first, its own fields left out": (
            [(f.id, f.tier) for f in menu],
            [("sales", "dataset"), ("debt", "subcategory")],
        ),
    }

    async def harvested() -> tuple[dict[str, Any], dict[int, dict[str, Any]]]:
        rng = random.Random(3)
        start = date(2020, 1, 1)
        days = {
            alpha: {start + timedelta(days=i): rng.gauss(0, 1) for i in range(400)}
            for alpha in ("parent", "far")
        }
        days["near"] = {d: v + rng.gauss(0, 0.05) for d, v in days["parent"].items()}
        passing = {"checks": [{"name": n, "result": "PASS"} for n in ("LOW_SHARPE", "LOW_FITNESS")]}
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "harness.db")
            try:
                await db.create_all()
                async with db.session() as session:
                    study = StudyRow(
                        name="remix",
                        template_source="rank(eps)",
                        sampler=SAMPLER,
                        sampler_params=RemixParams(region="USA", delay=1, alpha_id="parent").dump(),
                        task="remix",
                        status=StudyStatus.RUNNING,
                    )
                    session.add(study)
                    await session.flush()
                    for number, alpha, axes, result in (
                        (0, "far", ["fields", "grouping"], passing),
                        (1, "near", ["parameters"], passing),
                        (
                            2,
                            "lost",
                            ["settings"],
                            {"checks": [{"name": "LOW_SHARPE", "result": "FAIL"}]},
                        ),
                    ):
                        session.add(
                            Trial(
                                study_id=study.id,
                                number=number,
                                params={"axes": axes},
                                expression="rank(eps)",
                                settings={},
                                alpha_id=alpha,
                                state=TrialState.COMPLETE,
                                result=result,
                                values=[1.0],
                            )
                        )
                async with db.session() as session:
                    row = await session.get(StudyRow, study.id)
                if row is None:
                    raise SystemExit("the task was not stored")

                async def daily_pnl(ids: list[str]) -> dict[str, dict[date, float]]:
                    return {a: days[a] for a in ids if a in days}

                asked: list[str] = []
                optimizer: Any = SimpleNamespace(
                    db=db,
                    alphas=SimpleNamespace(daily_pnl=daily_pnl),
                    backfill=SimpleNamespace(schedule_returns=asked.extend),
                )
                await harvest(optimizer, row)
                async with db.session() as session:
                    stored = await session.get(StudyRow, study.id)
                    trials = (
                        await session.scalars(select(Trial).where(Trial.study_id == study.id))
                    ).all()
                    if stored is None:
                        raise SystemExit("the task went missing")
                    return params_of(stored, RemixParams).llm, {
                        t.number: dict(t.params) for t in trials
                    }
            finally:
                await db.dispose()

    llm, after = asyncio.run(harvested())
    checks["an uncorrelated submittable child becomes a parent"] = (
        (after[0].get("promoted"), after[1].get("promoted"), after[2].get("winner")),
        (True, None, None),
    )
    checks["correlation with the parent is kept"] = (
        (abs(after[0]["corr"]) < 0.3, after[1]["corr"] > 0.95),
        (True, True),
    )
    checks["each axis counts what it tried and what paid"] = (
        (llm["axes"]["fields"], llm["axes"]["parameters"], llm["axes"]["settings"]),
        (
            {"tried": 1, "winners": 1, "promoted": 1},
            {"tried": 1, "winners": 1},
            {"tried": 1},
        ),
    )
    wrong = [f"{name}: {got!r}" for name, (got, want) in checks.items() if got != want]
    if wrong:
        raise SystemExit(f"remix self-check failed: {'; '.join(wrong)}")
    sys.stdout.write(f"{len(checks)} cases as expected\n")
