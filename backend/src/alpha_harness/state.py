"""Composition root.

One object owns every long-lived resource — both databases, the HTTP client, the
tracker, the sync engine — and wires them together. Routers reach it through a FastAPI
dependency, so nothing constructs its own connections and shutdown is deterministic.
"""

import asyncio
import contextlib
import time
from datetime import timedelta
from typing import TYPE_CHECKING

import structlog
from sqlalchemy import select

from . import preferences, updates
from .account import AuthService, PlatformMetadata
from .brain.client import BrainClient
from .brain.connection import Connection, Link
from .brain.endpoints import BrainEndpoints
from .brain.errors import BrainError, BrainTransportError
from .brain.platform import API_BASE, REGION_AGNOSTIC_REGION
from .catalog import search
from .catalog.queries import CatalogQueries
from .catalog.sync import STARTER, CatalogSync, offered_markets, serialise_run
from .config import Settings
from .db.duck import Catalog
from .db.models import SimStatus, SimulationRecord, utcnow
from .db.sqlite import Database, snapshot
from .engine.slots import BatchEngine
from .engine.tracker import SimulationTracker
from .labs.study import Optimizer
from .llm.chat import ChatService
from .llm.registry import ModelRegistry
from .llm.service import LLMService
from .realtime import (
    TOPIC_SESSION,
    TOPIC_SIMULATIONS,
    TOPIC_STUDIES,
    TOPIC_SYNC,
    TOPIC_TASKS,
    Hub,
)
from .sealing import Sealer
from .tasks import TaskRegistry, cancel_background, spawn
from .vault.autotag import AutoTagger
from .vault.backfill import Backfill
from .vault.store import AlphaVault

if TYPE_CHECKING:
    from .brain.auth import SessionInfo

log = structlog.get_logger(__name__)

RECAPTURE_WINDOW = timedelta(days=3)

STARTUP_RESTORE_SECONDS = 5.0
SESSION_CHECK_SECONDS = 60.0
SESSION_WATCH_SECONDS = 60.0
PROBE_FIRST_SECONDS, PROBE_MAX_SECONDS = 5.0, 60.0
LOGIN_RETRY_SECONDS = 3600.0


class AppState:
    """Everything the application needs, constructed once."""

    def __init__(self) -> None:
        self.settings = Settings()
        self.settings.ensure_data_dir()

        self.hub = Hub()
        self.tasks = TaskRegistry(
            on_change=lambda payload: self.hub.broadcast(TOPIC_TASKS, payload)
        )
        self.sealer = Sealer(self.settings.key_path)
        self.db = Database(self.settings.sqlite_path)
        self.catalog = Catalog(self.settings.duckdb_path)

        self.client = BrainClient(API_BASE)
        self.endpoints = BrainEndpoints(self.client)
        self.metadata = PlatformMetadata(self.db, self.endpoints)
        self.auth = AuthService(self.db, self.sealer, self.endpoints, metadata=self.metadata)

        self.alphas = AlphaVault(self.catalog)
        self.backfill = Backfill(
            self.alphas,
            self.endpoints,
            self.tasks,
            on_stored=lambda payload: self.hub.broadcast(TOPIC_SIMULATIONS, payload, replay=False),
        )
        self.autotag = AutoTagger(self.db, self.alphas, self.endpoints)
        self.tracker = SimulationTracker(
            self.db,
            self.endpoints,
            on_change=lambda payload: self.hub.broadcast(TOPIC_SIMULATIONS, payload),
            on_unauthorized=self.renew_session,
            on_alpha=self.alpha_landed,
        )
        self.engine = BatchEngine(
            self.db, self.endpoints, self.tracker, on_unauthorized=self.renew_session
        )
        self.sync = CatalogSync(
            self.db,
            self.catalog,
            self.endpoints,
            tasks=self.tasks,
            on_progress=lambda payload: self.hub.broadcast(TOPIC_SYNC, payload),
        )
        self.queries = CatalogQueries(self.catalog)

        self.models = ModelRegistry(self.db)
        self.llm = LLMService(self.db, self.sealer, self.models)
        self.chat = ChatService(self.db, self.llm, self.queries)
        self.optimizer = Optimizer(
            self.db,
            self.engine,
            self.endpoints,
            self.metadata,
            on_change=lambda payload: self.hub.broadcast(TOPIC_STUDIES, payload),
            alphas=self.alphas,
            backfill=self.backfill,
        )
        self.optimizer.llm = self.llm

        self._renew_lock = asyncio.Lock()
        self._first_sync_lock = asyncio.Lock()
        self._last_session_check = float("-inf")
        self._last_login_attempt = float("-inf")
        self._restore_pending = False

    async def startup(self) -> None:
        await self.catalog.open()
        await asyncio.to_thread(snapshot, self.settings.sqlite_path, updates.current())
        await self.db.create_all()
        preferences.apply(self, await preferences.load(self.db))
        await self.models.load()
        if not await search.ready(self.catalog):
            spawn(search.build(self.catalog), name="catalog-fts-index")
        spawn(self.alphas.rebuild_after_cost_sharpe(), name="vault-after-cost-sharpe")

        try:
            async with asyncio.timeout(STARTUP_RESTORE_SECONDS):
                session = await self.auth.restore()
            if session.authenticated:
                log.info("startup.session_restored", user_id=session.user_id)
                self.engine.configure_from_permissions(session.permissions)
        except TimeoutError:
            log.warning("startup.session_restore_deferred")
            self._restore_pending = True
            self.client.connection.move(
                Link.OFFLINE, "Waiting for BRAIN to confirm the saved session."
            )
        except Exception:
            log.warning("startup.session_restore_failed", exc_info=True)
            self._restore_pending = True

        await self.tracker.reconcile()

        try:
            await self.sync.reset_interrupted()
            await self._replay_last_sync()
        except Exception:
            log.warning("startup.sync_reset_failed", exc_info=True)
        if self.auth.session.authenticated:
            spawn(self.first_sync(), name="catalog-first-sync")

        spawn(self._recapture(), name="vault-recapture")

        await self.tracker.start()
        await self.optimizer.start()
        await self.engine.start()
        self._session_watch = asyncio.create_task(self._watch_session(), name="session-watch")
        log.info("startup.complete", data_dir=str(self.settings.data_dir))

    async def _replay_last_sync(self) -> None:
        """Seed the sync topic with the last finished run, so its figures survive a restart.

        The hub replays one message per topic to a client on connect, and that snapshot only
        ever held runs this process saw.
        """
        runs = await self.sync.runs(limit=1)
        if runs and runs[0].finished_at is not None:
            await self.hub.broadcast(TOPIC_SYNC, serialise_run(runs[0]))

    async def _recapture(self) -> None:
        """Hand the tracker every recently finished Alpha the vault never stored.

        Captures are fire and forget, held only in memory. The upserts make a repeat harmless.
        """
        since = utcnow() - RECAPTURE_WINDOW
        async with self.db.session() as session:
            ids = (
                await session.scalars(
                    select(SimulationRecord.alpha_id).where(
                        SimulationRecord.status.in_([SimStatus.COMPLETE, SimStatus.WARNING]),
                        SimulationRecord.alpha_id.is_not(None),
                        SimulationRecord.finished_at >= since,
                    )
                )
            ).all()
        wanted = list(dict.fromkeys(str(a) for a in ids if a))
        stored = await self.alphas.by_ids(wanted)
        missing = [a for a in wanted if a not in stored]
        if missing:
            log.warning("startup.recapture", count=len(missing))
        for alpha_id in missing:
            self.tracker.alpha_landed(alpha_id)

    async def _watch_session(self) -> None:
        """Renew the BRAIN session shortly before it expires, so running work keeps going, read
        the saved one again while startup could not, and bring a closed connection back
        (:mod:`.brain.connection`): background work stands down until this probe reopens it."""
        backoff = PROBE_FIRST_SECONDS
        while True:
            link = self.client.connection
            await asyncio.sleep(SESSION_WATCH_SECONDS if link.open else backoff)
            try:
                if not link.open:
                    await self._probe(link)
                    backoff = (
                        PROBE_FIRST_SECONDS if link.open else min(backoff * 2, PROBE_MAX_SECONDS)
                    )
                    continue
                backoff = PROBE_FIRST_SECONDS
                session = self.auth.session
                left = session.expires_in_seconds
                if session.authenticated:
                    self._restore_pending = False
                    if left is not None and left <= 600:
                        await self.renew_session(expiring=True)
                elif self._restore_pending and not session.inquiry:
                    restored = await self.auth.restore()
                    self._restore_pending = False
                    if restored.authenticated:
                        self.engine.configure_from_permissions(restored.permissions)
                        await self.hub.broadcast(TOPIC_SESSION, restored.to_dict())
                        spawn(self.first_sync(), name="catalog-first-sync")
            except BrainError as exc:
                log.info("session.watch_unreachable", error=str(exc))
            except Exception:
                log.exception("session.watch_failed")

    async def _probe(self, link: Connection) -> None:
        """One try at reopening the connection, by what closed it. Every answer moves the state
        itself (``BrainClient._judge``); an expired identity check waits for the person, since a
        new one spends BRAIN's lockout budget."""
        if link.state == Link.OFFLINE:
            info = await self.auth.status()
            if info.authenticated:
                self.engine.configure_from_permissions(info.permissions)
                if self._restore_pending:
                    self._restore_pending = False
                    spawn(self.first_sync(), name="catalog-first-sync")
            if info.authenticated or info.inquiry:
                await self.hub.broadcast(TOPIC_SESSION, info.to_dict())
        elif link.state == Link.SIGNED_OUT:
            await self.renew_session()
        elif link.state == Link.VERIFYING and link.inquiry:
            await self.verify_identity(link.inquiry)

    async def verify_identity(self, inquiry: str) -> SessionInfo:
        """Settle a check once, even when several tabs and the session watcher poll together."""
        async with self._renew_lock:
            before = self.auth.session
            info = await self.auth.verify(inquiry)
            if info is not before and info.inquiry != inquiry:
                await self.announce_session(info)
            return info

    async def announce_session(self, info: SessionInfo) -> None:
        if info.authenticated:
            self.engine.configure_from_permissions(info.permissions)
            spawn(self._refresh_account(), name="account-metadata")
        await self.hub.broadcast(TOPIC_SESSION, info.to_dict())

    async def _refresh_account(self) -> None:
        try:
            await self.metadata.refresh_metadata()
        except Exception:
            log.warning("auth.metadata_refresh_failed", exc_info=True)
        await self.first_sync()

    async def first_sync(self) -> None:
        """After a sign-in or a restored session, download an empty catalog by itself, the
        starter market first, so the Dashboard's first step needs no trip to Sync. Spawned, so
        it never holds up a sign-in, and as background work it stands down while BRAIN cannot
        be asked; a sync that fails says why on the Sync screen, like one started there."""
        async with self._first_sync_lock:
            if not await self.sync.first_wanted():
                return
            schema = (
                await self.metadata.cached_settings_schema()
                or await self.metadata.refresh_metadata()
            )
            targets = [t for t in offered_markets(schema) if t.region != REGION_AGNOSTIC_REGION]
            if targets:
                log.info("sync.first_started", markets=len(targets))
                await self.sync.start_all(targets, first=STARTER)

    async def alpha_landed(self, alpha_id: str) -> None:
        """Store an Alpha a simulation made, then tag it on BRAIN if Settings asks to."""
        await self.backfill.capture(alpha_id)
        await self.autotag.landed(alpha_id)

    async def renew_session(self, *, expiring: bool = False) -> bool:
        """Whether BRAIN will take requests now, signing in again if it will not.

        Called on every 401, so it is guarded four ways: one renewal at a time, the
        platform asked at most once a minute, one silent sign-in per hour, and none at all
        once BRAIN refused the stored login or the person signed out — each failed sign-in
        spends BRAIN's lockout budget.
        """
        async with self._renew_lock:
            now = time.monotonic()
            if not expiring:
                if now - self._last_session_check < SESSION_CHECK_SECONDS:
                    return False
                self._last_session_check = now
                try:
                    if (await self.auth.status()).authenticated:
                        return True
                except Exception:
                    log.warning("session.check_failed", exc_info=True)
                    return False
            if now - self._last_login_attempt < LOGIN_RETRY_SECONDS:
                return False
            if self.auth.session.inquiry:
                return False
            if not await self.auth.can_sign_in_silently():
                return False
            previous, self._last_login_attempt = self._last_login_attempt, now
            try:
                info = await self.auth.login(silent=True)
                if info.authenticated:
                    self._last_login_attempt = float("-inf")
                    self.engine.configure_from_permissions(info.permissions)
                await self.hub.broadcast(TOPIC_SESSION, info.to_dict())
                return info.authenticated
            except BrainTransportError as exc:
                if not exc.maybe_delivered:
                    self._last_login_attempt = previous
                log.warning("session.renew_unreachable", exc_info=True)
                return False
            except Exception:
                log.warning("session.renew_failed", exc_info=True)
                return False

    async def shutdown(self) -> None:
        watch = getattr(self, "_session_watch", None)
        if watch is not None:
            watch.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await watch
        await self.optimizer.stop()
        await self.engine.stop()
        await self.tracker.stop()
        await cancel_background()
        await self.backfill.stop()
        await self.sync.shutdown()
        await self.client.aclose()
        await self.llm.aclose()
        await self.catalog.close()
        await self.db.dispose()
        log.info("shutdown.complete")
