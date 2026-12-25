"""Filling the vault: every alpha you own, and its daily returns.

Metadata is cheap: a hundred alphas per listing request. Daily returns are one
``Retry-After`` request per alpha, so a thousand alphas is the better part of an hour —
hence background tasks with visible progress.

None of this spends simulation quota. It is all reading results that already exist.
"""

import asyncio
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any

import structlog

from ..brain.connection import background
from ..brain.errors import (
    BrainError,
    BrainRateLimited,
    BrainServiceUnavailable,
    BrainTransportError,
)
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
LIST_ATTEMPTS = 4
LIST_RETRY_TIMEOUT = 60.0
MIN_LIST_PAGE = 25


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

    async def start(self, *, user_id: str | None = None) -> str:
        """Begin importing the listing in the background, resuming interrupted work."""
        return await self._launch(
            "vault-backfill", "Importing your Alphas", lambda task: self._run(task, user_id)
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
            limit = ALPHA_LIST_PAGE
            before: datetime | None = None
            while True:
                filters = [Filter("status", "!=", "UNSUBMITTED")]
                if before is not None:
                    filters.append(Filter("dateSubmitted", "<", before))
                page = await self._page(
                    task,
                    AlphaQuery(
                        limit=limit,
                        offset=offset,
                        order="-dateSubmitted",
                        filters=filters,
                        hidden=None,
                    ),
                )
                results = page.get("results") or []
                alphas = [Alpha.model_validate(raw) for raw in results]
                await self.vault.save_alphas(alphas)
                ids.extend(a.id for a in alphas if a.type != SimulationType.RA_PARENT)
                await self.tasks.update(
                    task, detail=f"Listed {len(dict.fromkeys(ids))} SUBMITTED Alphas"
                )
                offset += len(results)
                if offset >= page["count"]:
                    break
                limit = page["limit"]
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
                    limit = ALPHA_LIST_PAGE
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

    async def _page(self, task: Task, query: AlphaQuery) -> dict[str, Any]:
        attempt = 1
        while True:
            try:
                if attempt == 1 and query.limit in (1, ALPHA_LIST_PAGE):
                    page = await self.endpoints.list_alphas(query)
                else:
                    page = await self.endpoints.list_alphas(query, read_timeout=LIST_RETRY_TIMEOUT)
                expected = min(query.limit, max(0, page["count"] - query.offset))
                if len(page["results"]) != expected:
                    raise BrainServiceUnavailable("BRAIN returned an incomplete Alpha list.")
                return page
            except BrainError as exc:
                if not exc.retryable:
                    raise
                if isinstance(exc, BrainRateLimited):
                    reason = "BRAIN asked us to slow down"
                elif isinstance(exc, BrainTransportError):
                    reason = "The connection to BRAIN timed out or was interrupted"
                    if query.limit > MIN_LIST_PAGE:
                        query = replace(query, limit=max(MIN_LIST_PAGE, query.limit // 2))
                else:
                    reason = "BRAIN could not return the Alpha list"
                if attempt == LIST_ATTEMPTS:
                    count = task.meta.get("alphas", 0)
                    saved = f" Saved {count:,} Alphas during this sync." if count else ""
                    raise RuntimeError(
                        f"{reason} after {attempt} attempts.{saved} Try syncing again later."
                    ) from exc
                wait = getattr(exc, "retry_after", None) or 2**attempt
                attempt += 1
                await self.tasks.update(
                    task,
                    detail=f"{reason}. Retry in {wait:g}s (attempt {attempt} of {LIST_ATTEMPTS}).",
                )
                await asyncio.sleep(wait)

    async def _sync_since(self, task: Task) -> datetime | None:
        """Refresh the latest day and everything newer unless older history is incomplete."""
        latest = await self.vault.latest_created()
        if latest is None:
            return None
        cutoff = latest.replace(microsecond=0) - timedelta(days=1)
        older = await self._page(task, AlphaQuery(limit=1, hidden=None, created_before=cutoff))
        if await self.vault.stored_before(cutoff) < older["count"]:
            return None
        return cutoff

    async def _run(self, task: Task, user_id: str | None) -> None:
        self.last = None
        try:
            await self.tasks.update(task, detail="Checking your Alpha history")
            cursor = await self.vault.import_cursor(user_id) if user_id else None
            if cursor:
                await self._import_alphas(task, since=cursor["newest_time"])
                await self._import_alphas(
                    task,
                    since=cursor["since_time"],
                    before=cursor["before_time"],
                    user_id=user_id,
                    newest=cursor["newest_time"],
                )
            else:
                await self._import_alphas(task, since=await self._sync_since(task), user_id=user_id)
            if user_id:
                await self.vault.clear_cursor(user_id)
            imported = task.meta.get("alphas", 0)
            self.last = {"state": "done", "imported": imported, "finishedAt": _now()}
            await self.tasks.finish(task)
            log.info("vault.backfill_done", alphas=imported)
        except asyncio.CancelledError:
            self.last = {
                "state": "cancelled",
                "imported": task.meta.get("alphas", 0),
                "finishedAt": _now(),
            }
            await self.tasks.finish(task, state="cancelled")
            raise
        except Exception as exc:
            log.exception("vault.backfill_failed")
            self.last = {
                "state": "failed",
                "imported": task.meta.get("alphas", 0),
                "error": str(exc)[:300],
                "finishedAt": _now(),
            }
            await self.tasks.finish(task, state="failed", error=str(exc)[:300])

    async def _import_alphas(
        self,
        task: Task,
        *,
        since: datetime | None,
        filters: list[Filter] | None = None,
        before: datetime | None = None,
        user_id: str | None = None,
        newest: datetime | None = None,
    ) -> int:
        """Read newest first, overlapping the boundary second so tied dates survive paging."""
        detail = "Resuming your Alpha history" if before else "Listing your Alphas"
        await self.tasks.update(task, detail=detail, progress=0.0)
        offset = 0
        limit = ALPHA_LIST_PAGE
        saved = int(task.meta.get("alphas", 0))
        imported = 0
        total: int | None = None
        boundary: set[str] = set()
        window: set[str] = set()
        while True:
            page = await self._page(
                task,
                AlphaQuery(
                    limit=limit,
                    offset=offset,
                    filters=filters,
                    hidden=None,
                    created_after=since,
                    created_before=before,
                ),
            )
            results = page.get("results") or []
            if total is None:
                total = int(page.get("count") or 0)
            if not results:
                break

            alphas = [Alpha.model_validate(raw) for raw in results]
            fresh: list[Alpha] = []
            for alpha in alphas:
                if alpha.id not in boundary and alpha.id not in window:
                    fresh.append(alpha)
                window.add(alpha.id)
            if fresh:
                await self.vault.save_alphas(fresh)
                imported += len(fresh)
            await self.tasks.update(
                task,
                progress=min(1.0, imported / total) if total else None,
                detail=f"Imported {saved + imported:,} of {saved + total:,} Alphas",
                alphas=saved + imported,
            )
            offset += len(results)
            if offset >= page["count"]:
                break
            limit = page["limit"]
            newest = newest or alphas[0].date_created
            oldest = alphas[-1].date_created
            if oldest is None:
                if offset > ALPHA_LIST_MAX_OFFSET:
                    raise RuntimeError(
                        "BRAIN omitted the creation date needed to continue syncing."
                    )
                continue
            bound = oldest.replace(microsecond=0) + timedelta(seconds=1)
            if bound.tzinfo is not None:
                bound = bound.astimezone(UTC).replace(tzinfo=None)
            if before is not None and bound >= before:
                if offset > ALPHA_LIST_MAX_OFFSET:
                    raise RuntimeError(
                        "Too many Alphas share the same creation second for BRAIN to list them all."
                    )
                continue
            if user_id and newest:
                await self.vault.save_cursor(user_id, since, bound, newest)
            if offset > ALPHA_LIST_MAX_OFFSET:
                before, offset = bound, 0
                limit = ALPHA_LIST_PAGE
                boundary, window = window, set()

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
