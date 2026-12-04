"""Paste Alphas' reader: a model turns text, however it is laid out, into Alphas and settings.

No set of rules reads every layout a person or a model writes: settings as a sentence, several
Alphas in one code block under comment titles, a range where a value should be. So a model
reads it, under a strict schema, and only copies. Nothing it returns is taken on trust:
comment lines and fences are taken off each expression, an expression that is not in the text
word for word is marked, and the parser still reads every one before it can run.

The answer is kept small for the models that run on a laptop's CPU, where every output token
costs time: settings the text gives for every Alpha come once, not once per Alpha, and each
setting is a short name and value pair.

Long text is read in pieces cut between paragraphs and never inside a code block, each about
a third of what the model is set up to take, so the answer fits too: a model on a laptop
often runs with a short context. A piece that gives no settings for all its Alphas takes
those of the piece before, so a "Suggested settings" line at the top still reaches the last
Alpha.
"""

import json
import re
from typing import TYPE_CHECKING, Any

from ..brain.platform import INSTRUMENT_TYPE
from ..brain.settings_schema import valid_values
from ..llm.prompts import PASTE_READER
from ..llm.text import FENCE

if TYPE_CHECKING:
    from ..llm.service import LLMService

NAMES = (
    "region",
    "universe",
    "delay",
    "neutralization",
    "decay",
    "truncation",
    "pasteurization",
    "nanHandling",
    "maxTrade",
    "maxPosition",
    "testPeriod",
)
PIECE_CHARS = 12_000
MIN_PIECE_CHARS = 2_000
_PAIRS: dict[str, Any] = {
    "type": "array",
    "items": {
        "type": "object",
        "properties": {
            "name": {"type": "string", "enum": list(NAMES)},
            "value": {"type": "string"},
        },
        "required": ["name", "value"],
        "additionalProperties": False,
    },
}
SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "settings": _PAIRS,
        "alphas": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"expression": {"type": "string"}, "settings": _PAIRS},
                "required": ["expression", "settings"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["settings", "alphas"],
    "additionalProperties": False,
}

_COMMENT = re.compile(r"^\s*(#|//)")
_SPACE = re.compile(r"\s+")


class Unreadable(ValueError):
    """The model answered, but not with the JSON asked for."""


def pieces(text: str, size: int = PIECE_CHARS) -> list[str]:
    """``text`` cut at blank lines into pieces of about ``size`` characters, never inside a
    code block."""
    found: list[str] = []
    current: list[str] = []
    length = 0
    fenced = False
    for line in text.splitlines():
        if line.strip().startswith("```"):
            fenced = not fenced
        if not fenced and not line.strip() and length >= size:
            found.append("\n".join(current).strip())
            current, length = [], 0
            continue
        current.append(line)
        length += len(line) + 1
    rest = "\n".join(current).strip()
    if rest:
        found.append(rest)
    return [p for p in found if p]


def values_of(schema: dict[str, Any] | None) -> dict[str, list[str]]:
    """BRAIN's values for the settings a bare word could be, to tell a region from a
    universe."""
    if not schema:
        return {}
    base = {"instrumentType": INSTRUMENT_TYPE}
    regions = [str(r) for r in valid_values(schema, "region", base)]
    universes: dict[str, None] = {}
    neutralizations: dict[str, None] = {}
    for region in regions:
        for delay in valid_values(schema, "delay", {**base, "region": region}):
            market = {**base, "region": region, "delay": delay}
            universes.update(
                dict.fromkeys(str(u) for u in valid_values(schema, "universe", market))
            )
            neutralizations.update(
                dict.fromkeys(str(n) for n in valid_values(schema, "neutralization", market))
            )
    return {"region": regions, "universe": list(universes), "neutralization": list(neutralizations)}


def user_prompt(piece: str, values: dict[str, list[str]]) -> str:
    known = "\n".join(f"{name}: {', '.join(found)}" for name, found in values.items() if found)
    return (f"BRAIN'S VALUES\n{known}\n\n" if known else "") + f"TEXT\n{piece}"


def answer_of(text: str) -> dict[str, Any]:
    """The JSON the model was asked for, from its answer or a fenced block in it."""
    for candidate in (text, *(m.group(1) for m in FENCE.finditer(text))):
        try:
            payload = json.loads(candidate)
        except json.JSONDecodeError, TypeError:
            continue
        if isinstance(payload, dict) and isinstance(payload.get("alphas"), list):
            return payload
    raise Unreadable("The model's answer was not the JSON asked for: " + text[:200])


def pairs(raw: object) -> dict[str, str]:
    """``[{"name", "value"}]`` as a dict, the first value of each known setting kept."""
    found: dict[str, str] = {}
    if not isinstance(raw, list):
        return found
    for item in raw:
        if not isinstance(item, dict):
            continue
        name, value = item.get("name"), item.get("value")
        if isinstance(name, str) and name in NAMES and isinstance(value, str) and value.strip():
            found.setdefault(name, value.strip())
    return found


def clean(expression: str) -> str:
    """The expression without comment lines, fences or wrapping backticks."""
    lines = [
        line.rstrip()
        for line in expression.strip().strip("`").splitlines()
        if not _COMMENT.match(line) and not line.strip().startswith("```")
    ]
    return "\n".join(line for line in lines if line.strip()).strip()


def squashed(text: str) -> str:
    """``text`` without comment lines or white space, to compare a copy with its source."""
    kept = (line for line in text.splitlines() if not _COMMENT.match(line))
    return _SPACE.sub("", "\n".join(kept))


def drafts_of(
    payload: dict[str, Any], carried: dict[str, str], source: str
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    """One piece's Alphas, each with its settings, and the settings for every Alpha that the
    next piece inherits."""
    shared = pairs(payload.get("settings")) or carried
    found: list[dict[str, Any]] = []
    for item in payload.get("alphas") or []:
        if not isinstance(item, dict):
            continue
        expression = clean(str(item.get("expression") or ""))
        if not expression:
            continue
        found.append(
            {
                "expression": expression,
                "given": shared | pairs(item.get("settings")),
                "verbatim": squashed(expression) in source,
            }
        )
    return found, shared


async def read(
    llm: LLMService, text: str, model_ref: str | None, schema: dict[str, Any] | None
) -> dict[str, Any]:
    """Every Alpha the model finds in ``text``, with the settings it gives each one."""
    values = values_of(schema)
    source = squashed(text)
    alphas: list[dict[str, Any]] = []
    carried: dict[str, str] = {}
    model = ""
    tokens = 0
    budget = llm.model_for(model_ref).prompt_tokens
    for piece in pieces(text, max(MIN_PIECE_CHARS, min(PIECE_CHARS, budget * 4 // 3))):
        answer = await llm.generate(
            system=PASTE_READER,
            user=user_prompt(piece, values),
            model_ref=model_ref,
            response_schema=SCHEMA,
            temperature=0.0,
        )
        model, tokens = answer.model, tokens + answer.total_tokens
        found, carried = drafts_of(answer_of(answer.text), carried, source)
        alphas.extend(found)
    return {"alphas": alphas, "model": model, "tokens": tokens}


if __name__ == "__main__":
    import sys

    example = """Suggested settings: ASI · MINVOL1M · Delay 1

```
# A. Surprise
s = ts_backfill(eps_surprise, 60);
group_rank(ts_mean(s, 5), industry)

# B. Breadth
-rank(up - dn)
```"""
    answer = json.dumps(
        {
            "settings": [
                {"name": "region", "value": "ASI"},
                {"name": "universe", "value": "MINVOL1M"},
                {"name": "delay", "value": "1"},
            ],
            "alphas": [
                {
                    "expression": "# A. Surprise\ns = ts_backfill(eps_surprise, 60);\n"
                    "group_rank(ts_mean(s, 5), industry)",
                    "settings": [],
                },
                {"expression": "`-rank(up - dn)`", "settings": [{"name": "decay", "value": "4"}]},
                {"expression": "rank(invented_field)", "settings": []},
            ],
        }
    )
    found, carried = drafts_of(answer_of(answer), {}, squashed(example))
    later, _ = drafts_of({"settings": [], "alphas": [{"expression": "rank(x)"}]}, carried, "")
    long = "\n\n".join(["```\nrank(a);\n\nrank(b)\n```"] + ["word " * 50] * 4)
    checks: dict[str, tuple[object, object]] = {
        "comment lines and backticks come off": (
            [d["expression"] for d in found[:2]],
            [
                "s = ts_backfill(eps_surprise, 60);\ngroup_rank(ts_mean(s, 5), industry)",
                "-rank(up - dn)",
            ],
        ),
        "settings for every Alpha reach each one, its own on top": (
            found[1]["given"],
            {"region": "ASI", "universe": "MINVOL1M", "delay": "1", "decay": "4"},
        ),
        "a copy not in the text is marked": ([d["verbatim"] for d in found], [True, True, False]),
        "the next piece inherits them": (later[0]["given"]["region"], "ASI"),
        "a fenced answer still reads": (
            len(answer_of(f"Here:\n```json\n{answer}\n```")["alphas"]),
            3,
        ),
        "never cut inside a code block": (pieces(long, size=10)[0].count("```"), 2),
        "unknown setting names are dropped": (
            pairs([{"name": "colour", "value": "red"}, {"name": "decay", "value": " "}]),
            {},
        ),
    }
    try:
        answer_of("Sorry, I can't help with that.")
        checks["prose is refused"] = (False, True)
    except Unreadable:
        checks["prose is refused"] = (True, True)
    wrong = [f"{name}: {got!r}" for name, (got, want) in checks.items() if got != want]
    if wrong:
        raise SystemExit(f"paste reader self-check failed: {'; '.join(wrong)}")
    sys.stdout.write(f"{len(checks)} cases as expected\n")
