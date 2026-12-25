"""Search Lab: first- and second-degree Alphas over chosen datasets, searched for Sharpe.

Every field is cleaned with ``ts_backfill`` first, carried as many days as its category
needs (:data:`BACKFILL_BY_CATEGORY`). That is data cleaning, not a degree, and neither is the
vector operator a VECTOR field needs before any other operator can read it. On that base
``B`` the lab writes six shapes:

    cs(B)    ts(B, d)    group(B, g)    cs(ts(B, d))    ts(ts(B, d), d)    group(ts(B, d), g)

A run is a single-objective TPE study asked define-by-run, because the space is
conditional: a lookback exists only where a time-series operator does, a vector operator
only for a vector field, and a field only in a universe that has it. The first pass gives
every field one trial, budget permitting; after that the sampler concentrates on what
scores.
"""

import asyncio
import json
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Any

import structlog

from ..brain.platform import DEFAULT_TRUNCATION, SIMULATION_SLOTS
from ..brain.schemas import SimulationRequest, SimulationSettings
from ..catalog.queries import FieldFilter, Tuple4
from .fastexpr import OperatorInfo, operator_table

if TYPE_CHECKING:  # pragma: no cover
    import random
    from collections.abc import Sequence

    from ..catalog.queries import CatalogQueries
    from .params import SearchParams

log = structlog.get_logger(__name__)

BACKFILL = 21
BACKFILL_BY_CATEGORY = {
    "fundamental": 63,
    "analyst": 63,
    "earnings": 63,
    "institutions": 63,
    "insiders": 63,
    "option": 5,
}
LOOKBACKS = (5, 21, 63, 126, 252)
GROUPS = ("market", "sector", "industry", "subindustry")
DECAYS = (0, 3, 5, 7, 10)
TRUNCATION = DEFAULT_TRUNCATION
NEUTRALIZATIONS = ("MARKET", "SECTOR", "INDUSTRY", "SUBINDUSTRY")
MAX_CORES = SIMULATION_SLOTS
MAX_SIMULATIONS = 100_000
FAMILIES = ("cs", "ts", "group", "cs_ts", "ts_ts", "group_ts")
POOL_LIMIT = 20_000

SECOND_INPUT = {"ts": "d", "group": "group"}
OPTIONAL_UNARY = frozenset(
    {
        "abs",
        "days_from_last_change",
        "hump",
        "inverse",
        "log",
        "reverse",
        "sign",
        "sigmoid",
        "sqrt",
        "tanh",
        "ts_target_tvr_decay",
    }
)
EXCLUDED = frozenset(
    {
        "ts_backfill",
        "group_backfill",
        "ts_count_nans",
        "ts_step",
        "kth_element",
        "ts_corr",
        "ts_covariance",
        "ts_regression",
        "trade_when",
        "vector_neut",
        "regression_neut",
        "vector_proj",
        "regression_proj",
        "vec_choose",
        "group_cartesian_product",
    }
)


@dataclass(frozen=True, slots=True)
class Catalogue:
    """The account's operators that fit each slot of a shape."""

    cs: tuple[str, ...]
    ts: tuple[str, ...]
    group: tuple[str, ...]
    vector: tuple[str, ...]
    additional: tuple[str, ...]
    keywords: dict[str, str]

    def selected(self, operators: list[str]) -> Catalogue:
        wanted = set(operators)
        return replace(
            self,
            cs=tuple(op for op in self.cs + self.additional if op in wanted),
            ts=tuple(op for op in self.ts if op in wanted),
            group=tuple(op for op in self.group if op in wanted),
            additional=(),
        )


def _kind(info: OperatorInfo) -> str | None:
    if info.name in OPTIONAL_UNARY:
        return "additional"
    category = info.category.lower().replace("-", " ").replace("_", " ")
    if "vector" in category or info.name.startswith("vec_"):
        return "vector"
    if "group" in category or info.name.startswith("group_"):
        return "group"
    if "time series" in category or info.name.startswith("ts_"):
        return "ts"
    if "cross sectional" in category:
        return "cs"
    return None


def catalogue(operators: list[dict[str, Any]]) -> Catalogue:
    """Sort the account's operators into the slots a shape can use.

    Arity comes from each operator's published definition: one input for cross-sectional
    and vector operators, ``(x, d)`` for time-series, ``(x, group)`` for group operators.
    Anything else, and the cleaning operators, never fill a slot.
    """
    slots: dict[str, list[str]] = {k: [] for k in ("cs", "ts", "group", "vector", "additional")}
    keywords: dict[str, str] = {}
    for name, info in sorted(operator_table(operators, "REGULAR").items()):
        kind = _kind(info)
        if kind is None or name in EXCLUDED:
            continue
        inputs = 2 if kind in ("ts", "group") else 1
        second = SECOND_INPUT.get(kind)
        if (
            info.required == inputs
            and (info.maximum is None or info.maximum >= inputs)
            and (second is None or info.inputs[1:2] == (second,))
        ):
            slots[kind].append(name)
            if info.explicit:
                keywords[name] = ", ".join(f"{key}={value}" for key, value in info.explicit)
    return Catalogue(**{kind: tuple(names) for kind, names in slots.items()}, keywords=keywords)


def operator_pass(cat: Catalogue, operators: list[str]) -> list[dict[str, str]]:
    fixed = {
        op: {"family": family, slot: op}
        for family, slot, names in (
            ("cs", "cs", cat.cs),
            ("ts", "ts", cat.ts),
            ("group", "group_op", cat.group),
        )
        for op in names
    }
    return [fixed[op] for op in dict.fromkeys(operators) if op in fixed]


def families(cat: Catalogue) -> tuple[str, ...]:
    """The shapes this account's operators can fill."""
    has = {"cs": bool(cat.cs), "ts": bool(cat.ts), "group": bool(cat.group)}
    needs = {
        "cs": ("cs",),
        "ts": ("ts",),
        "group": ("group",),
        "cs_ts": ("cs", "ts"),
        "ts_ts": ("ts",),
        "group_ts": ("group", "ts"),
    }
    return tuple(f for f in FAMILIES if all(has[n] for n in needs[f]))


def base(
    field_id: str,
    vector_op: str | None = None,
    backfill: int = BACKFILL,
    options: str | None = None,
) -> str:
    """A field as every shape reads it: reduced to a matrix if it is a vector, then backfilled.
    ``options`` are what the vector operator must be given by name."""
    written = f", {options}" if options else ""
    inner = f"{vector_op}({field_id}{written})" if vector_op else field_id
    return f"ts_backfill({inner}, {backfill})"


def render(
    params: dict[str, Any], backfill: int = BACKFILL, keywords: dict[str, str] | None = None
) -> str:
    """The Fast Expression for one point of the search."""
    written = keywords or {}
    vector_op = params.get("vector_op")
    b = base(params["field"], vector_op, backfill, written.get(vector_op) if vector_op else None)

    def call(op: str, *inputs: object) -> str:
        options = written.get(op)
        return f"{op}({', '.join(map(str, inputs))}{', ' + options if options else ''})"

    match params["family"]:
        case "cs":
            return call(params["cs"], b)
        case "ts":
            return call(params["ts"], b, params["d"])
        case "group":
            return call(params["group_op"], b, params["group"])
        case "cs_ts":
            return call(params["cs"], call(params["ts"], b, params["d"]))
        case "ts_ts":
            inner = call(params["ts"], b, params["d"])
            return call(params["ts_outer"], inner, params["d_outer"])
        case "group_ts":
            return call(params["group_op"], call(params["ts"], b, params["d"]), params["group"])
        case _:
            raise ValueError(f"Unknown shape {params['family']!r}")


def field_choices(space: dict[str, Any]) -> dict[str, tuple[str, ...]]:
    """Per searched universe, the fields it has, in the pool's order.

    Frozen with the task, so every ``field@universe`` slot keeps one distribution. A task
    added before fields were paired with universes has no ``absent`` and offers them all.
    Tuples, which Optuna keeps as given rather than copying for every trial it asks.
    """
    absent = space.get("absent") or {}
    choices: dict[str, tuple[str, ...]] = {}
    for universe in space["universes"]:
        missing: set[str] = set(absent.get(universe) or ())
        choices[universe] = tuple(f for f in space["fields"] if f not in missing)
    return choices


def slots(space: dict[str, Any]) -> dict[str, tuple[str, ...]]:
    """Every field slot, by the name :func:`suggest` asks it under, with its choices."""
    return {f"field@{universe}": choices for universe, choices in field_choices(space).items()}


def coverage(space: dict[str, Any]) -> tuple[str, list[str]]:
    """The parameter the first pass covers, and the fields it gives a trial each."""
    return "field", list(space["fields"])


def first_pass(space: dict[str, Any], field_id: str) -> dict[str, Any]:
    """Fixed choices that try a field once, in the first universe that has it."""
    absent = space.get("absent") or {}
    universe = next(
        (u for u in space["universes"] if field_id not in set[str](absent.get(u) or ())),
        space["universes"][0],
    )
    return {"universe": universe, f"field@{universe}": field_id}


def suggest(
    trial: Any, space: dict[str, Any], choices: dict[str, tuple[str, ...]]
) -> dict[str, Any]:
    """One point, asked define-by-run: each choice exists only where its shape needs it.

    Names are shared across shapes (``ts`` and ``d`` are the same slot in every shape that
    has one), so each name keeps a single distribution for the whole run. Fields are the
    exception, because BRAIN scopes them by universe: the universe is chosen first, then a
    field from that universe's own slot, so a field is never paired with a universe that
    lacks it.
    """
    fields: dict[str, str] = space["fields"]
    universes = list(space["universes"])
    universe = (
        universes[0] if len(universes) == 1 else trial.suggest_categorical("universe", universes)
    )
    field_id = trial.suggest_categorical(f"field@{universe}", choices[universe])
    params: dict[str, Any] = {"universe": universe, "field": field_id}
    if fields[field_id] == "VECTOR":
        params["vector_op"] = trial.suggest_categorical("vector_op", list(space["vector"]))
    family = trial.suggest_categorical("family", list(space["families"]))
    params["family"] = family
    if family in ("cs", "cs_ts"):
        params["cs"] = trial.suggest_categorical("cs", list(space["cs"]))
    if family in ("ts", "cs_ts", "ts_ts", "group_ts"):
        params["ts"] = trial.suggest_categorical("ts", list(space["ts"]))
        params["d"] = trial.suggest_categorical("d", list(space["lookbacks"]))
    if family == "ts_ts":
        params["ts_outer"] = trial.suggest_categorical("ts_outer", list(space["ts"]))
        params["d_outer"] = trial.suggest_categorical("d_outer", list(space["lookbacks"]))
    if family in ("group", "group_ts"):
        params["group_op"] = trial.suggest_categorical("group_op", list(space["group"]))
        params["group"] = trial.suggest_categorical("group", list(space["groups"]))
    neutralizations = list(space["neutralizations"])
    params["neutralization"] = (
        neutralizations[0]
        if len(neutralizations) == 1
        else trial.suggest_categorical("neutralization", neutralizations)
    )
    if decays := list(space.get("decays") or ()):
        params["decay"] = (
            decays[0] if len(decays) == 1 else trial.suggest_categorical("decay", decays)
        )
    return params


class RandomTrial:
    """Stands in for an Optuna trial, to draw example points without a study."""

    def __init__(self, rng: random.Random, fixed: dict[str, str] | None = None) -> None:
        self.rng = rng
        self.fixed = fixed or {}

    def suggest_categorical(self, name: str, choices: Sequence[Any]) -> Any:
        if name in self.fixed:
            return self.fixed[name]
        return self.rng.choice(choices)


def request_for(params: dict[str, Any], run: SearchParams) -> SimulationRequest:
    return SimulationRequest(
        settings=SimulationSettings(
            region=run.region,
            delay=run.delay,
            universe=params["universe"],
            neutralization=params["neutralization"],
            decay=params.get("decay", run.decay),
            truncation=TRUNCATION,
        ),
        regular=render(
            params,
            (run.space.get("backfill") or {}).get(params["field"], BACKFILL),
            run.space.get("keywords"),
        ),
    )


def identity_of(expression: str | None, settings: dict[str, Any] | None) -> tuple[str, str]:
    """What makes two trials the same simulation: the expression and the settings."""
    return expression or "", settings_identity(settings)


def settings_identity(settings: dict[str, Any] | None) -> str:
    """Settings as :func:`identity_of` compares them.

    They go through the request model first: seeds keep the short dict stored with the Alpha
    and children the full request, so compared raw a child identical to a seed looks new.
    """
    try:
        normal = SimulationSettings.model_validate(settings or {}).model_dump(
            by_alias=True, exclude_none=True
        )
    except ValueError:
        normal = settings or {}
    return json.dumps(normal, sort_keys=True, default=str)


@dataclass(frozen=True, slots=True)
class Pool:
    fields: dict[str, str]
    universes: tuple[str, ...]
    absent: dict[str, list[str]]
    vector_skipped: int
    backfill: dict[str, int] = field(default_factory=dict[str, int])


async def field_pool(
    queries: CatalogQueries,
    *,
    region: str,
    delay: int,
    universes: list[str],
    dataset_ids: list[str],
    allow_vector: bool,
    narrow: FieldFilter | None = None,
) -> Pool:
    """Fields of the chosen datasets, and which searched universes have each.

    BRAIN scopes fields by universe, so a field missing from one universe is not dropped:
    the search only pairs it with the universes that have it. Ordered by coverage in the
    first universe, the chosen market's, so a capped first pass tries the most complete.

    ``narrow`` is the Data Explorer's filter the datasets were chosen under: only fields it
    shows are searched, read through the same query so the two can never disagree.
    """
    wanted = narrow.field_types if narrow and narrow.field_types else ("MATRIX", "VECTOR")
    types = [t for t in ("MATRIX", "VECTOR") if t in wanted]
    if not types:
        return Pool({}, (), {}, 0)
    wanted_page = (narrow or FieldFilter()).model_copy(
        update={
            "dataset_ids": list(dataset_ids),
            "field_types": types,
            "sort_by": "coverage",
            "sort_desc": True,
            "limit": POOL_LIMIT,
            "offset": 0,
        }
    )
    pages = await asyncio.gather(
        *(
            queries.fields(
                Tuple4(region=region, delay=delay, universe=universe), wanted_page, counted=False
            )
            for universe in universes
        )
    )
    found: dict[str, dict[str, str]] = {}
    carry: dict[str, int] = {}
    for universe, page in zip(universes, pages, strict=True):
        rows = page.get("results") or []
        if rows:
            found[universe] = {str(r["field_id"]): str(r["field_type"]) for r in rows}
        for r in rows:
            if (days := BACKFILL_BY_CATEGORY.get(str(r.get("category_id")))) is not None:
                carry[str(r["field_id"])] = days

    fields: dict[str, str] = {}
    for held in found.values():
        for field_id, field_type in held.items():
            fields.setdefault(field_id, field_type)
    skipped = 0
    if not allow_vector:
        skipped = sum(1 for t in fields.values() if t == "VECTOR")
        fields = {f: t for f, t in fields.items() if t != "VECTOR"}
    kept = tuple(u for u, held in found.items() if any(f in held for f in fields))
    absent = {u: [f for f in fields if f not in found[u]] for u in kept}
    return Pool(
        fields,
        kept,
        {u: ids for u, ids in absent.items() if ids},
        skipped,
        {f: days for f, days in carry.items() if f in fields},
    )


def draw(
    trial: Any, run: SearchParams, choices: dict[str, tuple[str, ...]]
) -> tuple[dict[str, Any], SimulationRequest | None]:
    """One point of the search and the simulation it becomes (see ``labs.scheduler``)."""
    params = suggest(trial, run.space, choices)
    return params, request_for(params, run)


if __name__ == "__main__":
    import random
    import sys

    from .params import SearchParams

    space: dict[str, Any] = {
        "fields": {"close": "MATRIX"},
        "families": ["cs"],
        "cs": ["rank"],
        "universes": ["TOP3000"],
        "neutralizations": ["MARKET"],
        "decays": [4, 12, 20],
    }

    def decays_sent(space: dict[str, Any], held: int = 0) -> set[int]:
        run = SearchParams(region="USA", delay=1, decay=held, space=space)
        drawn = [draw(RandomTrial(random.Random(n)), run, field_choices(space)) for n in range(40)]
        return {request.settings.decay for _, request in drawn if request is not None}

    before = {k: v for k, v in space.items() if k != "decays"}
    vectors = catalogue(
        [
            {
                "name": "vec_percentage",
                "definition": "vec_percentage(x, percentage=0.5)",
                "category": "Vector",
            },
            {"name": "vec_avg", "definition": "vec_avg(x)", "category": "Vector"},
        ]
    )

    def reduced(op: str) -> str:
        return render(
            {"family": "cs", "cs": "rank", "field": "f", "vector_op": op}, 21, vectors.keywords
        )

    checks = {
        "a vector operator is given the options BRAIN will not default": reduced("vec_percentage")
        == "rank(ts_backfill(vec_percentage(f, percentage=0.5), 21))"
        and reduced("vec_avg") == "rank(ts_backfill(vec_avg(f), 21))",
        "several decays are searched": decays_sent(space) == {4, 12, 20},
        "one decay is held": decays_sent({**space, "decays": [300]}) == {300},
        "a task added before decays were searched holds its own": decays_sent(before, 5) == {5},
    }
    if failed := [name for name, ok in checks.items() if not ok]:
        raise SystemExit(f"search self-check failed: {'; '.join(failed)}")
    sys.stdout.write(f"{len(checks)} cases as expected\n")
