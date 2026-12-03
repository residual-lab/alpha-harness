"""What each lab stores in ``Study.sampler_params``, typed.

The column stays JSON, and existing rows were written before these models: keys keep the
spelling they were stored with (``datasetIds`` beside ``n_startup_trials``), unknown keys
survive a read and a write (``extra="allow"``), and every field a reader used to default
still defaults here. Only what a lab cannot run without is required.
"""

from typing import TYPE_CHECKING, Any, Literal

from pydantic import ConfigDict, Field

from ..brain.platform import (
    DEFAULT_NAN_HANDLING,
    DEFAULT_PASTEURIZATION,
    DEFAULT_TRUNCATION,
    TEST_PERIOD,
)
from ..schemas import Out

if TYPE_CHECKING:
    from ..db.models import Study


GA_SAMPLER = "ga"
SEARCH_SAMPLER = "search"
TEMPLATE_SAMPLER = "template"
POWER_POOL_SAMPLER = "power-pool"
LLM_REMIX_LAB = "remix"
SETTINGS_SAMPLER = "settings-sampler"
CORRELATION_BREAKER = "correlation-breaker"
FIELDS_SAMPLER = "fields-sampler"
SUPER_LAB = "super-alpha"
PASTE_ALPHAS = "paste-alphas"
TASK_SAMPLERS = {
    SEARCH_SAMPLER: "Search Lab",
    TEMPLATE_SAMPLER: "Template Lab",
    GA_SAMPLER: "Evolution Lab",
    POWER_POOL_SAMPLER: "LLM Power Pool Lab",
    LLM_REMIX_LAB: "LLM Remix Lab",
    SETTINGS_SAMPLER: "Settings Sampler",
    CORRELATION_BREAKER: "Correlation Breaker",
    FIELDS_SAMPLER: "Fields Sampler",
    SUPER_LAB: "Super Alpha Lab",
    PASTE_ALPHAS: "Paste Alphas",
}


class TaskParams(Out):
    """Fields every research-lab task carries."""

    model_config = ConfigDict(extra="allow")

    region: str
    delay: int
    cores: int = 1
    queued_at: str | None = None
    stopping: bool = False

    def dump(self) -> dict[str, Any]:
        """The JSON stored in the column, in its stored spelling."""
        return self.model_dump(exclude_none=True)


class SearchParams(TaskParams):
    space: dict[str, Any]
    decay: int = 0
    dataset_ids: list[str] = Field(default_factory=list)
    n_startup_trials: int = 20


class TemplateParams(SearchParams):
    template: str = ""
    truncation: float = DEFAULT_TRUNCATION
    pasteurization: str = DEFAULT_PASTEURIZATION
    nan_handling: str = DEFAULT_NAN_HANDLING
    test_period: str = TEST_PERIOD


class EvolutionParams(TaskParams):
    universe: str
    seeds: list[str] = Field(default_factory=list)
    population: int = 100
    mutation_rate: float | None = None
    test_period: str | None = None
    neutralizations: list[str] = Field(default_factory=list)
    keep_decay: bool = False


class PowerPoolParams(TaskParams):
    universes: list[str]
    neutralizations: list[str]
    universe: str | None = None
    dataset_ids: list[str] = Field(default_factory=list)
    field_filter: dict[str, Any] | None = None
    model: str = ""
    only_model: bool = False
    hypothesis: str = ""
    favour_operators: list[str] = Field(default_factory=list[str])
    llm: dict[str, Any] = Field(default_factory=dict)
    calls: list[dict[str, Any]] = Field(default_factory=list)


class RemixParams(TaskParams):
    """LLM Remix Lab: an LLM searches around one parent Alpha along the ``axes`` allowed.

    ``parent_settings`` are the parent's own, which a child keeps where it moves along no
    setting; ``universe``, ``neutralization``, ``decay`` and ``truncation`` beside them are
    what the task card shows. A child that is submittable and correlates below
    ``promote_below`` with the parent becomes a parent too.
    """

    alpha_id: str = ""
    expression: str = ""
    parent_settings: dict[str, Any] = Field(default_factory=dict[str, Any])
    universe: str = ""
    neutralization: str = ""
    decay: int = 0
    truncation: float = DEFAULT_TRUNCATION
    stats: dict[str, float] = Field(default_factory=dict[str, float])
    axes: list[str] = Field(default_factory=list[str])
    tiers: list[str] = Field(default_factory=list[str])
    promote_below: float = 0.7
    model: str = ""
    only_model: bool = False
    idea: str = ""
    llm: dict[str, Any] = Field(default_factory=dict)
    calls: list[dict[str, Any]] = Field(default_factory=list)


class SettingsParams(TaskParams):
    """Settings Sampler: every simulation is written up front, so nothing is sampled.

    ``region`` and ``delay`` are the source Alpha's, shown on the task card; the task itself
    spans whichever markets were chosen.
    """

    alpha_id: str = ""
    markets: int = 0
    decay: int = 0
    decays: list[int] = Field(default_factory=list[int])
    truncation: float = DEFAULT_TRUNCATION
    truncation_agent: bool = False
    nan_handling: str = DEFAULT_NAN_HANDLING
    test_period: str = ""
    visualization: bool = False


class BreakerParams(TaskParams):
    """Correlation Breaker: one Alpha re-shaped, every simulation written up front.

    The settings are the source Alpha's and are never varied, so they are recorded here to be
    shown on the task card rather than to be chosen from.
    """

    alpha_id: str = ""
    universe: str = ""
    neutralization: str = ""
    decay: int = 0
    truncation: float = DEFAULT_TRUNCATION
    recipes: list[str] = Field(default_factory=list)


class FieldsSamplerParams(BreakerParams):
    """Fields Sampler: one Alpha's fields swapped, its settings the source Alpha's. Every
    winner is swept the same way, so ``mode`` and ``k`` are kept for those later sweeps."""

    mode: Literal["sweep", "similar", "buckets"] = "sweep"
    k: int = 10
    fields: list[str] = Field(default_factory=list)
    alphas: list[str] = Field(default_factory=list)


class SuperParams(TaskParams):
    """Super Alpha Lab: every selection and combo pairing is written up front."""

    universe: str = ""
    neutralization: str = ""
    selection_limit: int = 30
    activation: list[str] = Field(default_factory=lambda: ["IS", "OS"])
    recipes: list[str] = Field(default_factory=list)


class PasteParams(TaskParams):
    """Paste Alphas: every simulation written up front, each at the settings it was pasted
    with. ``region`` and ``delay`` are the first Alpha's, shown on the task card."""

    markets: int = 0


BY_SAMPLER: dict[str, type[TaskParams]] = {
    SEARCH_SAMPLER: SearchParams,
    TEMPLATE_SAMPLER: TemplateParams,
    GA_SAMPLER: EvolutionParams,
    POWER_POOL_SAMPLER: PowerPoolParams,
    LLM_REMIX_LAB: RemixParams,
    SETTINGS_SAMPLER: SettingsParams,
    CORRELATION_BREAKER: BreakerParams,
    FIELDS_SAMPLER: FieldsSamplerParams,
    SUPER_LAB: SuperParams,
    PASTE_ALPHAS: PasteParams,
}


def params_of[P: TaskParams](row: Study, kind: type[P]) -> P:
    """The row's stored parameters as ``kind``; raises if the row belongs to another lab."""
    expected = BY_SAMPLER.get(row.sampler)
    if expected is None or not issubclass(expected, kind):
        raise TypeError(f"A {row.sampler!r} task has no {kind.__name__}.")
    return kind.model_validate(row.sampler_params or {})


def task_params(row: Study) -> TaskParams:
    """The row's parameters as its own lab's model, whatever the lab."""
    return BY_SAMPLER[row.sampler].model_validate(row.sampler_params or {})
