"""The batch engine: queue, pack, submit, expand.

Throughput on BRAIN is eight *concurrent simulations*, each of which may be a
multi-simulation carrying up to ten children — so eighty at once, but only when the work
packs, since children of one batch must share a 5-tuple (see :mod:`.packer`).

This module owns the queue, the slot accounting, and reading a batch's children to
completion; :mod:`.packer` decides what to send, :mod:`.lifecycle` owns the atomic write
of a platform id, and :class:`~alpha_harness.engine.tracker.SimulationTracker` polls the
parent until it lists its children.
"""

import asyncio
import contextlib
import dataclasses
import itertools
import time
from collections import defaultdict
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any

import structlog
from pydantic import ValidationError
from sqlalchemy import delete, func, insert, select, update

from ..brain.connection import Link, background
from ..brain.errors import (
    BrainAuthError,
    BrainDailyLimitReached,
    BrainError,
    BrainForbidden,
    BrainValidationError,
)
from ..brain.filters import platform_midnight
from ..brain.platform import MULTI_SIMULATION_SIZE, SIMULATION_SLOTS, SUPER_ALPHA_SLOTS
from ..brain.schemas import QUICK_MODE, SimulationRequest, SimulationType
from ..db.models import ACTIVE, DedupEntry, SimStatus, SimulationRecord, Study, TaskQuota, utcnow
from ..labs import refusals
from ..tasks import spawn
from .awake import StayAwake
from .lifecycle import (
    CANCELLED_BATCH,
    EMPTY_BATCH,
    MISSING_CHILD,
    POSITIONAL_NOTE,
    SLOT_COST,
    Outcome,
    SubmissionFailed,
    cancel_after_lost_race,
    describe_fields,
    extract_simulation_id,
    finish,
    hash_payload,
    record_launch,
    record_values,
    request_hash,
    resource_failure,
    simulation_hash,
    transition,
)
from .packer import Batch, WorkItem, allocate_slots, demand_by_task, key_of, match_children, pack

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from sqlalchemy.ext.asyncio import AsyncSession

    from ..brain.endpoints import BrainEndpoints
    from ..db.sqlite import Database
    from .tracker import SimulationTracker

log = structlog.get_logger(__name__)

FAILED_BATCH_RESENDS = 1

TICK_SECONDS = 2.0

AWAKE_TICKS = 15

SLEEP_GAP = 60.0

MANUAL_TASK = "manual"

ENQUEUE_CHUNK = 500

RATE_WINDOW = timedelta(minutes=15)

ORPHAN_SWEEP_SECONDS = 60.0

ABANDON_AT_ONCE = 8

CONCURRENT_LIMIT = "CONCURRENT_SIMULATION_LIMIT_EXCEEDED"
BUSY_WAIT_SECONDS, BUSY_WAIT_MAX = 30.0, 300.0


def _settings_of(payload: Any) -> dict[str, Any]:
    """A stored request's settings block, or an empty one when it has none."""
    found: Any = payload.get("settings") if isinstance(payload, dict) else None
    return found if isinstance(found, dict) else {}


async def _insert_records(
    session: AsyncSession, rows: list[dict[str, Any]]
) -> dict[tuple[str, str | None], list[int]]:
    """Match ids by request and reused Alpha since SQLite can return rows in any order.

    Each reused result gets a row of its own. Pop the oldest id first for repeated requests.
    """
    if not rows:
        return {}
    result = await session.execute(
        insert(SimulationRecord)
        .returning(SimulationRecord.request_hash, SimulationRecord.alpha_id, SimulationRecord.id)
        .execution_options(render_nulls=True, insertmanyvalues_page_size=ENQUEUE_CHUNK),
        rows,
    )
    inserted: dict[tuple[str, str | None], list[int]] = defaultdict(list)
    for digest, alpha_id, record_id in result.tuples():
        inserted[digest, alpha_id].append(record_id)
    for ids in inserted.values():
        ids.sort(reverse=True)
    return inserted


class BatchEngine:
    """Keeps the concurrent slots full from a local queue."""

    def __init__(
        self,
        db: Database,
        endpoints: BrainEndpoints,
        tracker: SimulationTracker,
        *,
        on_unauthorized: Callable[[], Awaitable[bool]],
    ) -> None:
        self.db = db
        self.endpoints = endpoints
        self.tracker = tracker
        self.slots = SIMULATION_SLOTS
        self._on_unauthorized = on_unauthorized
        self._session_lost = False
        self._task: asyncio.Task[None] | None = None
        self.lend_idle_cores = False
        self.keep_awake = True
        self.quick_regions: frozenset[str] = frozenset()
        self.quick_allowed = False
        self._daily_limit_hit = False
        self._limit_resets_at: float | None = None
        self._busy_until = 0.0
        self._busy_refusals = 0
        self._enqueue_lock = asyncio.Lock()
        self._expansions: dict[int, asyncio.Task[None]] = {}
        self._expanded_to = 0
        self._child_results: dict[str, tuple[dict[str, Any], Outcome]] = {}
        self.max_batch = MULTI_SIMULATION_SIZE
        self._batch_refused = False
        self._awake = StayAwake()
        self._last_pause: tuple[datetime, datetime] | None = None
        self._last_orphan_sweep = 0.0

    async def start(self) -> None:
        if self._task is not None:
            return
        self._task = asyncio.create_task(self._run(), name="batch-engine")
        log.info("engine.started", slots=self.slots, max_batch=self.max_batch)

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
            self._task = None
        for expansion in self._expansions.values():
            expansion.cancel()
        await asyncio.gather(*self._expansions.values(), return_exceptions=True)
        self._expansions.clear()
        self._awake.release()
        log.info("engine.stopped")

    def set_keep_awake(self, on: bool) -> None:
        """Turned off, the machine may sleep at once rather than at the next check."""
        self.keep_awake = on
        if not on:
            self._awake.release()

    async def idle(self) -> bool:
        """Nothing out on BRAIN and nothing about to be sent: safe to restart the app."""
        return not await self._busy()

    def configure_from_permissions(self, permissions: list[str]) -> None:
        """Batching needs MULTI_SIMULATION, and Quick mode QUICK_MODE; without the first every
        batch is a single run.

        A 403 on a batch outranks the permission list: a re-login must not resume the
        batches BRAIN already refused.
        """
        allowed = "MULTI_SIMULATION" in permissions and not self._batch_refused
        self._session_lost = False
        self.max_batch = MULTI_SIMULATION_SIZE if allowed else 1
        self.quick_allowed = "QUICK_MODE" in permissions

    def _moded(self, request: SimulationRequest) -> SimulationRequest:
        """``request`` in Quick mode where Settings ask for it and it names no mode itself."""
        settings = request.settings
        if (
            settings.simulation_mode is not None
            or not self.quick_allowed
            or settings.region not in self.quick_regions
            or settings.visualization
        ):
            return request
        quick = settings.model_copy(update={"simulation_mode": QUICK_MODE})
        return request.model_copy(update={"settings": quick})

    async def enqueue(
        self,
        requests: list[SimulationRequest],
        *,
        task: str,
    ) -> dict[str, Any]:
        """Accept work. Returns what was queued and what was skipped as a duplicate.

        Duplicates are checked before anything is sent: re-running an identical alpha
        spends daily quota on an alpha that already exists. ``outcomes`` carries one entry
        per request, in the order given, so a caller can tell which of *its* items became
        which row — the optimizer scores a trial matched to an existing alpha immediately.
        """
        queued: list[int] = []
        skipped: list[dict[str, Any]] = []
        outcomes: list[dict[str, Any]] = []
        prepared: list[tuple[dict[str, Any], str, str | None]] = []
        looked_up: set[str] = set()
        for request in requests:
            sent = self._moded(request)
            payload = sent.to_wire()
            digest = simulation_hash(payload)
            full = request_hash(request) if sent is not request else None
            prepared.append((payload, digest, full))
            looked_up.add(digest)
            if full is not None:
                looked_up.add(full)

        async with self._enqueue_lock, self.db.session() as session:
            known: dict[str, str] = {}
            in_flight: dict[str, int] = {}
            for chunk in itertools.batched(looked_up, ENQUEUE_CHUNK, strict=False):
                matches = await session.execute(
                    select(DedupEntry.request_hash, DedupEntry.alpha_id).where(
                        DedupEntry.request_hash.in_(chunk)
                    )
                )
                known.update(matches.tuples().all())
                for digest, record_id in (
                    await session.execute(
                        select(SimulationRecord.request_hash, SimulationRecord.id).where(
                            SimulationRecord.request_hash.in_(chunk),
                            SimulationRecord.status.in_(ACTIVE),
                        )
                    )
                ).tuples():
                    in_flight.setdefault(digest, record_id)

            pending = set(in_flight)
            rows: list[dict[str, Any]] = []
            plan: list[tuple[str, str | None]] = []
            for payload, digest, full in prepared:
                alpha_id = known[full] if full in known else known.get(digest)
                plan.append((digest, alpha_id))
                if alpha_id is None:
                    if digest in pending:
                        continue
                    pending.add(digest)
                rows.append(record_values(payload, digest, task=task, alpha_id=alpha_id))

            inserted = await _insert_records(session, rows)
            for index, (digest, alpha_id) in enumerate(plan):
                if alpha_id is not None:
                    record_id = inserted[digest, alpha_id].pop()
                    status = SimStatus.SKIPPED
                elif digest in in_flight:
                    record_id = in_flight[digest]
                    status = SimStatus.SKIPPED
                else:
                    record_id = inserted[digest, None].pop()
                    in_flight[digest] = record_id
                    status = SimStatus.QUEUED
                    queued.append(record_id)
                if status == SimStatus.SKIPPED:
                    skipped.append({"alphaId": alpha_id, "hash": digest})
                outcomes.append(
                    {
                        "index": index,
                        "recordId": record_id,
                        "status": str(status),
                        "alphaId": alpha_id,
                        "hash": digest,
                    }
                )

        log.info("engine.enqueued", task=task, queued=len(queued), skipped=len(skipped))
        await self.tracker.notify()
        return {"queued": queued, "skipped": skipped, "outcomes": outcomes}

    async def drop_queued(self, task: str | None = None) -> int:
        """Discard queued work that has not been sent anywhere yet.

        Safe by construction: a QUEUED row has no platform id because nothing was ever
        submitted for it.
        """
        async with self.db.session() as session:
            statement = (
                update(SimulationRecord)
                .where(SimulationRecord.status == SimStatus.QUEUED)
                .values(
                    status=SimStatus.CANCELLED,
                    finished_at=utcnow(),
                    message="Removed from the queue before it was submitted.",
                )
            )
            if task is not None:
                statement = statement.where(SimulationRecord.task == task)
            result = await session.execute(statement)
            dropped = result.rowcount or 0  # ty: ignore[missing-attribute]  # DML returns a CursorResult; stubs say Result

        if dropped:
            log.info("engine.queue_dropped", task=task, count=dropped)
            await self.tracker.notify()
        return dropped

    async def disown_orphans(self) -> int:
        """Cancel queued work whose task no longer exists. Returns how many.

        Queued rows outlive the task that made them — a study deleted, a crash between
        queueing and recording it — and nothing downstream notices. Dispatch selects on
        status alone, and :func:`allocate_slots` treats a task with no quota row as
        *unconstrained*, so orphaned work is sent as fast as the slots allow, spends the
        day's quota, and produces Alphas no task will ever score. On screen it looks like
        the app simulating on its own: an empty Tasks table, no cores assigned, and the
        day's allowance draining anyway.

        Cancelled rather than skipped, because a row left QUEUED is invisible in a
        different way — it would sit in the backlog for good and the count would never
        explain itself.
        """
        async with self.db.session() as session:
            result = await session.execute(
                update(SimulationRecord)
                .where(
                    SimulationRecord.status == SimStatus.QUEUED,
                    SimulationRecord.task != MANUAL_TASK,
                    SimulationRecord.task.not_in(select(Study.task)),
                )
                .values(
                    status=SimStatus.CANCELLED,
                    finished_at=utcnow(),
                    message="The task that queued this no longer exists, so it was not sent.",
                )
            )
            dropped = result.rowcount or 0  # ty: ignore[missing-attribute]
        if dropped:
            log.warning("engine.orphans_disowned", count=dropped)
            await self.tracker.notify()
        return dropped

    async def abandon(self, task: str) -> int:
        """Cancel everything ``task`` still has out on BRAIN. Returns how many were asked.

        Except a batch it opened that also carries another task's simulations: cancelling
        it would take theirs with it, so it is left to finish.

        Only ever the second press of Stop, so a cancel BRAIN refuses still ends the row
        here: a batch BRAIN has wedged would otherwise keep its core for good. An alpha BRAIN
        finishes anyway stays on BRAIN, where the vault's capture still finds it.
        """
        async with self.db.session() as session:
            rows = list(
                (
                    await session.scalars(
                        select(SimulationRecord.id).where(
                            SimulationRecord.task == task,
                            SimulationRecord.status.in_(
                                [SimStatus.PENDING, SimStatus.RUNNING, SimStatus.ORPHANED]
                            ),
                        )
                    )
                ).all()
            )
            shared = set(
                (
                    await session.scalars(
                        select(SimulationRecord.parent_record_id).where(
                            SimulationRecord.parent_record_id.in_(rows),
                            SimulationRecord.task != task,
                        )
                    )
                ).all()
            )
        rows = [r for r in rows if r not in shared]
        gate = asyncio.Semaphore(ABANDON_AT_ONCE)

        async def stop(record_id: int) -> None:
            async with gate:
                await self.tracker.cancel(record_id, force=True)

        outcomes = await asyncio.gather(*(stop(r) for r in rows), return_exceptions=True)
        for record_id, outcome in zip(rows, outcomes, strict=True):
            if isinstance(outcome, BaseException):
                log.warning("engine.cancel_failed", record_id=record_id, error=str(outcome))
        if rows:
            log.info("engine.task_abandoned", task=task, count=len(rows))
            await self.tracker.notify()
        return len(rows)

    async def set_quota(self, name: str, max_slots: int, *, enabled: bool = True) -> None:
        async with self.db.session() as session:
            row = await session.get(TaskQuota, name)
            if row is None:
                session.add(TaskQuota(name=name, max_slots=max_slots, enabled=enabled))
            else:
                row.max_slots = max_slots
                row.enabled = enabled

    async def quotas(self) -> dict[str, int]:
        async with self.db.session() as session:
            rows = await session.scalars(select(TaskQuota))
            return {r.name: (r.max_slots if r.enabled else 0) for r in rows}

    async def status(self) -> dict[str, Any]:
        """Everything the matrix header needs in one call."""
        async with self.db.session() as session:
            in_flight = await self._in_flight_by_task(session)
            queued_rows = await session.execute(
                select(SimulationRecord.task, func.count())
                .where(SimulationRecord.status == SimStatus.QUEUED)
                .group_by(SimulationRecord.task)
            )
            queued = dict(queued_rows.tuples().all())
            recent = await session.scalar(
                select(func.count()).where(
                    SimulationRecord.status == SimStatus.COMPLETE,
                    SimulationRecord.alpha_id.is_not(None),
                    SimulationRecord.finished_at >= utcnow() - RATE_WINDOW,
                )
            )

        used = sum(in_flight.values())
        link = self.endpoints.client.connection
        per_minute = (recent or 0) / (RATE_WINDOW.total_seconds() / 60)
        waiting = sum(queued.values())
        return {
            "slots": self.slots,
            "maxBatch": self.max_batch,
            "slotsUsed": used,
            "slotsFree": max(0, self.slots - used),
            "queued": queued,
            "queuedTotal": waiting,
            "inFlight": in_flight,
            "quotas": await self.quotas(),
            "dailyLimitHit": self._daily_limit_hit,
            "sessionLost": self._session_lost
            or link.state in (Link.VERIFYING, Link.VERIFYING_EXPIRED, Link.SIGNED_OUT),
            "connection": link.to_dict(),
            "serviceRetryAt": (
                datetime.fromtimestamp(self.tracker.service_retry_at, UTC)
                if time.time() < self.tracker.service_retry_at
                else None
            ),
            "busyElsewhere": time.time() < self._busy_until,
            "busyUntil": (
                datetime.fromtimestamp(self._busy_until, UTC)
                if time.time() < self._busy_until
                else None
            ),
            "awake": self._awake.state,
            "quickAllowed": self.quick_allowed,
            "lastPause": (
                {"start": self._last_pause[0], "end": self._last_pause[1]}
                if self._last_pause
                else None
            ),
            "minutesLeft": round(waiting / per_minute) if waiting and per_minute else None,
        }

    async def _run(self) -> None:
        background()
        rounds = 0
        while True:
            try:
                await self.tick()
                if rounds % AWAKE_TICKS == 0:
                    self._awake.hold(self.keep_awake and await self._busy())
                rounds += 1
            except Exception:
                log.exception("engine.tick_failed")
            before = time.time()
            await asyncio.sleep(TICK_SECONDS)
            if time.time() - before > SLEEP_GAP:
                self._last_pause = (datetime.fromtimestamp(before, UTC), datetime.now(UTC))
                log.warning("engine.slept", seconds=round(time.time() - before))

    async def tick(self) -> int:
        """One scheduling round. Returns how many batches were submitted.

        Finished batches are read back in a task of their own: a read-back costs a request
        per child, and waiting for it would leave slots idle that the next round would have
        filled. It touches only a finished parent's children, never the QUEUED rows a round
        claims, and every write is a compare-and-set. A failed read-back is retried on a
        later round.
        """
        await self._expand_finished_batches()
        return await self._fill_slots()

    async def _fill_slots(self) -> int:
        reset = self._limit_resets_at
        if self._daily_limit_hit and reset is not None and time.time() >= reset:
            self._daily_limit_hit = False
            self._limit_resets_at = None
        if self._daily_limit_hit or not self._may_send():
            return 0
        if self._session_lost:
            if not await self._on_unauthorized():
                return 0
            self._session_lost = False
            log.info("engine.session_back")

        now = time.monotonic()
        if now - self._last_orphan_sweep >= ORPHAN_SWEEP_SECONDS:
            self._last_orphan_sweep = now
            await self.disown_orphans()

        async with self.db.session() as session:
            in_flight = await self._in_flight_by_task(session)
            free = self.slots - sum(in_flight.values())
            if free <= 0:
                return 0

            items = await self._queued_items(session, free * self.max_batch)

        if not items:
            return 0
        quotas = await self.quotas()
        items = [item for item in items if quotas.get(item.task, 1) > 0]
        demand = demand_by_task(items, self.max_batch)
        costs: dict[str, int] = {}
        for item in items:
            costs[item.task] = min(costs.get(item.task, item.key.cost), item.key.cost)
        ceilings = {
            i.task: SUPER_ALPHA_SLOTS for i in items if i.key.sim_type == SimulationType.SUPER
        }
        allocation = allocate_slots(
            free,
            demand=demand,
            quotas=quotas,
            in_flight=in_flight,
            lend=self.lend_idle_cores,
            ceilings=ceilings,
            costs=costs,
        )
        if not allocation:
            return 0

        batches = pack(
            items,
            free_slots=free,
            max_batch=self.max_batch,
            task_capacity={task: allocation.get(task, 0) for task in demand},
        )

        submitted = 0
        for batch in batches:
            if self._daily_limit_hit or self._session_lost or not self._may_send():
                break
            if await self._submit(batch):
                submitted += 1

        if submitted:
            await self.tracker.notify()
        return submitted

    async def _queued_items(self, session: AsyncSession, window: int) -> list[WorkItem]:
        """Read only the oldest window per task, validating before deriving the batch key."""
        queued = SimulationRecord.status == SimStatus.QUEUED
        tasks = select(SimulationRecord.task).where(queued).distinct().subquery()
        oldest = (
            select(SimulationRecord.id)
            .where(queued, SimulationRecord.task == tasks.c.task)
            .order_by(SimulationRecord.id)
            .limit(window)
            .correlate(tasks)
        )
        rows = await session.execute(
            select(
                SimulationRecord.id,
                SimulationRecord.task,
                SimulationRecord.payload,
                TaskQuota.individual,
            )
            .select_from(tasks)
            .join(SimulationRecord, SimulationRecord.id.in_(oldest))
            .outerjoin(TaskQuota, TaskQuota.name == tasks.c.task)
            .order_by(SimulationRecord.id)
        )
        items: list[WorkItem] = []
        for record_id, task, payload, individual in rows.tuples():
            try:
                request = SimulationRequest.model_validate(payload)
            except ValidationError as exc:
                await transition(
                    session,
                    record_id,
                    from_=[SimStatus.QUEUED],
                    status=SimStatus.REJECTED,
                    finished_at=utcnow(),
                    message=f"The stored request is no longer valid: {exc}"[:500],
                )
                log.warning("engine.invalid_payload", record_id=record_id)
                continue
            key = key_of(request, individual=bool(individual))
            items.append(WorkItem(record_id, key, task, request))
        return items

    async def _submit(self, batch: Batch) -> bool:
        """Send one batch, keeping the id-before-request discipline.

        A single-item batch reuses the tracker's ordinary path so there is exactly one
        implementation of "record the id atomically". A real batch creates a parent row
        first — the parent is the only cancellable handle.
        """
        if len(batch.items) == 1:
            return await self._submit_single(batch.items[0])
        return await self._submit_batch(batch)

    async def _submit_single(self, item: WorkItem) -> bool:
        try:
            await self.tracker.submit(item.request, item.record_id)
            self._sent()
            return True
        except SubmissionFailed as exc:
            if isinstance(exc.cause, BrainDailyLimitReached):
                await self._on_daily_limit()
            elif isinstance(exc.cause, BrainAuthError):
                self._on_session_lost()
            else:
                log.warning("engine.single_failed", record_id=item.record_id, error=str(exc))
                if CONCURRENT_LIMIT in str(exc):
                    self._on_busy_elsewhere()
                if isinstance(exc.cause, BrainValidationError):
                    learned = refusals.from_fields(
                        exc.cause.fields, item.request.to_wire()["settings"]
                    )
                    await self.hold_back(item.task, learned)
            return False
        except Exception as exc:  # noqa: BLE001
            log.warning("engine.single_failed", record_id=item.record_id, error=str(exc))
            return False

    async def _submit_batch(self, batch: Batch) -> bool:
        async with self.db.session() as session:
            parent = SimulationRecord(
                request_hash="",
                payload={},
                expression="",
                sim_type=batch.key.sim_type,
                instrument_type=batch.key.instrument_type,
                region=batch.key.region,
                delay=batch.key.delay,
                language=batch.key.language,
                universe=batch.items[0].request.settings.universe,
                task=batch.task,
                status=SimStatus.PENDING,
                is_batch=True,
                sent_at=utcnow(),
            )
            session.add(parent)
            await session.flush()
            parent_id = parent.id

            claimed = set(
                await transition(
                    session,
                    batch.record_ids,
                    from_=[SimStatus.QUEUED],
                    status=SimStatus.PENDING,
                    parent_record_id=parent_id,
                    sent_at=parent.sent_at,
                )
            )
            items = [i for i in batch.items if i.record_id in claimed]
            record_ids = [i.record_id for i in items]
            if len(items) < 2:
                await transition(
                    session,
                    record_ids,
                    from_=[SimStatus.PENDING],
                    status=SimStatus.QUEUED,
                    parent_record_id=None,
                )
                await session.delete(parent)
                return False

            requests = [i.request for i in items]
            payloads = [request.to_wire() for request in requests]
            parent.request_hash = hash_payload(payloads)
            parent.payload = {"children": payloads}
            parent.expression = f"{len(items)} simulations"

        self.tracker.sending.add(parent_id)
        try:
            response = await self.endpoints.create_simulation(requests)
        except BrainDailyLimitReached:
            await self._fail_batch(
                parent_id, record_ids, "Daily simulation limit reached.", requeue=True
            )
            await self._on_daily_limit()
            return False
        except BrainAuthError as exc:
            await self._fail_batch(parent_id, record_ids, exc.message, requeue=True)
            self._on_session_lost()
            return False
        except BrainValidationError as exc:
            await self._reject_batch(parent_id, items, exc)
            return False
        except BrainForbidden as exc:
            self.max_batch = 1
            self._batch_refused = True
            await self._fail_batch(parent_id, record_ids, exc.message, requeue=True)
            return False
        except BrainError as exc:
            if exc.maybe_delivered:
                await self._fail_batch(
                    parent_id,
                    record_ids,
                    f"BRAIN may have started this batch but its answer was lost "
                    f"({exc.message}). Matching its simulations against your alphas.",
                    requeue=False,
                    status=SimStatus.ORPHANED,
                )
            else:
                if CONCURRENT_LIMIT in exc.message:
                    self._on_busy_elsewhere()
                await self._fail_batch(parent_id, record_ids, exc.message, requeue=exc.retryable)
            return False
        else:
            platform_id = extract_simulation_id(response.location)
            if platform_id is None:
                await self._fail_batch(
                    parent_id,
                    record_ids,
                    "BRAIN accepted the batch but returned no id, so it cannot be cancelled "
                    "from here. Check the platform.",
                    requeue=False,
                    status=SimStatus.ORPHANED,
                )
                return False

            async with self.db.session() as session:
                won = await record_launch(
                    session, parent_id, platform_id, response.rate_limit, children=record_ids
                )
        finally:
            self.tracker.sending.discard(parent_id)

        if not won:
            if not await cancel_after_lost_race(
                self.db, self.endpoints, parent_id, platform_id, children=record_ids
            ):
                log.warning("engine.batch_cancel_refused", parent=parent_id)
                self.tracker.watch(platform_id)
                return True
            log.info("engine.batch_cancelled_after_send", parent=parent_id)
            return False

        self.tracker.watch(platform_id, response.retry_after)
        self._sent()
        log.info(
            "engine.batch_running",
            parent=parent_id,
            platform_id=platform_id,
            size=len(items),
            task=batch.task,
            key=batch.key.describe(),
        )
        return True

    async def _reject_batch(
        self, parent_id: int, items: list[WorkItem], exc: BrainValidationError
    ) -> None:
        """Reject only the children BRAIN objected to; the rest go back in the queue.

        A multi-simulation's ``400`` body is an array lined up with the request array, empty
        where that child was fine. Rejecting all ten for one bad expression would drop nine
        good alphas; any other body shape falls back to rejecting the whole batch.

        Whatever setting BRAIN refused is then held back from the task's queued simulations
        that repeat it in the same market (:mod:`..labs.refusals`).
        """
        record_ids = [i.record_id for i in items]
        learned: dict[str, set[refusals.Refusal]] = defaultdict(set)
        entries = exc.body if isinstance(exc.body, list) else None
        if entries is None or len(entries) != len(record_ids) or not any(entries):
            reason = describe_fields(exc.fields, exc.message)
            await self._fail_batch(
                parent_id, record_ids, f"{refusals.REFUSED} — {reason}", requeue=False
            )
            for item in items:
                learned[item.task].update(
                    refusals.from_fields(exc.fields, item.request.to_wire()["settings"])
                )
        else:
            rejected: dict[int, str] = {}
            for item, entry in zip(items, entries, strict=True):
                if entry:
                    reason = describe_fields(entry, exc.message)
                    rejected[item.record_id] = f"{refusals.REFUSED} — {reason}"
                    learned[item.task].update(
                        refusals.from_fields(entry, item.request.to_wire()["settings"])
                    )
            await self._fail_batch(
                parent_id, record_ids, exc.message, requeue=True, rejected=rejected
            )
        for task, refused in learned.items():
            await self.hold_back(task, refused)

    async def hold_back(self, task: str, learned: set[refusals.Refusal]) -> int:
        """Reject the task's queued simulations that repeat a refusal BRAIN just made, so a
        setting refused for every simulation costs one batch rather than the whole run.

        Rejected, not dropped: each trial then says why it was never sent.
        """
        if not learned:
            return 0
        held: dict[refusals.Refusal, list[int]] = {}
        async with self.db.session() as session:
            queued = (
                await session.execute(
                    select(SimulationRecord.id, SimulationRecord.payload).where(
                        SimulationRecord.task == task,
                        SimulationRecord.status == SimStatus.QUEUED,
                    )
                )
            ).all()
            for record_id, payload in queued:
                if (hit := refusals.repeated(_settings_of(payload), learned)) is not None:
                    held.setdefault(hit, []).append(record_id)
            for refusal, ids in held.items():
                await transition(
                    session,
                    ids,
                    from_=[SimStatus.QUEUED],
                    status=SimStatus.REJECTED,
                    message=refusals.held_back(refusal),
                    finished_at=utcnow(),
                )
        count = sum(len(ids) for ids in held.values())
        if count:
            log.warning("engine.refusal_held_back", task=task, simulations=count)
            await self.tracker.notify()
        return count

    async def _fail_batch(
        self,
        parent_id: int,
        record_ids: list[int],
        message: str,
        *,
        requeue: bool,
        status: SimStatus = SimStatus.REJECTED,
        rejected: dict[int, str] | None = None,
    ) -> None:
        """Mark a batch that never started.

        Retryable failures put the children back in the queue; a rejection that will
        never succeed marks them so, rather than looping forever on the same payload.
        """
        async with self.db.session() as session:
            parent = await session.get(SimulationRecord, parent_id)
            if parent is not None and parent.status == SimStatus.CANCELLED:
                requeue, status, message = False, SimStatus.CANCELLED, parent.message or message
            elif rejected:
                for record_id, reason in rejected.items():
                    await transition(
                        session,
                        record_id,
                        from_=[SimStatus.PENDING],
                        status=SimStatus.REJECTED,
                        parent_record_id=None,
                        message=reason,
                        finished_at=utcnow(),
                    )
            child_status = SimStatus.QUEUED if requeue else status
            values: dict[str, Any] = {"status": child_status, "parent_record_id": None}
            if not requeue:
                values["message"] = message
                values["finished_at"] = utcnow()
            await transition(session, record_ids, from_=[SimStatus.PENDING], **values)
            if requeue:
                await session.execute(
                    delete(SimulationRecord).where(
                        SimulationRecord.id == parent_id,
                        SimulationRecord.status == SimStatus.PENDING,
                    )
                )
            else:
                await transition(
                    session,
                    parent_id,
                    from_=[SimStatus.PENDING],
                    status=status,
                    message=message,
                    finished_at=utcnow(),
                    children_expanded=True,
                )
        log.warning("engine.batch_failed", parent=parent_id, requeued=requeue, message=message)
        await self.tracker.notify()

    def _may_send(self) -> bool:
        """Whether new simulations may go out: BRAIN reachable with a working session, and not
        busy with simulations started elsewhere. In-flight ones are polled either way."""
        return self.endpoints.client.connection.open and time.time() >= max(
            self._busy_until, self.tracker.service_retry_at
        )

    def _on_busy_elsewhere(self) -> None:
        self._busy_refusals += 1
        wait = min(BUSY_WAIT_SECONDS * 2 ** (self._busy_refusals - 1), BUSY_WAIT_MAX)
        self._busy_until = time.time() + wait
        if self._busy_refusals == 1:
            log.warning("engine.busy_elsewhere", wait=wait)

    def _sent(self) -> None:
        """A send BRAIN took: whatever it was busy with has room again."""
        if self._busy_refusals:
            log.info("engine.busy_elsewhere_over", refusals=self._busy_refusals)
        self._busy_refusals = 0

    def _on_session_lost(self) -> None:
        if not self._session_lost:
            log.warning("engine.session_lost")
        self._session_lost = True

    async def _on_daily_limit(self) -> None:
        self._daily_limit_hit = True
        self._limit_resets_at = time.time() + await self._seconds_to_reset()
        log.warning("engine.daily_limit_reached")
        await self.tracker.notify()

    async def _seconds_to_reset(self) -> float:
        """Until BRAIN's quota resets, by its own ``X-Ratelimit-Reset`` when that is current.

        A reading whose reset has already passed is from an earlier day, so the next platform
        midnight stands in: every recorded reset has landed exactly there.
        """
        now = datetime.now(UTC)
        latest = await self.tracker.latest_quota()
        if latest is not None and latest.reset_seconds is not None:
            reset = latest.observed_at + timedelta(seconds=latest.reset_seconds)
            if reset > now:
                return (reset - now).total_seconds()
        midnight = platform_midnight() + timedelta(days=1)
        return (midnight.astimezone(UTC) - now).total_seconds()

    async def _expand_finished_batches(self) -> None:
        """Resolve the children of every batch that has dispatched them.

        Two kinds of parent qualify: one still RUNNING whose read listed its children, and
        one that ended — failed and cancelled included, or their children would stay RUNNING
        forever. Selected from disk, so a restart picks up where the last process stopped, and
        in rotation, so batches that cannot settle yet never keep newer ones from being read.
        """
        self._expansions = {key: task for key, task in self._expansions.items() if not task.done()}
        available = self.slots - len(self._expansions)
        if available <= 0:
            return
        async with self.db.session() as session:
            parents = (
                await session.scalars(
                    select(SimulationRecord)
                    .where(
                        SimulationRecord.is_batch.is_(True),
                        SimulationRecord.id.not_in(self._expansions.keys()),
                        SimulationRecord.status.in_(
                            [
                                SimStatus.RUNNING,
                                SimStatus.COMPLETE,
                                SimStatus.WARNING,
                                SimStatus.ERROR,
                                SimStatus.FAILED,
                                SimStatus.TIMEOUT,
                                SimStatus.CANCELLED,
                            ]
                        ),
                        SimulationRecord.children_expanded.is_(False),
                        (SimulationRecord.status != SimStatus.RUNNING)
                        | (func.json_array_length(SimulationRecord.child_ids) > 0),
                    )
                    .order_by(SimulationRecord.id <= self._expanded_to, SimulationRecord.id)
                    .limit(available)
                )
            ).all()
        if parents:
            self._expanded_to = parents[-1].id
        for parent in parents:
            self._expansions[parent.id] = spawn(self._expand(parent), name=f"batch-{parent.id}")

    async def _expand(self, parent: SimulationRecord) -> None:
        child_ids: list[str] = list(parent.child_ids or [])
        async with self.db.session() as session:
            records = list(
                await session.scalars(
                    select(SimulationRecord)
                    .where(SimulationRecord.parent_record_id == parent.id)
                    .order_by(SimulationRecord.id)
                )
            )

        if not child_ids:
            cancelled = parent.status == SimStatus.CANCELLED
            reason = parent.message or (CANCELLED_BATCH if cancelled else EMPTY_BATCH)
            await self._finish_children(
                records,
                {},
                {},
                fallback_message=reason,
                child_status=SimStatus.CANCELLED if cancelled else SimStatus.ERROR,
            )
            await self._mark_expanded(parent.id)
            return

        attributed = {
            r.platform_id for r in records if r.platform_id and SimStatus(r.status).terminal
        }
        open_rows = [r for r in records if not SimStatus(r.status).terminal]
        if await self._read_children([c for c in child_ids if c not in attributed]):
            return

        bodies = [
            (c, self._child_results[c][0])
            for c in child_ids
            if c in self._child_results and c not in attributed
        ]
        outcomes = {c: self._child_results[c][1] for c in child_ids if c in self._child_results}
        settled = all(c in attributed or c in outcomes for c in child_ids)
        resolved = match_children(
            {r.id: r.payload or {} for r in open_rows}, bodies, positional=settled
        )
        resource = parent.message if resource_failure(parent.message) else None
        if not settled:
            if resolved:
                await self._finish_children(
                    [r for r in open_rows if r.id in resolved],
                    resolved,
                    outcomes,
                    fallback_message=resource,
                )
                await self.tracker.notify()
            return

        if (
            not attributed
            and not resource
            and all(
                outcomes[c].status == SimStatus.FAILED
                and not outcomes[c].alpha_id
                and not resource_failure(outcomes[c].message)
                for c in child_ids
            )
        ):
            again = [r.id for r in open_rows if r.orphan_requeues < FAILED_BATCH_RESENDS]
            async with self.db.session() as session:
                await transition(
                    session,
                    again,
                    from_=ACTIVE,
                    status=SimStatus.QUEUED,
                    parent_record_id=None,
                    platform_id=None,
                    sent_at=None,
                    submitted_at=None,
                    finished_at=None,
                    orphan_requeues=SimulationRecord.orphan_requeues + 1,
                    message="BRAIN failed this whole batch on its side; sent again.",
                )
            log.warning("engine.failed_batch_resent", parent=parent.id, requests=len(again))
            open_rows = [r for r in open_rows if r.id not in again]
        await self._finish_children(open_rows, resolved, outcomes, fallback_message=resource)
        async with self.db.session() as session:
            await transition(
                session,
                parent.id,
                from_=[SimStatus.RUNNING],
                status=SimStatus.COMPLETE,
                finished_at=utcnow(),
            )
        await self._mark_expanded(parent.id)
        for child_id in child_ids:
            self._child_results.pop(child_id, None)
        log.info(
            "engine.batch_expanded",
            parent=parent.id,
            children=len(child_ids),
            matched=len(resolved),
        )
        await self.tracker.notify()

    async def _read_children(self, child_ids: list[str]) -> bool:
        """Read each unfinished child that is due. Returns True if the session was refused.

        Read through the tracker, so a child keeps the same schedule and lost-simulation rule
        as a simulation sent alone: one BRAIN has lost ends as an error rather than holding
        its batch's core for good. Finished outcomes are kept in memory until their batch is
        expanded, so a child that cannot be attributed yet is not read again. A restart loses
        them, which costs one more read each — nothing is decided from memory alone.
        """
        for child_id in child_ids:
            if child_id in self._child_results:
                continue
            read = await self.tracker.read(child_id)
            if read is None:
                continue
            outcome, body = read
            match outcome.kind:
                case "unauthorized":
                    self._on_session_lost()
                    return True
                case "pending" | "retry":
                    continue
                case "fanout":
                    self._child_results[child_id] = (
                        body,
                        Outcome(
                            "finished",
                            SimStatus.ERROR,
                            message="BRAIN reported children under a child simulation.",
                        ),
                    )
                case "gone" | "finished":
                    self._child_results[child_id] = (body, outcome)
        return False

    async def _finish_children(
        self,
        records: list[SimulationRecord],
        resolved: dict[int, dict[str, Any]],
        outcomes: dict[str, Outcome],
        *,
        fallback_message: str | None = None,
        child_status: SimStatus = SimStatus.ERROR,
    ) -> None:
        landed: list[str] = []
        async with self.db.session() as session:
            for record in records:
                found = resolved.get(record.id)
                if found is None:
                    message = fallback_message or MISSING_CHILD
                    await finish(
                        session, record, Outcome("finished", child_status, message=message)
                    )
                    continue

                outcome = outcomes[found["platform_id"]]
                if outcome.status == SimStatus.CANCELLED and not outcome.message:
                    outcome = dataclasses.replace(
                        outcome, message=fallback_message or "BRAIN cancelled this simulation."
                    )
                if found.get("positional"):
                    joined = f"{outcome.message or ''} {POSITIONAL_NOTE}".strip()
                    outcome = dataclasses.replace(outcome, message=joined)
                if alpha_id := await finish(
                    session, record, outcome, platform_id=found["platform_id"]
                ):
                    landed.append(alpha_id)

        for alpha_id in landed:
            self.tracker.alpha_landed(alpha_id)

    async def _mark_expanded(self, parent_id: int) -> None:
        async with self.db.session() as session:
            await session.execute(
                update(SimulationRecord)
                .where(SimulationRecord.id == parent_id)
                .values(children_expanded=True)
            )

    async def _busy(self) -> bool:
        """Work that still needs this machine awake: running, or queued and sendable."""
        async with self.db.session() as session:
            if await self._in_flight_by_task(session):
                return True
            if self._daily_limit_hit or self._session_lost:
                return False
            queued = await session.scalar(
                select(
                    select(SimulationRecord.id)
                    .where(SimulationRecord.status == SimStatus.QUEUED)
                    .exists()
                )
            )
            return bool(queued)

    async def _in_flight_by_task(self, session: Any) -> dict[str, int]:
        """Cores currently held, counted per task.

        Only parents and standalone simulations count — a batch's children ride in its
        single slot and must not be double-counted. A region-agnostic simulation holds four,
        one per region it is translated into, and a GLB one holds two: BRAIN meters that
        region at double rate, so only four GLB simulations run at once.
        """
        result = await session.execute(
            select(SimulationRecord.task, func.sum(SLOT_COST))
            .where(
                SimulationRecord.status.in_([SimStatus.PENDING, SimStatus.RUNNING]),
                SimulationRecord.parent_record_id.is_(None),
            )
            .group_by(SimulationRecord.task)
        )
        return {task: int(cost or 0) for task, cost in result.all()}
