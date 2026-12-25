"""The BRAIN account: its stored credential, its session, and what the platform allows it.

The account's operators and settings schema are cached here too, because both depend on
the account's permissions.

The session cookie jar is persisted deliberately: signing in costs a proof-of-work solve
and counts against a lockout budget, so a backend restart must not trigger a new one.
"""

import asyncio
import json
from datetime import timedelta
from typing import TYPE_CHECKING, Any

import structlog
from sqlalchemy import select

from .brain.auth import Authenticator, SessionInfo
from .brain.connection import Link
from .brain.endpoints import SIMULATION_TYPES
from .brain.errors import BrainError
from .db.models import BrainSessionRow, Credential, MetadataCache, utcnow
from .sealing import SealError
from .tasks import spawn

if TYPE_CHECKING:
    from .brain.endpoints import BrainEndpoints
    from .db.sqlite import Database
    from .sealing import Sealer

log = structlog.get_logger(__name__)

PASSWORD_CONTEXT = "brain-password"  # noqa: S105 - sealing label, not a secret
COOKIE_CONTEXT = "brain-cookies"


class NoCredentialError(RuntimeError):
    """No BRAIN credential has been stored and none was supplied."""


class AuthService:
    """The app's view of "are we signed in to BRAIN?"."""

    def __init__(
        self,
        db: Database,
        sealer: Sealer,
        endpoints: BrainEndpoints,
        *,
        metadata: PlatformMetadata,
    ) -> None:
        self.db = db
        self.sealer = sealer
        self.endpoints = endpoints
        self.metadata = metadata
        self.auth = Authenticator(endpoints)
        self._session = SessionInfo.anonymous()
        self._user_profile: dict[str, Any] | None = None
        self._lock = asyncio.Lock()
        self._unverified: tuple[str, str] | None = None

    @property
    def session(self) -> SessionInfo:
        """Last known session state. Cheap; does not hit the network."""
        return self._session

    async def get_user_profile(self) -> dict[str, Any]:
        """Cached user profile from BRAIN /users/{userId}."""
        session = self._session
        if not session.authenticated or not session.user_id:
            return {}
        if self._user_profile is not None:
            return self._user_profile
        try:
            profile = await self.endpoints.get_user(session.user_id)
            if session is not self._session:
                return {}
            if profile:
                self._user_profile = profile
                first = str(profile.get("firstName") or "").strip()
                last = str(profile.get("lastName") or "").strip()
                full_name = profile.get("fullName") or (f"{first} {last}".strip() or None)
                if full_name:
                    self._session.full_name = full_name
            return profile
        except Exception as exc:  # noqa: BLE001
            log.warning("brain.user_profile.failed", error=str(exc))
            return {}

    async def store_credential(self, email: str, password: str) -> None:
        """Save (or replace) the BRAIN login, sealed at rest."""
        sealed = self.sealer.seal(password, context=PASSWORD_CONTEXT)
        async with self.db.session() as session:
            existing = await session.scalar(select(Credential).where(Credential.email == email))
            if existing is not None:
                existing.password_sealed = sealed
            else:
                session.add(Credential(email=email, password_sealed=sealed))
        log.info("credential.stored", email=_mask(email))

    async def get_credential(self) -> tuple[str, str] | None:
        """Return the stored ``(email, password)``, unsealed."""
        async with self.db.session() as session:
            credential = await _current_credential(session)
            if credential is None:
                return None
            password = self.sealer.open(credential.password_sealed, context=PASSWORD_CONTEXT)
            return credential.email, password

    async def stored_email(self) -> str | None:
        async with self.db.session() as session:
            credential = await _current_credential(session)
            return credential.email if credential else None

    async def can_sign_in_silently(self) -> bool:
        """Whether there is a stored login the app may use by itself."""
        async with self.db.session() as session:
            credential = await _current_credential(session)
            return credential is not None and credential.silent_off_at is None

    async def _silence(self) -> None:
        """Stop signing in with the stored login by itself, until the person signs in."""
        async with self.db.session() as session:
            credential = await _current_credential(session)
            if credential is not None:
                credential.silent_off_at = utcnow()

    async def restore(self) -> SessionInfo:
        """Reuse a cached cookie jar if it is still valid. Called at startup."""
        async with self._lock:
            if self._session.authenticated or self._session.inquiry:
                return self._session
            cookies = await self._load_cookies()
            restored = await self.auth.restore(cookies)
            self._session = restored or SessionInfo.anonymous()
            if self._session.authenticated:
                await self._save_cookies()
                self._warm_account()
            return self._session

    def _warm_account(self) -> None:
        spawn(self.get_user_profile(), name="account-profile")
        spawn(self._warm_operators(), name="account-operators")

    async def login(
        self, email: str | None = None, password: str | None = None, *, silent: bool = False
    ) -> SessionInfo:
        """Sign in, storing the credential if it was supplied here and accepted.

        ``silent`` is the app signing in by itself, which a refused login or Sign out turns
        off (:meth:`can_sign_in_silently`); checked here too, under the lock, so a Sign out
        that lands first wins.
        """
        async with self._lock:
            if silent and not await self.can_sign_in_silently():
                return self._session
            if self._session.inquiry:
                return self._session
            supplied = bool(email and password)
            if not supplied:
                credential = self._unverified or await self.get_credential()
                if credential is None:
                    raise NoCredentialError(
                        "No BRAIN credentials stored. Sign in with your BRAIN email and "
                        "password; they are sealed on this machine and never leave it."
                    )
                email, password = credential
            if email is None or password is None:
                raise NoCredentialError("Enter both your BRAIN email and password.")

            self._user_profile = None
            info = await self.auth.login(email, password)
            self._session = info
            if info.inquiry and supplied:
                self._unverified = (email, password)
            elif info.refused:
                self._unverified = None
                if not supplied:
                    await self._silence()
            if info.authenticated:
                if supplied or self._unverified is not None:
                    await self.store_credential(email, password)
                self._unverified = None
                await self._touch_last_login(email)
                await self._save_cookies()
                self._warm_account()
            return info

    async def verify(self, inquiry: str) -> SessionInfo:
        """Finish a sign-in BRAIN paused for an identity check, without asking again.

        Answering before the check is done is the normal case, not a failure: the session
        comes back unauthenticated and still carrying the inquiry, and the caller asks
        again. Nothing here is stored until BRAIN accepts it.
        """
        async with self._lock:
            link = self.endpoints.client.connection
            if link.inquiry and link.inquiry != self._session.inquiry:
                self._session = SessionInfo(
                    authenticated=False,
                    inquiry=link.inquiry,
                    verification_url=link.verification_url,
                    detail=link.detail,
                )
            current = self._session.inquiry
            if current is None and not self._session.authenticated:
                return SessionInfo(
                    authenticated=False,
                    verification_expired=True,
                    detail="This identity check is no longer available. Start a new one.",
                )
            if current != inquiry:
                return self._session
            info = await self.auth.verify(inquiry)
            if info is None:
                return self._session
            self._user_profile = None
            self._session = info
            if info.authenticated:
                if self._unverified is not None:
                    email, password = self._unverified
                    self._unverified = None
                    await self.store_credential(email, password)
                    await self._touch_last_login(email)
                await self._save_cookies()
                self._warm_account()
            return info

    async def status(self) -> SessionInfo:
        """The session as the platform sees it now; :attr:`session` is the cheap read."""
        async with self._lock:
            fresh = await self.auth.status()
            if fresh.authenticated and not fresh.full_name:
                fresh.full_name = self._session.full_name
            if not fresh.authenticated and not fresh.inquiry and self._session.inquiry:
                fresh.inquiry = self._session.inquiry
                fresh.verification_url = self._session.verification_url
                fresh.detail = fresh.detail or self._session.detail
                self.endpoints.client.connection.move(
                    Link.VERIFYING, fresh.detail, url=fresh.verification_url, inquiry=fresh.inquiry
                )
            self._session = fresh
            if self._session.authenticated:
                spawn(self.get_user_profile(), name="account-profile")
            return self._session

    async def logout(self) -> None:
        async with self._lock:
            self._user_profile = None
            await self._silence()
            await self.endpoints.logout()
            await self._clear_cookies()
            self._unverified = None
            self._session = SessionInfo.anonymous()
            log.info("brain.session.ended")

    async def _warm_operators(self) -> None:
        """Cache the account's own operator list once signed in.

        A failure is logged, never raised: signing in must not fail because Labs and
        validation could not read their operator list.
        """
        try:
            await self.metadata.refresh_operators()
        except Exception:
            log.warning("operators.refresh_failed", exc_info=True)

    async def _load_cookies(self) -> list[dict[str, Any]] | None:
        async with self.db.session() as session:
            credential = await _current_credential(session)
            if credential is None:
                return None
            row = await session.scalar(
                select(BrainSessionRow)
                .where(BrainSessionRow.credential_id == credential.id)
                .order_by(BrainSessionRow.updated_at.desc())
                .limit(1)
            )
            if row is None:
                return None
            try:
                return json.loads(self.sealer.open(row.cookies_sealed, context=COOKIE_CONTEXT))
            except SealError, ValueError:
                log.warning("session.cookies_unreadable")
                return None

    async def _save_cookies(self) -> None:
        cookies = self.endpoints.client.export_cookies()
        if not cookies:
            return
        sealed = self.sealer.seal(json.dumps(cookies), context=COOKIE_CONTEXT)

        async with self.db.session() as session:
            credential = await _current_credential(session)
            if credential is None:
                return
            row = await session.scalar(
                select(BrainSessionRow).where(BrainSessionRow.credential_id == credential.id)
            )
            if row is None:
                session.add(BrainSessionRow(credential_id=credential.id, cookies_sealed=sealed))
            else:
                row.cookies_sealed = sealed

    async def _clear_cookies(self) -> None:
        async with self.db.session() as session:
            for row in await session.scalars(select(BrainSessionRow)):
                await session.delete(row)

    async def _touch_last_login(self, email: str) -> None:
        async with self.db.session() as session:
            credential = await session.scalar(select(Credential).where(Credential.email == email))
            if credential is not None:
                credential.last_login_at = utcnow()
                credential.silent_off_at = None


SCHEMA_MAX_AGE = timedelta(hours=1)

SCHEMA_KEY = f"settings_schema:{'+'.join(SIMULATION_TYPES)}"


class PlatformMetadata:
    """The account's operators and BRAIN's settings schema, cached in SQLite."""

    def __init__(self, db: Database, endpoints: BrainEndpoints) -> None:
        self.db = db
        self.endpoints = endpoints

    async def refresh_metadata(self) -> dict[str, Any]:
        """Cache ``OPTIONS /simulations``: region / universe / neutralization and their
        interdependencies.

        Refreshed rather than hardcoded, because the set changes with new markets and with
        the account's permissions.
        """
        schema = await self.endpoints.settings_schema()
        await self._cache(SCHEMA_KEY, schema)
        return schema

    async def cached_settings_schema(self) -> dict[str, Any] | None:
        """The settings schema, re-read from BRAIN once the stored copy is an hour old.

        Refreshing only at sign-in left a restored session offering universes BRAIN had
        withdrawn. A failed refresh keeps the old copy, still right for almost every setting.
        A build that merges a different set of simulation types finds no copy at all, by
        :data:`SCHEMA_KEY`, and reads a fresh one.
        """
        async with self.db.session() as session:
            row = await session.get(MetadataCache, SCHEMA_KEY)
            cached, fetched = (row.value, row.fetched_at) if row else (None, None)
        if cached is not None and fetched is not None and utcnow() - fetched < SCHEMA_MAX_AGE:
            return cached
        try:
            return await self.refresh_metadata()
        except BrainError as exc:
            log.warning("metadata.schema_refresh_failed", error=exc.message)
            return cached

    async def refresh_operators(self) -> list[dict[str, Any]]:
        operators = await self.endpoints.list_operators()
        payload = [o.model_dump(by_alias=True) for o in operators]
        await self._cache("operators", {"items": payload})
        return payload

    async def cached_operators(self) -> list[dict[str, Any]] | None:
        cached = await self._read_cache("operators")
        return cached.get("items") if cached else None

    async def _cache(self, key: str, value: dict[str, Any]) -> None:
        async with self.db.session() as session:
            row = await session.get(MetadataCache, key)
            if row is None:
                session.add(MetadataCache(key=key, value=value))
            else:
                row.value = value
                row.fetched_at = utcnow()

    async def _read_cache(self, key: str) -> dict[str, Any] | None:
        async with self.db.session() as session:
            row = await session.get(MetadataCache, key)
            return row.value if row else None


async def _current_credential(session: Any) -> Credential | None:
    """The credential in use: the one that signed in most recently.

    Most-recent rather than oldest-first, so signing in with a different email is the
    account silent re-login and the cookie jar then use.
    """
    return await session.scalar(
        select(Credential)
        .order_by(Credential.last_login_at.desc().nulls_last(), Credential.id.desc())
        .limit(1)
    )


def _mask(email: str) -> str:
    """Never log a full address."""
    name, _, domain = email.partition("@")
    head = name[:2] if len(name) > 2 else name[:1]
    return f"{head}***@{domain}" if domain else f"{head}***"
