"""Filling the vault: every alpha you own, and its daily returns.

Metadata is cheap: a hundred alphas per listing request. Daily returns are one
``Retry-After`` request per alpha, so a thousand alphas is the better part of an hour —
hence background tasks with visible progress.

None of this spends simulation quota. It is all reading results that already exist.
"""

import asyncio
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any

import structlog

from ..brain.connection import background
from ..brain.filters import AlphaQuery, Filter
from ..brain.platform import ALPHA_LIST_MAX_OFFSET, ALPHA_LIST_PAGE
from ..brain.schemas import QUICK_MODE, Alpha, RecordSet, SimulationType
from .store import PNL_ABSENT_RETRY, checks_json
from .yields import checks_of, gating_results

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Coroutine

    from ..brain.endpoints import BrainEndpoints
    from ..tasks import Task, TaskRegistry
    from .store import AlphaVault

log = structlog.get_logger(__name__)


CAPTURE_DEBOUNCE_SECONDS = 2.0
CAPTURE_PAGES = 3
CAPTURE_CONCURRENCY = 4

RETURNS_CONCURRENCY = 4
RETURNS_PROGRESS_STEPS = 50


def worth_downloading(alpha: Alpha, allowed: frozenset[str]) -> bool:
    """Whether this alpha's daily PnL is worth a request as soon as it lands.

    Only when every check that decides anything reads one of ``allowed``, chosen in Settings.
    The default, PASS, WARNING or PENDING, is the ones nothing refused: a refused alpha is
    rarely charted, correlated or planned with, so its series is a request and ~2,500 rows
    spent on something no screen reads -- and a full day is 5,000 alphas, of which about one
    in five is worth keeping. A quick-mode alpha is never submittable, so never downloaded.
    """
    if alpha.settings is not None and alpha.settings.simulation_mode == QUICK_MODE:
        return False
    results = gating_results(checks_of(checks_json(alpha)))
    return bool(results) and results <= allowed


def _warn_unreadable(alpha_id: str, pnl: RecordSet, stored: int) -> None:
    if pnl.records and not stored:
        columns = [p.name for p in pnl.schema_.properties]
        log.warning("vault.pnl_unreadable", alpha_id=alpha_id, columns=columns)


def _now() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


class Backfill:
    """Brings the local vault up to date with the platform."""

    def __init__(
        self,
        vault: AlphaVault,
        endpoints: BrainEndpoints,
        tasks: TaskRegistry,
        *,
        on_stored: Callable[[dict[str, Any]], Awaitable[None]],
    ) -> None:
        self.vault = vault
        self.endpoints = endpoints
        self.tasks = tasks
        self.on_stored = on_stored
        self._running: asyncio.Task[Any] | None = None
        self._starting = asyncio.Lock()
        self._background: set[asyncio.Task[Any]] = set()
        self._returns_asked: set[str] = set()
        self.pnl_results: frozenset[str] = frozenset({"PASS", "WARNING", "PENDING"})
        self._landed: dict[str, asyncio.Future[None]] = {}
        self._drainer: asyncio.Task[None] | None = None
        self.last: dict[str, Any] | None = None

    @property
    def busy(self) -> bool:
        return self._running is not None and not self._running.done()

    async def start(self, *, since: datetime | None = None) -> str:
        """Begin importing the listing — metrics, no daily PnL — in the background. Returns
        the task id.

        ``since`` makes it incremental: only alphas created after that moment are listed.
        """
        return await self._launch(
            "vault-backfill", "Importing your Alphas", lambda task: self._run(task, since=since)
        )

    async def start_submitted(self) -> str:
        """Refresh the submitted Alphas and download each one's PnL and turnover. Returns the
        task id. Only submitted Alphas: the Portfolio needs nothing else."""
        return await self._launch(
            "portfolio-sync", "Syncing submitted Alphas", self._sync_submitted
        )

    async def start_job(self, kind: str, label: str, work: Callable[[Task], Awaitable[str]]) -> str:
        """Run ``work`` in the background, reported like every other job. Returns the task id.

        ``work`` returns what the finished task says. One job at a time, shared with the syncs:
        they draw on the same BRAIN rate limit, so two at once finish no sooner.
        """
        return await self._launch(kind, label, lambda task: self._job(task, work))

    async def start_tagged(self, tags: list[str]) -> str:
        """Bring in every Alpha BRAIN lists under any of ``tags``, made here or elsewhere."""
        names = ", ".join(tags)

        async def work(task: Task) -> str:
            tagged = [Filter("tags", "=", ",".join(tags))]
            found = await self._import_alphas(task, since=None, filters=tagged)
            return f"Imported {found} Alpha{'' if found == 1 else 's'} tagged {names}"

        return await self.start_job("tagged", f"Alphas tagged {names}", work)

    def cancel_job(self, kind: str) -> bool:
        """Stop the running job if it is a ``kind``. Whatever it already saved stays."""
        job = self._running
        if job is None or job.done() or job.get_name() != kind:
            return False
        job.cancel()
        return True

    async def _launch(
        self, kind: str, label: str, run: Callable[[Task], Coroutine[Any, Any, None]]
    ) -> str:
        async with self._starting:
            if self.busy:
                raise RuntimeError("A sync is already running.")
            task = await self.tasks.start(kind, label)
            self._running = asyncio.create_task(run(task), name=kind)
            return task.id

    async def _job(self, task: Task, work: Callable[[Task], Awaitable[str]]) -> None:
        try:
            detail = await work(task)
            await self.tasks.update(task, progress=1.0, detail=detail)
            await self.tasks.finish(task)
        except asyncio.CancelledError:
            await self.tasks.finish(task, state="cancelled")
            raise
        except Exception as exc:
            log.exception("vault.job_failed", kind=task.kind)
            await self.tasks.finish(task, state="failed", error=str(exc)[:300])

    async def fetch_each(
        self,
        task: Task,
        alpha_ids: list[str],
        fetch: Callable[[str], Awaitable[int]],
        *,
        what: str,
    ) -> list[str]:
        """``fetch`` each Alpha, several at a time, with progress. Returns the ones that failed."""
        if not alpha_ids:
            return []
        gate = asyncio.Semaphore(RETURNS_CONCURRENCY)
        every = max(1, len(alpha_ids) // RETURNS_PROGRESS_STEPS)
        failed: list[str] = []
        done = 0
        await self.tasks.update(task, progress=0.0, detail=f"{what}: 0 of {len(alpha_ids)}")

        async def one(alpha_id: str) -> None:
            nonlocal done
            async with gate:
                try:
                    if not await fetch(alpha_id):
                        failed.append(alpha_id)
                except Exception as exc:  # noqa: BLE001
                    log.warning("vault.returns_failed", alpha_id=alpha_id, error=str(exc)[:160])
                    failed.append(alpha_id)
            done += 1
            if done % every == 0 or done == len(alpha_ids):
                await self.tasks.update(
                    task,
                    progress=done / len(alpha_ids),
                    detail=f"{what}: {done} of {len(alpha_ids)}",
                )

        await asyncio.gather(*(one(a) for a in alpha_ids))
        return failed

    async def _sync_submitted(self, task: Any) -> None:
        try:
            await self.tasks.update(task, detail="Listing SUBMITTED Alphas", progress=None)
            ids: list[str] = []
            offset = 0
            before: datetime | None = None
            while True:
                filters = [Filter("status", "!=", "UNSUBMITTED")]
                if before is not None:
                    filters.append(Filter("dateSubmitted", "<", before))
                page = await self.endpoints.list_alphas(
                    AlphaQuery(
                        limit=ALPHA_LIST_PAGE,
                        offset=offset,
                        order="-dateSubmitted",
                        filters=filters,
                        hidden=None,
                    )
                )
                results = page.get("results") or []
                alphas = [Alpha.model_validate(raw) for raw in results]
                await self.vault.save_alphas(alphas)
                ids.extend(a.id for a in alphas if a.type != SimulationType.RA_PARENT)
                await self.tasks.update(
                    task, detail=f"Listed {len(dict.fromkeys(ids))} SUBMITTED Alphas"
                )
                if len(results) < ALPHA_LIST_PAGE:
                    break
                offset += ALPHA_LIST_PAGE
                if offset > ALPHA_LIST_MAX_OFFSET:
                    oldest = alphas[-1].date_submitted
                    if oldest is None:
                        raise RuntimeError("BRAIN listed a SUBMITTED Alpha with no submit date.")
                    bound = oldest + timedelta(seconds=1)
                    if before is not None and bound >= before:
                        raise RuntimeError(
                            f"More than {ALPHA_LIST_PAGE} Alphas share a submit second; the "
                            "listing cannot go past them."
                        )
                    before, offset = bound, 0
            ids = list(dict.fromkeys(ids))

            lacking = await self.vault.lacking_series(ids)
            waiting = await self.vault.pnl_absent(lacking, within=PNL_ABSENT_RETRY)
            missing = [a for a in lacking if a not in waiting]
            failed = await self.fetch_each(
                task, missing, self.fetch_returns, what="Downloading PnL and turnover"
            )
            detail = f"Synced {len(ids)} SUBMITTED Alphas"
            if failed:
                detail += f". No PnL downloaded for {len(failed)}: a later sync tries them again"
            await self.tasks.update(task, detail=detail)
            await self.tasks.finish(task)
            log.info(
                "vault.submitted_synced", alphas=len(ids), fetched=len(missing), failed=len(failed)
            )
        except asyncio.CancelledError:
            await self.tasks.finish(task, state="cancelled")
            raise
        except Exception as exc:
            log.exception("vault.submitted_sync_failed")
            await self.tasks.finish(task, state="failed", error=str(exc)[:300])

    async def stop(self) -> None:
        tasks = [*self._background, *(t for t in (self._drainer, self._running) if t)]
        for task in tasks:
            task.cancel()
        for future in self._landed.values():
            future.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._running = None

    async def _run(self, task: Any, *, since: datetime | None) -> None:
        imported = 0
        try:
            imported = await self._import_alphas(task, since=since)
            await self.tasks.update(task, detail="Resolving candidate pyramids")
            try:
                enriched = await self.vault.enrich_pyramids()
                log.info("vault.pyramids_enriched", alphas=enriched)
            except Exception:
                log.warning("vault.pyramid_enrichment_failed", exc_info=True)
            await self.tasks.finish(task)
            self.last = {"state": "done", "imported": imported, "finishedAt": _now()}
            log.info("vault.backfill_done", alphas=imported)
        except asyncio.CancelledError:
            await self.tasks.finish(task, state="cancelled")
            self.last = {"state": "cancelled", "imported": imported, "finishedAt": _now()}
            raise
        except Exception as exc:
            log.exception("vault.backfill_failed")
            await self.tasks.finish(task, state="failed", error=str(exc)[:300])
            self.last = {
                "state": "failed",
                "imported": imported,
                "error": str(exc)[:300],
                "finishedAt": _now(),
            }

    async def _import_alphas(
        self, task: Any, *, since: datetime | None, filters: list[Filter] | None = None
    ) -> int:
        """Page the pool into the vault, newest first, until BRAIN lists no older Alphas.

        ``filters`` narrows what BRAIN lists, e.g. to the Alphas carrying a tag.

        Ends on a short page, or when the date window below the oldest Alpha seen stops
        moving; an account at 5,000 simulations a day passes any fixed count within weeks.
        """
        await self.tasks.update(task, detail="Listing your Alphas", progress=0.0)
        offset = 0
        imported = 0
        before: datetime | None = None
        total: int | None = None

        while True:
            page = await self.endpoints.list_alphas(
                AlphaQuery(
                    limit=ALPHA_LIST_PAGE,
                    offset=offset,
                    filters=filters,
                    hidden=None,
                    created_after=since,
                    created_before=before,
                )
            )
            results = page.get("results") or []
            if total is None:
                total = int(page.get("count") or 0)
            if not results:
                break

            alphas = [Alpha.model_validate(raw) for raw in results]
            await self.vault.save_alphas(alphas)
            imported += len(alphas)
            await self.tasks.update(
                task,
                progress=min(1.0, imported / total) if total else None,
                detail=f"Imported {imported} of {total} Alphas",
                alphas=imported,
            )
            if len(results) < ALPHA_LIST_PAGE:
                break
            offset += ALPHA_LIST_PAGE
            if offset > ALPHA_LIST_MAX_OFFSET:
                oldest = alphas[-1].date_created
                if oldest is None:
                    break
                bound = oldest + timedelta(seconds=1)
                if before is not None and bound >= before:
                    log.warning("vault.import_window_stuck", imported=imported)
                    break
                before, offset = bound, 0

        return imported

    async def fetch_returns(self, alpha_id: str) -> int:
        """Fetch and store one alpha's daily PnL and turnover.

        From the cumulative ``pnl`` recordset rather than ``daily-pnl``, which is rounded
        separately and drifts from the platform's own figures, with turnover scaled to
        ``yearly-stats`` (see :mod:`.metrics`) where BRAIN made one: it makes none for a Quick
        Alpha, whose turnover is kept as exported. A PnL already stored without its turnover is
        not asked for again.
        """
        stored_as = (await self.vault.by_ids([alpha_id])).get(alpha_id) or {}
        quick = stored_as.get("simulation_mode") == QUICK_MODE

        async def yearly() -> list[dict[str, Any]]:
            if quick:
                return []
            return (await self.endpoints.get_recordset(alpha_id, "yearly-stats")).rows()

        if await self.vault.lacking_pnl([alpha_id]):
            pnl = await self.endpoints.get_recordset(alpha_id, "pnl")
            if not pnl.records:
                await self.vault.mark_pnl_absent(alpha_id)
            turnover = await self.endpoints.get_recordset(alpha_id, "turnover")
            stored = await self.vault.save_pnl(
                alpha_id, pnl.rows(), turnover.rows(), await yearly()
            )
            _warn_unreadable(alpha_id, pnl, stored)
            return stored
        turnover = await self.endpoints.get_recordset(alpha_id, "turnover")
        return await self.vault.save_turnover(alpha_id, turnover.rows(), await yearly())

    async def fetch_pnl(self, alpha_id: str) -> int:
        """Fetch and store one alpha's daily PnL alone: one request, all a correlation needs."""
        pnl = await self.endpoints.get_recordset(alpha_id, "pnl")
        if not pnl.records:
            await self.vault.mark_pnl_absent(alpha_id)
        stored = await self.vault.save_pnl_only(alpha_id, pnl.rows())
        _warn_unreadable(alpha_id, pnl, stored)
        return stored

    def schedule_returns(self, alpha_ids: list[str]) -> None:
        """Download these Alphas' daily PnL in the background, one after another.

        Each is asked for once while the process runs, so an Alpha without a series does not
        cost a request every time it is wanted.
        """
        fresh = [a for a in dict.fromkeys(alpha_ids) if a not in self._returns_asked]
        if not fresh:
            return
        self._returns_asked.update(fresh)
        task = asyncio.create_task(self._fetch_each(fresh), name="vault-returns")
        self._background.add(task)
        task.add_done_callback(self._background.discard)

    async def _fetch_each(self, alpha_ids: list[str]) -> None:
        background()
        for alpha_id in alpha_ids:
            try:
                await self.fetch_returns(alpha_id)
            except Exception as exc:  # noqa: BLE001
                log.warning("vault.returns_failed", alpha_id=alpha_id, error=str(exc)[:160])

    async def capture(self, alpha_id: str) -> None:
        """Record one alpha as soon as its simulation finishes. Returns once it is stored.

        Alphas that land together are read from one list page rather than a request each.
        Daily returns follow in the background for the ones nothing refused; see
        :func:`worth_downloading`. Failure is logged and dropped, never a reason to fail the
        simulation that produced the alpha.
        """
        future = self._landed.get(alpha_id)
        if future is None:
            future = self._landed[alpha_id] = asyncio.get_running_loop().create_future()
            if self._drainer is None:
                self._drainer = asyncio.create_task(self._drain_landed(), name="vault-capture")
        await asyncio.shield(future)

    async def _drain_landed(self) -> None:
        background()
        try:
            while self._landed:
                await asyncio.sleep(CAPTURE_DEBOUNCE_SECONDS)
                batch, self._landed = self._landed, {}
                try:
                    await self._capture_batch(list(batch))
                except Exception:
                    log.warning("vault.capture_batch_failed", exc_info=True)
                finally:
                    for future in batch.values():
                        if not future.done():
                            future.set_result(None)
        finally:
            self._drainer = None

    async def _capture_batch(self, alpha_ids: list[str], *, follow: bool = True) -> None:
        """Store what the newest list page holds; read the rest one by one.

        ``follow`` chases the per-region children of a region-agnostic parent, which the
        simulation never names — it answers with the parent alone. Children have no children
        of their own, so the chase is one deep.
        """
        missing = set(alpha_ids)
        found: dict[str, Alpha] = {}
        complete: list[Alpha] = []
        try:
            for page_number in range(CAPTURE_PAGES):
                page = await self.endpoints.list_alphas(
                    AlphaQuery(
                        limit=ALPHA_LIST_PAGE, offset=page_number * ALPHA_LIST_PAGE, hidden=None
                    )
                )
                results = page.get("results") or []
                for raw in results:
                    listed = Alpha.model_validate(raw)
                    if listed.id in missing:
                        missing.discard(listed.id)
                        found[listed.id] = listed
                if not missing or len(results) < ALPHA_LIST_PAGE:
                    break
            complete = list(found.values())
            if complete:
                await self.vault.save_alphas(complete)
        except Exception:
            log.warning("vault.capture_list_failed", count=len(alpha_ids), exc_info=True)
            complete = []

        for alpha in complete:
            await self._captured(alpha)
        stored = {a.id for a in complete}
        fetch = [a for a in alpha_ids if a not in stored]
        log.info("vault.captured", listed=len(complete), fetched=len(fetch))
        gate = asyncio.Semaphore(CAPTURE_CONCURRENCY)

        async def read(alpha_id: str) -> Alpha | None:
            async with gate:
                return await self._capture_one(alpha_id)

        for one in await asyncio.gather(*(read(a) for a in fetch)):
            if one is not None:
                complete.append(one)

        self.schedule_returns([a.id for a in complete if worth_downloading(a, self.pnl_results)])

        asked = set(alpha_ids)
        children = list(dict.fromkeys(c for a in complete for c in a.children if c not in asked))
        if follow and children:
            log.info("vault.capture_children", parents=len(complete), children=len(children))
            await self._capture_batch(children, follow=False)

    async def _capture_one(self, alpha_id: str) -> Alpha | None:
        try:
            alpha = await self.endpoints.get_alpha(alpha_id)
            await self.vault.save_alpha(alpha)
        except Exception:
            log.warning("vault.capture_failed", alpha_id=alpha_id, exc_info=True)
            return None
        await self._captured(alpha)
        return alpha

    async def _captured(self, alpha: Alpha) -> None:
        alpha_id = alpha.id
        try:
            await self.on_stored({"alphaId": alpha_id, "stored": True})
        except Exception:
            log.warning("vault.capture_notify_failed", alpha_id=alpha_id, exc_info=True)
