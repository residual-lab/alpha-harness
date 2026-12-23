"""The base every response model shares, and the two shapes every caller repeats.

The frontend reads camelCase; Python writes snake_case. Declaring that mapping once
means a field added to a model reaches the wire on its own.

Lives at the top of the package rather than under ``api/`` so domain modules can build
their own response models without importing the layer that serves them.
"""

from dataclasses import asdict
from datetime import datetime
from typing import TYPE_CHECKING, Any, Literal

from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel

from .db.models import SimStatus, SyncStatus

if TYPE_CHECKING:
    from collections.abc import Container


WIRE = ConfigDict(alias_generator=to_camel, populate_by_name=True, serialize_by_alias=True)


class Out(BaseModel):
    """Serialises to camelCase, accepts either spelling on the way in."""

    model_config = WIRE


def camel_dict(obj: Any, exclude: Container[str] = ()) -> dict[str, Any]:
    """A dataclass on the wire, in the same camelCase :class:`Out` produces.

    For working objects that stay dataclasses because :class:`Out` would put validation
    on every assignment in a hot path.

    ``exclude`` drops fields internal to the calculation. Merge in anything computed
    rather than stored: ``camel_dict(self) | {"canMultiSimulate": self.can_multi_simulate}``.
    """
    return {to_camel(k): v for k, v in asdict(obj).items() if k not in exclude}


class SimulationRow(Out):
    """One simulation record. A multi-simulation parent holds one of the 8 slots."""

    id: int
    platform_id: str | None
    alpha_id: str | None
    status: SimStatus
    platform_status: str | None
    progress: float | None
    message: str | None
    expression: str | None
    task: str
    region: str
    delay: int
    universe: str | None
    instrument_type: str
    language: str
    sim_type: str
    is_batch: bool
    child_ids: list[str]
    parent_id: int | None
    created_at: str | None
    submitted_at: str | None
    finished_at: str | None
    elapsed_seconds: float | None
    settings: dict[str, Any] | None


class Pause(Out):
    start: datetime
    end: datetime


class Connection(Out):
    """The session layer (``brain.connection``)."""

    state: Literal["CONNECTED", "OFFLINE", "VERIFYING", "VERIFYING_EXPIRED", "SIGNED_OUT"]
    since: datetime
    detail: str | None
    verification_url: str | None
    inquiry: str | None


class EngineStatus(Out):
    """Slot occupancy, queue depth and task quotas — what the matrix header shows."""

    slots: int
    max_batch: int
    slots_used: int
    slots_free: int
    queued: dict[str, int]
    queued_total: int
    in_flight: dict[str, int]
    quotas: dict[str, int]
    daily_limit_hit: bool
    session_lost: bool
    connection: Connection
    busy_elsewhere: bool
    busy_until: datetime | None
    service_retry_at: datetime | None
    awake: Literal["idle", "held", "unavailable"]
    quick_allowed: bool
    last_pause: Pause | None
    minutes_left: int | None


class SyncRunRow(Out):
    """One catalog download, as :func:`alpha_harness.catalog.sync.serialise_run` writes it."""

    id: int
    instrument_type: str
    region: str
    delay: int
    universe: str
    all: bool
    label: str
    status: SyncStatus
    phase: Literal["categories", "datasets", "fields", "details"] | None
    datasets_synced: int
    fields_synced: int
    fraction: float | None
    error: str | None
    started_at: str | None
    finished_at: str | None


class SyncMarket(Out):
    """One market's state inside a whole-catalog sync, for the sync matrix."""

    region: str
    delay: int
    universe: str
    state: Literal["waiting", "fetching", "fields", "details", "done", "failed"]
    fields: int | None


class SyncAllRun(SyncRunRow):
    """The whole-catalog run, with every market's live state."""

    stage: Literal["fields", "details"]
    scopes_done: int
    scopes_total: int
    markets: list[SyncMarket]


class CancelResult(Out):
    acknowledged: bool
    simulation: SimulationRow | None


class DropResult(Out):
    dropped: int
