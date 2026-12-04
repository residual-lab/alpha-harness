"""Paste Alphas: an LLM's output read back into simulations.

The output is expected in the shape Copy Alphas writes: ``Alpha Expression:``, the expression,
then ``Simulation Settings:`` and one ``Title: Value`` line per setting. It is read loosely,
since a model rarely keeps a format to the letter: Markdown bold, headings, bullets and code
fences are ignored, and a setting matches BRAIN's label or its value in any case.
"""

import json
import random
import re
from dataclasses import dataclass
from itertools import batched, product
from typing import Any

from ..brain.platform import (
    DEFAULT_DECAY,
    DEFAULT_NAN_HANDLING,
    DEFAULT_NEUTRALIZATION,
    DEFAULT_PASTEURIZATION,
    DEFAULT_TRUNCATION,
    INSTRUMENT_TYPE,
    LANGUAGE,
    MAX_DECAY,
    TEST_PERIOD_PATTERN,
)
from ..brain.schemas import SimulationRequest, SimulationSettings
from ..brain.settings_schema import chosen_labels, resolve_options, valid_values
from ..engine.packer import key_of
from ..labs import fastexpr
from ..labs.search import DECAYS

SETTINGS = (
    ("region", "Region"),
    ("delay", "Delay"),
    ("universe", "Universe"),
    ("language", "Language"),
    ("decay", "Decay"),
    ("truncation", "Truncation"),
    ("neutralization", "Neutralization"),
    ("pasteurization", "Pasteurization"),
    ("nanHandling", "NaN Handling"),
    ("maxTrade", "Max Trade"),
    ("maxPosition", "Max Position"),
    ("testPeriod", "Test Period"),
)
TITLES = dict(SETTINGS)
REQUIRED = ("region", "delay", "universe")
DEFAULTS: dict[str, Any] = {
    "language": LANGUAGE,
    "decay": DEFAULT_DECAY,
    "truncation": DEFAULT_TRUNCATION,
    "neutralization": DEFAULT_NEUTRALIZATION,
    "pasteurization": DEFAULT_PASTEURIZATION,
    "nanHandling": DEFAULT_NAN_HANDLING,
    "maxTrade": "OFF",
    "maxPosition": "OFF",
}


def _key(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", text.casefold())


_SETTING_KEYS = {_key(t): n for n, t in SETTINGS} | {_key(n): n for n, _ in SETTINGS}
_DECORATION = re.compile(r"^(?:[#>]+\s*|[-*+]\s+|\d+[.)]\s+)*")
_LABEL = re.compile(r"^[A-Za-z][A-Za-z /]*$")


def _label_line(raw: str) -> tuple[str, str] | None:
    """``(label, value)`` when the line is a heading or a ``Title: Value`` line, known or not.
    An unknown one, such as ``Description:``, still ends the expression above it."""
    line = _DECORATION.sub("", raw.strip()).replace("**", "").replace("__", "").strip()
    label, colon, value = line.partition(":")
    if not colon or not _LABEL.match(label.strip()):
        return None
    return _key(label), value.strip().strip("`").strip()


_PAIR = re.compile(
    r"(?<![A-Za-z])("
    + "|".join(
        sorted({r"\s*".join(t.split()) for _, t in SETTINGS} | {n for n, _ in SETTINGS}, key=len)[
            ::-1
        ]
    )
    + r")\s*\**\s*[:=]\s*\**\s*`?\s*([^|`*,;]+?)\s*`?\s*(?=[|`*,;]|$)",
    re.IGNORECASE,
)


def _pairs(raw: str) -> list[tuple[str, str]]:
    """Every setting written on a line, as ``(BRAIN name, value)``."""
    return [(_SETTING_KEYS[_key(m[1])], m[2].strip()) for m in _PAIR.finditer(raw)]


def _settings_line(raw: str, pairs: list[tuple[str, str]], after_heading: bool) -> bool:
    """Whether a line sets settings rather than mentions one: it starts with a setting or the
    Simulation Settings heading, follows that heading, or holds several. A rationale that says
    ``Decay: 10`` in passing is none of those."""
    if len(pairs) > 1 or (pairs and after_heading):
        return True
    found = _label_line(raw)
    return (
        bool(pairs)
        and found is not None
        and (found[0] in _SETTING_KEYS or found[0] == "simulationsettings")
    )


def _table_row(raw: str) -> tuple[str, str] | None:
    """``| Region | USA |``: a two-cell table row naming a setting."""
    cells = [c.strip().replace("**", "").strip("`").strip() for c in raw.split("|") if c.strip()]
    if raw.strip().startswith("|") and len(cells) == 2 and _key(cells[0]) in _SETTING_KEYS:
        return _SETTING_KEYS[_key(cells[0])], cells[1]
    return None


def parse(text: str) -> list[dict[str, Any]]:
    """Each Alpha in an LLM's output, with the settings written for it, however it is laid out.

    An Alpha is an ``Alpha Expression:`` label with the expression on it or under it, or a fenced
    code block: one waiting under a label fills it, any other starts the next Alpha, and one
    holding whole Alphas is read as its own output. Settings are read wherever a line sets
    them, the first value of each kept, for the Alpha in hand until a heading or a rule closes
    it. Settings with no open Alpha wait for the next one, and stand only if it writes none of
    its own: output that puts them above the code reads right, and prose before the first
    Alpha cannot override it. A code block nothing sets settings for is an example rather than
    an Alpha, and is left out.
    """
    drafts: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    reading = False
    fence: list[str] | None = None
    after_heading = False
    pending: dict[str, str] = {}

    def start(lines: list[str], *, fenced: bool) -> dict[str, Any]:
        draft = {"lines": lines, "given": {}, "held": dict(pending), "fenced": fenced}
        pending.clear()
        drafts.append(draft)
        return draft

    for raw in text.splitlines():
        if raw.strip().startswith("```"):
            if fence is None:
                fence = []
                continue
            labels = (_label_line(line) for line in fence)
            if any(found and found[0] == "alphaexpression" for found in labels):
                for whole in parse("\n".join(fence)):
                    current = start(whole["expression"].splitlines(), fenced=False)
                    current["given"] = whole["given"]
                current = None
            elif current is not None and reading and not current["lines"]:
                current["lines"] = fence
            else:
                current = start(fence, fenced=True)
            fence, reading = None, False
            continue
        if fence is not None:
            fence.append(raw.rstrip())
            continue
        label = _label_line(raw)
        if label is not None and label[0] == "alphaexpression":
            current = start([label[1]] if label[1] else [], fenced=False)
            reading, after_heading = True, False
            continue
        if raw.lstrip().startswith("#") and label is None:
            after_heading = "setting" in _key(raw)
            if not after_heading:
                current = None
            reading = False
            continue
        pairs = _pairs(raw)
        row = _table_row(raw)
        if row is not None:
            pairs = [row]
        if row or _settings_line(raw, pairs, after_heading):
            given = current["given"] if current is not None else None
            fresh = given is not None and any(name not in given for name, _ in pairs)
            target = given if fresh and given is not None else pending
            for name, value in pairs:
                target.setdefault(name, value)
            reading = False
            continue
        if label is not None:
            reading = False
            after_heading = label[0] == "simulationsettings" and not label[1]
            continue
        if raw.strip() in {"---", "***", "___"}:
            current, reading, after_heading = None, False, False
        elif current is not None and reading:
            current["lines"].append(raw.rstrip().strip("`"))
    for d in drafts:
        d["given"] = d["given"] or d["held"]
    return [
        {"expression": "\n".join(d["lines"]).strip(), "given": d["given"]}
        for d in drafts
        if d["given"] or not d["fenced"]
    ]


def _choice(
    options: dict[str, dict[str, Any]], name: str, value: str
) -> tuple[Any, list[Any]] | None:
    """BRAIN's value for ``value`` by value or label, and every value offered; ``None`` when
    BRAIN offers no choices for this setting here."""
    offered = options.get(name, {}).get("choices")
    if not offered:
        return None
    wanted = value.casefold()
    for c in offered:
        if wanted in {str(c.get("value")).casefold(), str(c.get("label")).casefold()}:
            return c.get("value"), []
    return None, [c.get("label") or c.get("value") for c in offered]


def resolve(schema: dict[str, Any], given: dict[str, str]) -> dict[str, Any]:
    """BRAIN settings for one pasted Alpha: what it gave, BRAIN's defaults for what it left
    out, and what stops it running."""
    settings: dict[str, Any] = {"instrumentType": INSTRUMENT_TYPE}
    defaulted: list[str] = []
    problems: list[str] = []
    for name, title in SETTINGS:
        value = given.get(name, "").strip()
        if not value:
            if name in REQUIRED:
                problems.append(f"No {title} given.")
            elif name in ("decay", "truncation"):
                settings[name] = DEFAULTS[name]
                defaulted.append(title)
            elif name in DEFAULTS:
                offered = resolve_options(schema, settings).get(name, {}).get("choices")
                if offered and DEFAULTS[name] in [c.get("value") for c in offered]:
                    settings[name] = DEFAULTS[name]
                    defaulted.append(title)
                elif offered:
                    problems.append(f"No {title} given, and BRAIN's default is not offered here.")
            continue
        if name == "decay":
            if not value.isdigit() or int(value) > MAX_DECAY:
                problems.append(f"Decay {value!r} is not a whole number from 0 to {MAX_DECAY}.")
            else:
                settings[name] = int(value)
            continue
        if name == "truncation":
            try:
                number = float(value.rstrip("%")) / (100 if value.endswith("%") else 1)
            except ValueError:
                number = -1.0
            if not 0 <= number <= 1:
                problems.append(f"Truncation {value!r} is not a number from 0 to 1.")
            else:
                settings[name] = number
            continue
        if name == "testPeriod":
            if re.match(TEST_PERIOD_PATTERN, value.upper()):
                settings[name] = value.upper()
            else:
                problems.append(f"Test Period {value!r} is not like P2Y0M0D.")
            continue
        found = _choice(resolve_options(schema, settings), name, value)
        if found is None:
            if name in REQUIRED and not problems:
                problems.append(f"BRAIN offers no {title} choices here.")
            continue
        chosen, offered = found
        if chosen is None:
            where = f" in {settings.get('region')} delay {settings.get('delay')}"
            problems.append(
                f"{title} {value!r} is not offered"
                + (where if name not in ("region", "delay") else "")
                + f". BRAIN offers {', '.join(map(str, offered))}."
            )
        else:
            settings[name] = chosen
    if settings.get("maxTrade") == "ON" and settings.get("maxPosition") == "ON":
        problems.append("Max Trade and Max Position cannot both be On.")
    return {"settings": settings, "defaulted": defaulted, "problems": problems}


def fields_of(expression: str) -> list[str]:
    """The data fields an expression reads, grouping fields aside; none if it can't be read,
    which BRAIN will say when it runs."""
    try:
        return fastexpr.data_fields(fastexpr.parse(expression))
    except fastexpr.ParseError:
        return []


def request_of(expression: str, settings: dict[str, Any]) -> SimulationRequest:
    return SimulationRequest(
        settings=SimulationSettings.model_validate(settings), regular=expression
    )


HELD = ("region", "delay", "universe", "neutralization", "decay", "truncation")
MARKET = ("region", "delay", "universe")
MAX_RUNS = 30
_RANGE = re.compile(r"^\s*(\d+)\s*(?:-|\u2013|\u2014|to|\.\.)\s*(\d+)\s*$", re.IGNORECASE)
_SPLIT = re.compile(r"\s*(?:,|;|\||/|\bor\b|\band\b|\u2013|\u2014)\s*", re.IGNORECASE)


@dataclass(frozen=True, slots=True)
class Fill:
    """What a pasted Alpha runs at where its text says nothing: a value, or ``None`` to explore.

    ``everywhere`` puts every value given here over the text's own as well. ``draws`` is how
    many distinct settings each Alpha runs at when anything is explored.
    """

    region: str | None = None
    delay: int | None = None
    universe: str | None = None
    neutralization: str | None = None
    decay: int | None = None
    truncation: float | None = None
    draws: int = 1
    everywhere: bool = False


def filled(given: dict[str, str], fill: Fill) -> dict[str, str]:
    """``given`` with the batch's values where it is silent, or everywhere when asked."""
    out = dict(given)
    for name in HELD:
        value = getattr(fill, name)
        if value is not None and (fill.everywhere or not out.get(name, "").strip()):
            out[name] = str(value)
    return out


def values(name: str, raw: str) -> list[str]:
    """Each value a setting is given: ``4-6`` for Decay is 4, 5 and 6, and ``Industry or
    Subindustry`` is both. A test period is one value whatever it holds."""
    if name == "testPeriod":
        return [raw]
    if name == "decay" and (span := _RANGE.match(raw)):
        low, high = sorted((int(span[1]), int(span[2])))
        return [str(d) for d in range(low, min(high, low + MAX_RUNS - 1) + 1)]
    parts = [p.strip() for p in _SPLIT.split(raw) if p.strip()]
    return list(dict.fromkeys(parts)) or [raw]


def variants(given: dict[str, str]) -> list[dict[str, str]]:
    """One ``given`` per combination of the values it lists, at most :data:`MAX_RUNS`."""
    names = list(given)
    found: list[dict[str, str]] = []
    for combination in product(*(values(n, given[n]) for n in names)):
        found.append(dict(zip(names, combination, strict=True)))
        if len(found) >= MAX_RUNS:
            break
    return found or [dict(given)]


type Market = tuple[str, int, str]


async def markets_holding(
    queries: Any, fields: list[str], cache: dict[str, set[Market]]
) -> set[Market]:
    """The downloaded markets that hold every one of ``fields``; every downloaded market when
    there are none."""
    if not fields:
        return {
            (str(r["region"]), int(r["delay"]), str(r["universe"]))
            for r in await queries.synced_tuples()
            if r["instrument_type"] == INSTRUMENT_TYPE
        }
    held: set[Market] | None = None
    for field in fields:
        if field not in cache:
            cache[field] = {
                (str(r["region"]), int(r["delay"]), str(r["universe"]))
                for r in await queries.field_availability(field)
                if r["instrument_type"] == INSTRUMENT_TYPE
            }
        held = cache[field] if held is None else held & cache[field]
    return held or set()


def explored(given: dict[str, str]) -> list[str]:
    """The settings a draw fills: the market's three, neutralization and decay, where unset."""
    return [n for n in (*MARKET, "neutralization", "decay") if not given.get(n, "").strip()]


def draws(
    schema: dict[str, Any],
    given: dict[str, str],
    markets: set[Market],
    count: int,
    rng: random.Random,
) -> list[dict[str, str]]:
    """Up to ``count`` distinct settings for one Alpha, each unset setting drawn: a market from
    ``markets`` agreeing with what is set, a neutralization BRAIN offers there other than
    None, and a decay from the labs' own. Nothing unset, ``given`` alone."""
    unset = explored(given)
    if not unset:
        return [given]
    pool = sorted(
        m
        for m in markets
        if all(
            not given.get(n, "").strip() or str(v).casefold() == given[n].strip().casefold()
            for n, v in zip(MARKET, m, strict=True)
        )
    )
    found: list[dict[str, str]] = []
    seen: set[tuple[tuple[str, str], ...]] = set()
    for _ in range(count * 20):
        if len(found) >= count:
            break
        drawn = dict(given)
        if pool and any(n in unset for n in MARKET):
            region, delay, universe = rng.choice(pool)
            drawn |= {
                n: v
                for n, v in zip(MARKET, (region, str(delay), universe), strict=True)
                if n in unset
            }
        if "neutralization" in unset and drawn.get("delay", "").isdigit():
            market = {
                "instrumentType": INSTRUMENT_TYPE,
                "region": drawn.get("region", ""),
                "delay": int(drawn["delay"]),
            }
            offered = [str(n) for n in valid_values(schema, "neutralization", market)]
            if picks := [n for n in offered if n != "NONE"]:
                drawn["neutralization"] = rng.choice(picks)
        if "decay" in unset:
            drawn["decay"] = str(rng.choice(DECAYS))
        key = tuple(sorted(drawn.items()))
        if key not in seen:
            seen.add(key)
            found.append(drawn)
    return found or [given]


async def plan(
    schema: dict[str, Any],
    queries: Any,
    drafts: list[dict[str, Any]],
    fill: Fill,
    rng: random.Random | None = None,
) -> dict[str, Any]:
    """Every pasted Alpha, each with the simulations it runs and why any cannot.

    A draft is an ``expression`` with the settings its text ``given``, as :func:`parse` or the
    reader finds them. An Alpha runs once per combination of the values it is given, and
    ``fill.draws`` times over where anything is explored, at most :data:`MAX_RUNS` times.
    """
    rng = rng or random.Random()
    cache: dict[str, set[Market]] = {}
    alphas: list[dict[str, Any]] = []
    seen: dict[str, int] = {}
    requests: list[SimulationRequest] = []
    for number, draft in enumerate(drafts, start=1):
        expression = str(draft.get("expression") or "").strip()
        given = filled(dict(draft.get("given") or {}), fill)
        problems: list[str] = []
        fields: list[str] = []
        if not expression:
            problems.append("No expression.")
        else:
            try:
                fields = fastexpr.data_fields(fastexpr.parse(expression), grouping=True)
            except fastexpr.ParseError as exc:
                problems.append(f"Could not be read: {exc}")
        unset = explored(given)
        markets: set[Market] = set()
        if not problems and any(n in unset for n in MARKET):
            markets = await markets_holding(queries, fields, cache)
            if not markets:
                problems.append(
                    f"No downloaded market holds all of {', '.join(fields)}. Download it in "
                    "Data, or choose the Region, Delay and Universe for the batch."
                )
        runs: list[dict[str, Any]] = []
        defaulted: list[str] = []
        repeats: set[int] = set()
        if not problems:
            written = [
                g
                for variant in variants(given)
                for g in draws(schema, variant, markets, max(1, fill.draws), rng)
            ][:MAX_RUNS]
            for g in written:
                found = resolve(schema, g)
                if found["problems"]:
                    problems.extend(p for p in found["problems"] if p not in problems)
                    continue
                defaulted.extend(d for d in found["defaulted"] if d not in defaulted)
                request = request_of(expression, found["settings"])
                identity = json.dumps(
                    [
                        request.regular,
                        request.settings.model_dump(by_alias=True, exclude_none=True),
                    ],
                    sort_keys=True,
                )
                first = seen.setdefault(identity, number)
                if first != number:
                    repeats.add(first)
                    continue
                if any(r["identity"] == identity for r in runs):
                    continue
                requests.append(request)
                runs.append(
                    {
                        "identity": identity,
                        "settings": found["settings"],
                        "labels": chosen_labels(schema, found["settings"]),
                    }
                )
        alphas.append(
            {
                "number": number,
                "expression": expression,
                "runs": [{k: v for k, v in r.items() if k != "identity"} for r in runs],
                "explored": [TITLES[n] for n in unset if n in TITLES] if runs else [],
                "defaulted": defaulted,
                "problems": problems,
                "duplicate_of": min(repeats) if repeats and not runs else None,
                "verbatim": bool(draft.get("verbatim", True)),
            }
        )
    queued = ordered(requests)
    return {"alphas": alphas, "requests": queued, "batches": len(_chunks(queued))}


def _chunks(requests: list[SimulationRequest]) -> list[tuple[SimulationRequest, ...]]:
    """The Multi-Simulations these requests fill: every child shares BRAIN's batch key."""
    groups: dict[Any, list[SimulationRequest]] = {}
    for request in requests:
        key = key_of(request.model_dump(by_alias=True, exclude_none=True))
        groups.setdefault(key, []).append(request)
    return [
        chunk
        for key, members in groups.items()
        for chunk in batched(members, key.max_batch, strict=False)
    ]


def ordered(requests: list[SimulationRequest]) -> list[SimulationRequest]:
    """The order to send them in for the soonest finish.

    Batched by BRAIN's batch key so every Multi-Simulation is as full as it can be, then the
    slowest first: a region-agnostic or GLB batch started last would leave every other core
    idle while it finishes. Part-full batches go last, as the Settings Sampler sends them: the
    engine reads the queue a window at a time, and a short one in the middle splits the
    window's full ones in two.
    """

    def cost(chunk: tuple[SimulationRequest, ...]) -> int:
        return key_of(chunk[0].model_dump(by_alias=True, exclude_none=True)).cost

    def full(chunk: tuple[SimulationRequest, ...]) -> bool:
        key = key_of(chunk[0].model_dump(by_alias=True, exclude_none=True))
        return len(chunk) == key.max_batch

    chunks = sorted(_chunks(requests), key=lambda c: (not full(c), -cost(c), -len(c)))
    return [request for chunk in chunks for request in chunk]


if __name__ == "__main__":
    import asyncio
    import sys

    def choices(*values: str) -> list[dict[str, str]]:
        return [{"value": v, "label": v.title()} for v in values]

    by_market = {
        "region": {"ASI": choices("MINVOL1M", "ILLIQUID_MINVOL1M"), "USA": choices("TOP3000")}
    }
    schema: dict[str, Any] = {
        "instrumentType": {"choices": choices("EQUITY")},
        "region": {"choices": {"instrumentType": {"EQUITY": choices("ASI", "USA")}}},
        "delay": {"choices": {"region": {"ASI": choices("1"), "USA": choices("1")}}},
        "universe": {"choices": by_market},
        "neutralization": {
            "choices": {
                "region": {r: choices("NONE", "INDUSTRY", "SECTOR") for r in ("ASI", "USA")}
            }
        },
        "pasteurization": {"choices": choices("ON", "OFF")},
        "nanHandling": {"choices": choices("ON", "OFF")},
        "maxTrade": {"choices": choices("ON", "OFF")},
        "maxPosition": {"choices": choices("ON", "OFF")},
        "language": {"choices": choices("FASTEXPR")},
    }

    class Catalog:
        async def field_availability(self, field: str) -> list[dict[str, Any]]:
            held = {"eps": [("ASI", 1, "MINVOL1M"), ("ASI", 1, "ILLIQUID_MINVOL1M")]}
            return [
                {"instrument_type": INSTRUMENT_TYPE, "region": r, "delay": d, "universe": u}
                for r, d, u in held.get(field, [("USA", 1, "TOP3000")])
            ]

        async def synced_tuples(self) -> list[dict[str, Any]]:
            return []

    asi = {"region": "ASI", "universe": "MINVOL1M", "delay": "1"}
    drafts = [
        {
            "expression": "group_rank(ts_mean(eps, 5), industry)",
            "given": asi | {"decay": "4-6", "neutralization": "Industry"},
        },
        {"expression": "rank(eps)", "given": {}},
        {"expression": "rank(close)", "given": {}},
        {
            "expression": "group_rank(ts_mean(eps, 5), industry)",
            "given": asi | {"decay": "5", "neutralization": "Industry"},
        },
        {"expression": "rank(eps) rank(close)", "given": asi},
    ]

    def run(fill: Fill) -> dict[str, Any]:
        return asyncio.run(plan(schema, Catalog(), drafts, fill, random.Random(7)))

    explored_ = run(Fill(draws=3))
    fixed = run(Fill(region="USA", delay=1, universe="TOP3000", neutralization="SECTOR"))
    over = run(Fill(neutralization="SECTOR", decay=2, everywhere=True))
    alphas = explored_["alphas"]

    def of(found: dict[str, Any], n: int, name: str) -> list[Any]:
        return [r["settings"][name] for r in found["alphas"][n]["runs"]]

    checks: dict[str, tuple[object, object]] = {
        "a decay range runs once per decay": (of(explored_, 0, "decay"), [4, 5, 6]),
        "nothing given: drawn where its fields are": (
            {r["settings"]["region"] for r in alphas[1]["runs"]},
            {"ASI"},
        ),
        "as many draws as asked, all different": (len(alphas[1]["runs"]), 3),
        "never a None neutralization when drawn": (
            "NONE" in {r["settings"]["neutralization"] for a in alphas for r in a["runs"]},
            False,
        ),
        "what was drawn is said": (alphas[1]["explored"][:3], ["Region", "Delay", "Universe"]),
        "a repeat of an earlier run runs once": (
            (alphas[3]["runs"], alphas[3]["duplicate_of"]),
            ([], 1),
        ),
        "an unreadable expression says why": (
            alphas[4]["problems"][0].startswith("Could not be read"),
            True,
        ),
        "the batch's settings fill what the text leaves out": (
            (of(fixed, 2, "region"), of(fixed, 2, "neutralization"), of(fixed, 0, "region")),
            (["USA"], ["SECTOR"], ["ASI", "ASI", "ASI"]),
        ),
        "...and replace it when asked": (of(over, 0, "decay"), [2]),
        "every runnable run is queued once": (len(explored_["requests"]), 3 + 3 + 3),
    }
    wrong = [f"{name}: {got!r}" for name, (got, want) in checks.items() if got != want]
    if wrong:
        raise SystemExit(f"paste alphas self-check failed: {'; '.join(wrong)}")
    sys.stdout.write(f"{len(checks)} cases as expected\n")
