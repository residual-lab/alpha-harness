"""Simulation lifecycle tracking.

The one invariant that matters: **a simulation id is never held only in memory.** A
``201`` from ``POST /simulations`` returns the id *only* in the ``Location`` header, and
for a multi-simulation that id is the sole handle that can cancel the batch — lose it and
the simulation runs on, holding a concurrency slot, unstoppable.

So :meth:`SimulationTracker.submit` writes a row *before* the HTTP request and updates
it with the id the instant the response lands. A crash between the two leaves a
``PENDING`` row, which :meth:`reconcile` surfaces rather than silently discards.
"""

import asyncio
import contextlib
import time
from datetime import UTC
from typing import TYPE_CHECKING, Any

import structlog
from sqlalchemy import func, select, update

from ..brain.connection import background
from ..brain.errors import (
    BrainAuthError,
    BrainDailyLimitReached,
    BrainError,
    BrainValidationError,
)
from ..brain.filters import platform_midnight
from ..brain.schemas import SimulationStatus
from ..db.models import ACTIVE, QuotaSnapshot, SimStatus, SimulationRecord, utcnow
from ..labs.refusals import REFUSED
from ..tasks import spawn
from . import reconcile
from .lifecycle import (
    LOST,
    SIMULATION_COST,
    Outcome,
    SubmissionFailed,
    cancel_after_lost_race,
    describe_fields,
    extract_simulation_id,
    finish,
    isolate_batch,
    read_outcome,
    record_launch,
    resource_failure,
    serialise,
    service_failure,
    transition,
)

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Iterable

    from ..brain.endpoints import BrainEndpoints
    from ..brain.schemas import SimulationRequest
    from ..db.sqlite import Database

log = structlog.get_logger(__name__)

TICK_SECONDS = 1.0
DEFAULT_POLL_SECONDS = 3.0
SERVICE_FAILURES = 10
SERVICE_WAIT_SECONDS, SERVICE_WAIT_MAX = 60.0, 300.0
PENDING_GRACE_SECONDS = 120.0
SWEEP_SECONDS = 60.0
ERROR_RETRY_SECONDS, ERROR_RETRY_MAX = 15.0, 240.0
LOST_AFTER_SECONDS = 30 * 60
STALLED_AFTER_SECONDS = 3 * 60 * 60
STALLED = (
    "BRAIN showed no progress on this simulation for 3 hours, so it was cancelled and its "
    "core freed."
)
FORCED = (
    "Force-stopped: BRAIN did not confirm the cancel, so its core was freed here. Anything "
    "BRAIN still finishes stays on BRAIN."
)


class SimulationTracker:
    """Submits simulations, keeps their ids on disk, and polls them to completion."""

    def __init__(
        self,
        db: Database,
        endpoints: BrainEndpoints,
        *,
        on_change: Callable[[list[dict[str, Any]]], Awaitable[None]],
        on_unauthorized: Callable[[], Awaitable[bool]],
        on_alpha: Callable[[str], Awaitable[None]],
    ) -> None:
        self.db = db
        self.endpoints = endpoints
        self._on_change = on_change
        self._on_unauthorized = on_unauthorized
        self._on_alpha = on_alpha
        self._task: asyncio.Task[None] | None = None
        self._next_poll: dict[str, float] = {}
        self._failing_since: dict[str, float] = {}
        self._errors: dict[str, int] = {}
        self._progress_since: dict[str, tuple[float | None, float]] = {}
        self.sending: set[int] = set()
        self.service_retry_at = 0.0
        self._service_failures = 0
        self._service_wait = SERVICE_WAIT_SECONDS
        self._last_sweep = time.monotonic()
        self._reconcile: asyncio.Task[dict[str, int] | None] | None = None

    async def start(self) -> None:
        if self._task is not None:
            return
        self._task = asyncio.create_task(self._run(), name="simulation-tracker")
        log.info("tracker.started")

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
            self._task = None
        log.info("tracker.stopped")

    async def submit(self, request: SimulationRequest, record_id: int) -> None:
        """Start one queued simulation, recording its id durably. See :meth:`_submit`."""
        self.sending.add(record_id)
        try:
            await self._submit(request, record_id)
        finally:
            self.sending.discard(record_id)

    async def _submit(self, request: SimulationRequest, record_id: int) -> None:
        """Start one simulation, recording its id durably.

        Ordering is deliberate and must not be rearranged:

        1. move the queued row to ``PENDING`` before touching the network;
        2. issue the POST;
        3. commit the platform id from ``Location`` and flip to ``RUNNING``.

        A failure at step 2 marks the row ``REJECTED``, or hands it back to the queue when
        the failure says nothing about the alpha. A crash between 2 and 3 leaves it
        ``PENDING``, which :meth:`reconcile` reports.
        """
        async with self.db.session() as session:
            won = await transition(
                session,
                record_id,
                from_=[SimStatus.QUEUED],
                status=SimStatus.PENDING,
                sent_at=utcnow(),
            )
        if not won:
            raise SubmissionFailed("No longer queued; it was removed before it was sent.")

        log.info("sim.pending", record_id=record_id, region=request.settings.region)
        await self.notify()

        try:
            response = await self.endpoints.create_simulation(request)
        except BrainValidationError as exc:
            reason = f"{REFUSED} — {describe_fields(exc.fields, exc.message)}"
            await self._mark(
                record_id, SimStatus.REJECTED, message=reason, from_=[SimStatus.PENDING]
            )
            raise SubmissionFailed(reason, cause=exc) from exc
        except BrainError as exc:
            if exc.maybe_delivered:
                await self._mark(
                    record_id,
                    SimStatus.ORPHANED,
                    message=(
                        f"BRAIN may have started this simulation but its answer was lost "
                        f"({exc.message}). Matching it against your alphas."
                    ),
                    finished=False,
                    from_=[SimStatus.PENDING],
                )
            elif exc.retryable or isinstance(exc, BrainDailyLimitReached | BrainAuthError):
                await self._mark(
                    record_id,
                    SimStatus.QUEUED,
                    message=exc.message,
                    finished=False,
                    from_=[SimStatus.PENDING],
                )
            else:
                await self._mark(
                    record_id, SimStatus.REJECTED, message=exc.message, from_=[SimStatus.PENDING]
                )
            raise SubmissionFailed(exc.message, cause=exc) from exc

        platform_id = extract_simulation_id(response.location)
        if platform_id is None:
            await self._mark(
                record_id,
                SimStatus.ORPHANED,
                message=(
                    "BRAIN accepted the simulation but returned no Location header, so "
                    "its id is unknown and it cannot be cancelled from here. Check the "
                    "platform directly."
                ),
                from_=[SimStatus.PENDING],
            )
            log.error("sim.no_location", record_id=record_id, status=response.status)
            raise SubmissionFailed(
                "Simulation started but its id was not returned; it cannot be cancelled."
            )

        async with self.db.session() as session:
            won = await record_launch(session, record_id, platform_id, response.rate_limit)

        if not won and await cancel_after_lost_race(
            self.db, self.endpoints, record_id, platform_id
        ):
            log.info("sim.cancelled_after_send", record_id=record_id, platform_id=platform_id)
            await self.notify()
            raise SubmissionFailed("Cancelled while it was being sent.")

        log.info("sim.running", record_id=record_id, platform_id=platform_id)
        self.watch(platform_id, response.retry_after)
        await self.notify()

    def watch(self, platform_id: str, delay: float | None = None) -> None:
        """Read a simulation next after ``delay``, the 201's Retry-After if it sent one.

        Used by the batch engine after it records a parent id, so a freshly submitted
        batch is picked up without waiting for a sweep.
        """
        self._next_poll[platform_id] = time.monotonic() + (delay or 0.0)

    async def cancel(self, record_id: int, *, force: bool = False) -> bool:
        """Cancel a simulation and mark it locally.

        Returns ``False`` when BRAIN did not confirm stopping it, or the row had already
        ended. With ``force``, a refused cancel still ends the row here: the person asked
        twice, and a batch BRAIN has wedged would otherwise hold its core for good.
        """
        record = await self.get(record_id)
        if record is None:
            return False
        if SimStatus(record.status).terminal:
            return False
        if record.parent_record_id is not None and record.status != SimStatus.QUEUED:
            return False
        if not record.platform_id:
            if await self._mark(
                record_id,
                SimStatus.CANCELLED,
                message="Cancelled before BRAIN returned an id.",
                from_=[s for s in ACTIVE if s != SimStatus.RUNNING],
            ):
                return True
            record = await self.get(record_id)
            if record is None or not record.platform_id or SimStatus(record.status).terminal:
                return False

        platform_id = record.platform_id
        try:
            ok = await self.endpoints.cancel_simulation(platform_id)
        except BrainError:
            ok = False
        log.info("sim.cancelled", record_id=record_id, platform_id=platform_id, ok=ok, force=force)
        if not ok and not force:
            self.watch(platform_id)
            return False
        await self._mark(record_id, SimStatus.CANCELLED, message=None if ok else FORCED)
        self._forget(platform_id)
        return ok

    async def get(self, record_id: int) -> SimulationRecord | None:
        async with self.db.session() as session:
            return await session.get(SimulationRecord, record_id)

    async def active(self) -> list[SimulationRecord]:
        """What is pending or running on BRAIN: at most the slots and their children.

        Queued work is left out on purpose: a harvest can queue twenty thousand rows, and
        reading and pushing those every tick would scale the hot path with the backlog
        instead of the slots.
        """
        async with self.db.session() as session:
            return list(
                await session.scalars(
                    select(SimulationRecord)
                    .where(SimulationRecord.status.in_([SimStatus.PENDING, SimStatus.RUNNING]))
                    .order_by(SimulationRecord.created_at)
                )
            )

    async def used_today(self) -> int:
        """Simulations consumed since the platform's day began.

        Counted locally because nothing exposes the real figure until a simulation POST
        comes back with its headers, and the Today page needs a number before the first one
        runs. Batch *parents* are excluded and their children counted instead, since the
        platform charges for every child; rows count on the day they were actually sent.
        A region-agnostic row counts four, the most regions it can be translated into.
        """
        start = platform_midnight()
        async with self.db.session() as session:
            total = await session.scalar(
                select(func.sum(SIMULATION_COST))
                .select_from(SimulationRecord)
                .where(
                    SimulationRecord.is_batch.is_(False),
                    SimulationRecord.submitted_at >= start.astimezone(UTC),
                )
            )
        return int(total or 0)

    async def latest_quota(self) -> QuotaSnapshot | None:
        async with self.db.session() as session:
            return await session.scalar(
                select(QuotaSnapshot).order_by(QuotaSnapshot.observed_at.desc()).limit(1)
            )

    async def reconcile(self) -> dict[str, int]:
        """Re-adopt in-flight simulations after a restart.

        ``RUNNING`` rows have a platform id, so polling simply resumes — that is the
        common case and it is fully recoverable.

        ``PENDING`` rows are the crash window: we sent a POST but never learned the id.
        Once stale they are marked ``ORPHANED``, and :meth:`reconcile_orphans` matches
        them to the alpha they produced, or queues them again when none appears.
        """
        async with self.db.session() as session:
            resumed = (
                await session.scalar(
                    select(func.count()).where(
                        SimulationRecord.status == SimStatus.RUNNING,
                        SimulationRecord.platform_id.is_not(None),
                    )
                )
                or 0
            )

        orphaned = await self.orphan_stale()

        if resumed or orphaned:
            log.warning("tracker.reconciled", resumed=resumed, orphaned=orphaned)
            await self.notify()
        return {"resumed": resumed, "orphaned": orphaned}

    async def orphan_stale(self) -> int:
        """Flag sends that never learned their id, so they stop holding a slot.

        Runs at startup and then on a timer, because a send cut off by a restart can be
        seconds old when the next process starts and would otherwise stay counted as in
        flight until the restart after. Judged by when the send began — a batch's children
        go by their parent — and anything this process is sending right now is left alone.
        """
        cutoff = time.time() - PENDING_GRACE_SECONDS
        async with self.db.session() as session:
            pending = list(
                await session.scalars(
                    select(SimulationRecord).where(SimulationRecord.status == SimStatus.PENDING)
                )
            )
            parents = {r.id: r for r in pending}
            stale: list[int] = []
            for record in pending:
                if record.id in self.sending or record.parent_record_id in self.sending:
                    continue
                anchor = record
                if record.parent_record_id is not None:
                    anchor = (
                        parents.get(record.parent_record_id)
                        or await session.get(SimulationRecord, record.parent_record_id)
                        or record
                    )
                if anchor.created_at.timestamp() < cutoff:
                    stale.append(record.id)
            orphaned = len(
                await transition(
                    session,
                    stale,
                    from_=[SimStatus.PENDING],
                    status=SimStatus.ORPHANED,
                    message=(
                        "The backend stopped between sending this simulation and "
                        "recording its id. Matching it against your alphas."
                    ),
                    finished_at=utcnow(),
                )
            )

        if orphaned:
            log.warning("tracker.orphaned", count=orphaned)
            await self.notify()
        return orphaned

    async def reconcile_orphans(self) -> dict[str, int]:
        """Adopt or requeue sends whose answer was lost. See :mod:`.reconcile`."""
        result = await reconcile.reconcile_orphans(
            self.db, self.endpoints, on_alpha=self.alpha_landed
        )
        if any(result.values()):
            await self.notify()
        return result

    async def _run(self) -> None:
        """Poll every active simulation, honouring each one's Retry-After."""
        background()
        while True:
            try:
                await self._tick()
                if time.monotonic() - self._last_sweep >= SWEEP_SECONDS:
                    self._last_sweep = time.monotonic()
                    await self.orphan_stale()
                    if self._reconcile is None or self._reconcile.done():
                        self._reconcile = spawn(self.reconcile_orphans(), name="orphan-reconcile")
            except Exception:
                log.exception("tracker.tick_failed")
            await asyncio.sleep(TICK_SECONDS)

    async def _tick(self) -> None:
        records = await self.active()
        if not records:
            return

        changed = False
        for record in records:
            if not record.platform_id:
                continue
            if record.is_batch and record.child_ids:
                continue
            if await self._poll_one(record):
                changed = True

        if changed:
            await self.notify()

    async def _poll_one(self, record: SimulationRecord) -> bool:
        """One status read, if one is due. Returns True if anything changed."""
        if record.platform_id is None:
            raise ValueError(f"simulation record {record.id} has no platform id to poll")
        read = await self.read(record.platform_id)
        if read is None:
            return False
        outcome, _ = read
        match outcome.kind:
            case "unauthorized":
                log.warning("sim.poll_unauthenticated", record_id=record.id)
                await self._on_unauthorized()
                return False
            case "retry":
                return False
            case "pending":
                if outcome.progress is None or outcome.progress == record.progress:
                    return False
                async with self.db.session() as session:
                    await session.execute(
                        update(SimulationRecord)
                        .where(SimulationRecord.id == record.id)
                        .values(progress=outcome.progress)
                    )
                return True
            case "fanout":
                return await self._hand_over_children(record, outcome)
            case "gone" | "finished":
                return await self._apply_terminal(record, outcome)

    async def read(self, platform_id: str) -> tuple[Outcome, dict[str, Any]] | None:
        """Read one simulation if a read is due: what it means, and the body it came in.

        The only place a simulation is read, whether polled alone here or read by the batch
        engine as a child, so both keep the same schedule and the same lost-simulation rule.
        Returns ``None`` while the next read is not due. The next read is scheduled here,
        and a simulation that has finished or fanned out is forgotten.
        """
        if time.monotonic() < self._next_poll.get(platform_id, 0.0):
            return None
        if self.endpoints.client.connection.holds("/simulations"):
            return None
        try:
            response = await self.endpoints.read_simulation(platform_id)
        except BrainError as exc:
            log.warning("sim.poll_failed", platform_id=platform_id, error=str(exc))
            self._next_poll[platform_id] = time.monotonic() + DEFAULT_POLL_SECONDS
            return Outcome("retry"), {}

        body: dict[str, Any] = response.body if isinstance(response.body, dict) else {}
        outcome = read_outcome(response.status, response.body, response.retry_after)
        if outcome.kind != "retry" or response.status < 500:
            self._failing_since.pop(platform_id, None)
            self._errors.pop(platform_id, None)
        elif await self._lost(platform_id):
            log.warning("sim.lost", platform_id=platform_id)
            outcome, body = Outcome("gone", SimStatus.ERROR, message=LOST), {}
        if outcome.kind == "pending" and self._stalled(platform_id, outcome.progress):
            log.warning("sim.stalled", platform_id=platform_id, progress=outcome.progress)
            with contextlib.suppress(BrainError):
                await self.endpoints.cancel_simulation(platform_id)
            outcome, body = Outcome("gone", SimStatus.TIMEOUT, message=STALLED), {}

        now = time.monotonic()
        match outcome.kind:
            case "pending":
                self._next_poll[platform_id] = now + (outcome.delay or DEFAULT_POLL_SECONDS)
            case "retry":
                log.warning("sim.poll_error", platform_id=platform_id, status=response.status)
                wait = ERROR_RETRY_SECONDS
                if response.status >= 500:
                    errors = self._errors[platform_id] = self._errors.get(platform_id, 0) + 1
                    wait = min(ERROR_RETRY_SECONDS * 2 ** (errors - 1), ERROR_RETRY_MAX)
                self._next_poll[platform_id] = now + (outcome.delay or wait)
            case "unauthorized":
                self._next_poll[platform_id] = now + 10.0
            case "fanout" | "gone" | "finished":
                self._forget(platform_id)
                if outcome.kind != "fanout":
                    self._record_result(outcome)
        return outcome, body

    def _record_result(self, outcome: Outcome) -> None:
        """Slow new submissions during a BRAIN outage while continuing to read results."""
        if outcome.alpha_id:
            self._service_failures = 0
            self._service_wait = SERVICE_WAIT_SECONDS
            self.service_retry_at = 0.0
        elif service_failure(outcome.status, outcome.message):
            self._service_failures += 1
            if self._service_failures >= SERVICE_FAILURES and time.time() >= self.service_retry_at:
                self.service_retry_at = time.time() + self._service_wait
                log.warning("sim.service_unavailable", retry_seconds=self._service_wait)
                self._service_wait = min(self._service_wait * 2, SERVICE_WAIT_MAX)
                self._service_failures = 0
        else:
            self._service_failures = 0

    def _forget(self, platform_id: str) -> None:
        """Drop what is kept about a simulation that will not be read again."""
        for kept in (self._next_poll, self._failing_since, self._errors, self._progress_since):
            kept.pop(platform_id, None)

    def _stalled(self, platform_id: str, progress: float | None) -> bool:
        """Whether a running simulation's progress has stood still for too long."""
        now = time.monotonic()
        last = self._progress_since.get(platform_id)
        if last is None or last[0] != progress:
            self._progress_since[platform_id] = (progress, now)
            return False
        return now - last[1] >= STALLED_AFTER_SECONDS

    async def _lost(self, platform_id: str) -> bool:
        """Whether BRAIN has lost this simulation rather than being down altogether.

        Only once its reads have failed for :data:`LOST_AFTER_SECONDS`, and only if BRAIN
        still answers the cheapest read there is: in an outage every simulation fails the
        same way, and giving up on them would throw away results that are still coming.
        """
        now = time.monotonic()
        if now - self._failing_since.setdefault(platform_id, now) < LOST_AFTER_SECONDS:
            return False
        try:
            await self.endpoints.get_auth()
        except BrainError:
            return False
        self._failing_since.pop(platform_id, None)
        return True

    async def _hand_over_children(self, record: SimulationRecord, outcome: Outcome) -> bool:
        """A multi-simulation has dispatched its children: the engine reads them from here.

        A parent that says COMPLETE is done on BRAIN, children included, and finishes now.
        A bare ``{children}`` — the documented form while children may still run — keeps
        the parent RUNNING, because its children occupy its slot on BRAIN and freeing it
        would draw a concurrency 429. Either way polling stops for good, restarts included,
        because ``child_ids`` is on disk.
        """
        done = outcome.platform_status == SimulationStatus.COMPLETE
        finished: dict[str, Any] = (
            {"status": SimStatus.COMPLETE, "finished_at": utcnow()} if done else {}
        )
        async with self.db.session() as session:
            won = await transition(
                session,
                record.id,
                from_=[SimStatus.RUNNING],
                child_ids=list(outcome.children),
                is_batch=True,
                platform_status=str(outcome.platform_status) if outcome.platform_status else None,
                message=outcome.message,
                progress=1.0,
                **finished,
            )
            if won and resource_failure(outcome.message):
                await isolate_batch(session, record.id)
        log.info("sim.fanned_out", record_id=record.id, children=len(outcome.children))
        return bool(won)

    async def _apply_terminal(self, record: SimulationRecord, outcome: Outcome) -> bool:
        """Write a finished simulation's outcome."""
        async with self.db.session() as session:
            landed = await finish(session, record, outcome)
        log.info(
            "sim.finished",
            record_id=record.id,
            status=str(outcome.status),
            alpha_id=outcome.alpha_id,
        )
        if landed:
            self.alpha_landed(landed)
        return True

    def alpha_landed(self, alpha_id: str) -> None:
        """Hand a finished alpha to ``on_alpha`` without waiting on it.

        Fire and forget: capturing an alpha's returns is a convenience for later analysis,
        not something a finished simulation should wait on or fail with. Public because a
        batch's children are resolved by the engine and need exactly the same hand-off.
        """
        spawn(self._on_alpha(alpha_id), name=f"capture-{alpha_id}")

    async def _mark(
        self,
        record_id: int,
        status: SimStatus,
        *,
        message: str | None = None,
        finished: bool = True,
        from_: Iterable[SimStatus] = ACTIVE,
    ) -> bool:
        """Whether the row moved: the compare-and-set loses to anything that got there first."""
        values: dict[str, Any] = {"status": status}
        if message is not None:
            values["message"] = message
        if finished:
            values["finished_at"] = utcnow()
        async with self.db.session() as session:
            moved = await transition(session, record_id, from_=from_, **values)
        await self.notify()
        return bool(moved)

    async def notify(self) -> None:
        """Push what is pending or running now; the batch engine announces through this too."""
        try:
            await self._on_change([serialise(r) for r in await self.active()])
        except Exception:
            log.exception("tracker.notify_failed")
