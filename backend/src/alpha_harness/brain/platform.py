"""BRAIN's own limits, defaults and rules: everything this app takes from the platform.

Each value is BRAIN's, quoted from it or measured against it, never a choice of this app's.
When BRAIN changes one, this is the place to change it. The frontend reads the same values
from ``frontend/src/api/platform.ts``, generated from this module by ``lefthook run format``.

Plain data importing nothing from the app, so any module can depend on it. Run as a module, it
prints the TypeScript the frontend imports.
"""

import json
import sys
from typing import Any

INSTRUMENT_TYPE = "EQUITY"
LANGUAGE = "FASTEXPR"
DEFAULT_DECAY = 0
DEFAULT_NEUTRALIZATION = "NONE"
DEFAULT_TRUNCATION = 0.08
DEFAULT_PASTEURIZATION = "ON"
DEFAULT_UNIT_HANDLING = "VERIFY"
DEFAULT_NAN_HANDLING = "ON"
MAX_DECAY = 512
TEST_PERIOD_YEARS = 2
TEST_PERIOD = f"P{TEST_PERIOD_YEARS}Y0M0D"
MAX_TEST_PERIOD_YEARS, MAX_TEST_PERIOD_MONTHS = 6, 11
TEST_PERIOD_PATTERN = r"^P(?:[0-5]Y(?:[0-9]|1[01])|6Y0)M0D$"
SIMULATION_YEARS = 10


REGION_AGNOSTIC_REGION = "ALL"
GLB_REGION = "GLB"
MULTI_COUNTRY_REGIONS = frozenset({"GLB", "EUR", "ASI", "AMR"})
PLATFORM_TIMEZONE = "America/New_York"

INVESTABILITY: dict[str, tuple[str, str]] = {
    "none": ("OFF", "OFF"),
    "max_trade": ("ON", "OFF"),
    "max_position": ("OFF", "ON"),
}
REGION_INVESTABILITY: dict[str, tuple[str, ...]] = {
    "USA": ("none", "max_trade", "max_position"),
    "EUR": ("none", "max_trade", "max_position"),
    "GLB": ("none", "max_trade", "max_position"),
    "ASI": ("none", "max_trade", "max_position"),
    "ALL": ("none", "max_trade", "max_position"),
    "JPN": ("none", "max_trade"),
    "CHN": ("none", "max_trade"),
    "DEU": ("none", "max_trade"),
    "GBR": ("none", "max_trade"),
    "IND": ("none", "max_trade"),
    "AMR": ("none", "max_trade"),
}
MAX_TRADE_REGIONS = frozenset({"ASI", "JPN", "HKG", "TWN", "KOR"})
INVESTABILITY_SHARPE_RATIO = 0.7

RA_REGIONS = ("USA", "EUR", "ASI", "GLB")
RA_UNIVERSES: dict[str, dict[str, str]] = {
    "LARGE": {"USA": "TOP3000", "EUR": "TOP2500", "ASI": "MINVOL1M", "GLB": "MINVOL1M"},
    "MEDIUM": {"USA": "TOP2000", "EUR": "TOP1200", "ASI": "MINVOL10M", "GLB": "MINVOL10M"},
    "SMALL": {"USA": "TOP1000", "EUR": "TOP800", "ASI": "TOP500", "GLB": "TOPDIV3000"},
}


FAST_D1_SUFFIX = "_fast_d1"
FAST_D1_MARKET = ("USA", 1)
UNCOUNTED_OPERATORS = frozenset({"ts_backfill", "group_backfill"})
POWER_POOL_MAX_OPERATORS = 8
POWER_POOL_MAX_FIELDS = 3
POWER_POOL_MIN_SHARPE = 1.0
IMPLAUSIBLE_SHARPE = 10.0
POWER_POOL_DESCRIPTION_MIN_LENGTH = 100
POWER_POOL_DESCRIPTION_HEADINGS = (
    "Idea",
    "Rationale for data used",
    "Rationale for operators used",
)
GROUPING_FIELDS = (
    "market",
    "sector",
    "industry",
    "subindustry",
    "country",
    "exchange",
    "currency",
    "split",
    "adjfactor",
)
INDUSTRY_GROUPS = ("sector", "industry", "subindustry")
GEOGRAPHY_GROUPS = ("country", "currency", "exchange")
PV1_OPERATORS = frozenset({"inst_pnl", "convert"})


FITNESS_TURNOVER_FLOOR = 0.125
MAX_STOCK_WEIGHT_USA = 0.08

QUOTA_CHECKS = frozenset({"REGULAR_SUBMISSION", "D0_SUBMISSION"})
IGNORED_CHECKS = frozenset(
    {
        "PROD_CORRELATION",
        "MATCHES_COMPETITION",
        "MATCHES_PYRAMID",
        "MATCHES_THEMES",
        "CLUSTER_TEST",
        "OSMOSIS_ALLOCATION",
        "POWER_POOL_DESCRIPTION_LENGTH",
        "POWER_POOL_DESCRIPTION_FORMAT",
    }
)
POWER_POOL_CHECK = "POWER_POOL_CORRELATION"
PROD_CORRELATION_CHECK = "PROD_CORRELATION"
RA_MIN_PASSING_CHILDREN = 2

REGULAR_CLASS = "Regular Alpha"
POWER_POOL_CLASS = "Power Pool Alpha"
REGION_AGNOSTIC_CLASS = "Region Agnostic"
SINGLE_DATASET_CLASS = "DATA_USAGE:SINGLE_DATA_SET"

ARC_ONE_POINT_SHARPE, ARC_TWO_POINTS_SHARPE = 1.58, 2.0


SELF_CORRELATION_CEILING = 0.7
PROD_CORRELATION_CEILING = 0.7
POWER_POOL_CORRELATION_CEILING = 0.5
POWER_POOL_ESCAPE = 1.1
CORRELATION_WINDOW_YEARS = 4


DAILY_SIMULATIONS = 5000
SIMULATION_SLOTS = 8
MULTI_SIMULATION_SIZE = 10
GLB_SLOTS = 2
RA_CHILDREN = 4
RA_SLOTS = 3
SUPER_ALPHA_SLOTS = 3
SUPER_ALPHA_MIN_SELECTION = 10
SUPER_ALPHA_OPERATOR_LIMIT = 8000

ALPHA_LIST_PAGE = 100
ALPHA_LIST_MAX_OFFSET = 1_000
ALL_FIELDS_PAGE = 50
ALL_FIELDS_CEILING = 10_000


BOOK_SIZE = 20_000_000.0
TRADING_DAYS = 250
PYRAMID_MIN_ALPHAS = 3


API_BASE = "https://api.worldquantbrain.com"
PLATFORM_URL = "https://platform.worldquantbrain.com"
PLATFORM_ALPHA_URL = f"{PLATFORM_URL}/alpha/"
PLATFORM_SIGN_IN = f"{PLATFORM_URL}/sign-in"
PLATFORM_COMPETITIONS_URL = f"{PLATFORM_URL}/competitions/"


def _plain(value: Any) -> Any:
    """``value`` as JSON can hold it: sets sorted into lists, tuples as lists."""
    if isinstance(value, frozenset | set):
        return sorted(value)  # pyright: ignore[reportUnknownArgumentType, reportUnknownVariableType]
    if isinstance(value, tuple):
        return [_plain(v) for v in value]  # pyright: ignore[reportUnknownVariableType]
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}  # pyright: ignore[reportUnknownVariableType]
    return value


def typescript() -> str:
    """Every value above as an exported ``as const``, for the frontend."""
    lines = [
        "// Generated from backend/src/alpha_harness/brain/platform.py by `lefthook run format`.",
        "// Do not edit: change the Python and regenerate.",
        "",
    ]
    for name, value in vars(sys.modules[__name__]).items():
        if name.isupper():
            lines.append(f"export const {name} = {json.dumps(_plain(value))} as const")
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    sys.stdout.write(typescript())
