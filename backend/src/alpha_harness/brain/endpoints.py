"""Typed wrappers over the BRAIN endpoint surface.

One place that knows which endpoint needs which ``Accept`` version and which ones are
asynchronous jobs.

Structured platform entities come back as Pydantic models. Two kinds of response stay raw
dicts: bulk reads where validating every row costs too much (``list_data_fields_all``), and
open-ended or undocumented blobs the callers read selectively.
"""

from typing import TYPE_CHECKING, Any
from urllib.parse import quote, urlencode

import structlog

from .altcha import Challenge
from .client import DEFAULT_VERSION
from .errors import (
    BrainError,
    BrainNotFound,
    BrainServiceUnavailable,
    BrainVerificationRequired,
)
from .platform import ALL_FIELDS_CEILING, ALL_FIELDS_PAGE
from .schemas import (
    BULK_FIELDS,
    BULK_FIELDS_ENVELOPE,
    Alpha,
    AuthState,
    BulkField,
    DataSet,
    Operator,
    RecordSet,
    SimulationRequest,
)

if TYPE_CHECKING:
    from .client import BrainClient, BrainResponse
    from .filters import AlphaQuery

log = structlog.get_logger(__name__)

V_SETTINGS_SCHEMA = "4.0"
V_FIELDS_ALL = "3.0"
V_ALPHA_LIST = "4.0"
V_ALPHA_SUMMARY = "4.0"
V_BASE_PAYMENT = "3.0"

SUBMISSIONS_PATH = "/users/self/activities/submissions"

SIMULATION_TYPES = ("REGULAR", "REGION_AGNOSTIC")


def _fold(base: dict[str, Any], overrides: dict[str, Any]) -> dict[str, Any]:
    """Merge one simulation type's settings tree into the schema built so far.

    A setting the base has not seen is taken whole; one it has keeps its own description and
    gains the other's choices.
    """
    merged = dict(base)
    for name, node in overrides.items():
        held = merged.get(name)
        if not isinstance(held, dict) or not isinstance(node, dict):
            merged[name] = node
            continue
        merged[name] = held | {"choices": _union(held.get("choices"), node.get("choices"))}
    return merged


def _union(held: Any, other: Any) -> Any:
    """Combine two ``choices`` trees, which are dependency maps ending in lists.

    Dependency maps merge key by key, so a type that only offers region ``ALL`` adds that one
    branch and leaves every other region's universes alone.
    """
    if isinstance(held, dict) and isinstance(other, dict):
        return {k: _union(held.get(k), other.get(k)) for k in {**held, **other}}
    if isinstance(held, list) and isinstance(other, list):
        by_value = {c.get("value") if isinstance(c, dict) else c: c for c in held}
        extra = [c for c in other if (c.get("value") if isinstance(c, dict) else c) not in by_value]
        return [*held, *extra]
    return other if held is None else held


class BrainEndpoints:
    """The BRAIN API, typed."""

    def __init__(self, client: BrainClient) -> None:
        self.client = client

    async def get_captcha(self) -> Challenge:
        """Fetch an ALTCHA proof-of-work challenge."""
        r = await self.client.request("GET", "/captcha")
        if not isinstance(r.body, dict):
            raise ValueError(f"Unexpected captcha payload: {r.body!r}")
        return Challenge.from_payload(r.body)

    async def authenticate(self, email: str, password: str, *, captcha: str) -> AuthState:
        """Exchange Basic auth plus the solved captcha for a session cookie."""
        r = await self.client.request(
            "POST",
            "/authentication",
            json_body={"captcha": captcha},
            auth=(email, password),
        )
        return AuthState.model_validate(r.body or {})

    async def get_auth(self) -> AuthState | None:
        """Cheapest liveness check. ``None`` means no active session."""
        r = await self.client.request("GET", "/authentication", raise_for_status=False)
        if r.status == 401:
            error = self.client.to_error("GET", "/authentication", r)
            if isinstance(error, BrainVerificationRequired):
                raise error
            return None
        if r.status == 204:
            return None
        if r.status == 429 or r.status >= 500:
            raise self.client.to_error("GET", "/authentication", r)
        if r.status >= 400 or not isinstance(r.body, dict):
            return None
        return AuthState.model_validate(r.body)

    async def logout(self) -> None:
        """End the session on BRAIN when it can be reached, and here whether or not."""
        try:
            await self.client.request("DELETE", "/authentication", raise_for_status=False)
        except BrainError as exc:
            log.info("brain.logout_unsent", error=str(exc))
        finally:
            self.client.clear_cookies()

    async def get_user(self, user_id: str) -> dict[str, Any]:
        """Fetch user profile details from /users/{user_id}."""
        r = await self.client.request("GET", f"/users/{user_id}", raise_for_status=False)
        if r.status >= 400 or not isinstance(r.body, dict):
            return {}
        return r.body

    async def settings_schema(self) -> dict[str, Any]:
        """``OPTIONS /simulations`` at 4.0, resolved for the types this application sends.

        ``actions.POST.settings.children`` is the common tree; each type's
        ``settings.children`` overrides it, and region, universe, delay and neutralization
        live only there.

        The region-agnostic tree is folded into the same schema rather than kept apart:
        ``universe``, ``delay`` and ``neutralization`` are keyed *by region*, so it only adds
        an ``ALL`` branch to each, and region ``ALL`` then reads like any other market to
        every form, lab and validator downstream.
        """
        r = await self.client.request("OPTIONS", "/simulations", version=V_SETTINGS_SCHEMA)
        body = r.body if isinstance(r.body, dict) else {}
        post = body.get("actions", {}).get("POST", {})
        common = post.get("settings", {}).get("children", {})
        merged: dict[str, Any] = dict(common) if isinstance(common, dict) else {}
        by_type = {
            choice.get("value"): (choice.get("settings") or {}).get("children")
            for choice in post.get("type", {}).get("choices") or []
            if isinstance(choice, dict)
        }
        for name in SIMULATION_TYPES:
            overrides = by_type.get(name)
            if isinstance(overrides, dict):
                merged = _fold(merged, overrides)
        return merged

    async def list_operators(self) -> list[Operator]:
        """Every operator with signature and category — the language reference."""
        r = await self.client.request("GET", "/operators")
        raw = r.body if isinstance(r.body, list) else []
        return [Operator.model_validate(o) for o in raw]

    async def create_simulation(
        self, payload: SimulationRequest | list[SimulationRequest]
    ) -> BrainResponse:
        """Start a simulation. Returns the raw response — the caller needs ``Location``.

        A ``201`` carries the simulation id **only** in the ``Location`` header, and for a
        multi-simulation that is the *parent* id, the only handle that can cancel the
        batch — so persist it before doing anything else. Parsing is left to
        :mod:`alpha_harness.engine.tracker`, which owns the ordering that keeps cancellation
        safe.
        """
        if isinstance(payload, list):
            body: Any = [p.to_wire() for p in payload]
        else:
            body = payload.to_wire()
        r = await self.client.request("POST", "/simulations", json_body=body)
        if r.status != 201:
            raise BrainServiceUnavailable(f"POST /simulations answered {r.status}", status=r.status)
        return r

    async def read_simulation(self, simulation_id: str) -> BrainResponse:
        """One raw status read, errors included: the tracker decides what each one means."""
        return await self.client.request(
            "GET", f"/simulations/{simulation_id}", raise_for_status=False
        )

    async def cancel_simulation(self, simulation_id: str) -> bool:
        """Cancel a queued or running simulation.

        Returns ``False`` if the platform no longer knows the id, or refused because it
        already finished: that refusal is a ``200`` whose body is a list of messages
        (``["Can not delete complete simulations"]``), not an error status.
        """
        r = await self.client.request(
            "DELETE", f"/simulations/{simulation_id}", raise_for_status=False
        )
        return r.status < 400 and not (isinstance(r.body, list) and r.body)

    async def get_alpha(self, alpha_id: str) -> Alpha:
        r = await self.client.request("GET", f"/alphas/{alpha_id}")
        return Alpha.model_validate(r.body or {"id": alpha_id})

    async def get_recordset(self, alpha_id: str, name: str) -> RecordSet:
        """Fetch a time series. Asynchronous — goes through the Retry-After protocol."""
        r = await self.client.poll(f"/alphas/{alpha_id}/recordsets/{name}")
        return RecordSet.model_validate(r.body or {})

    async def check_alpha(self, alpha_id: str) -> dict[str, Any]:
        """Re-run submission checks without submitting. Asynchronous."""
        r = await self.client.poll(f"/alphas/{alpha_id}/check")
        return r.body if isinstance(r.body, dict) else {}

    async def correlations(self, alpha_id: str, kind: str = "self") -> dict[str, Any]:
        """``self`` or ``prod`` correlation. Asynchronous.

        ``power-pool`` is undocumented but works.
        """
        r = await self.client.poll(f"/alphas/{alpha_id}/correlations/{kind}")
        return r.body if isinstance(r.body, dict) else {}

    async def alpha_body(self, alpha_id: str, *, patience: float | None = None) -> dict[str, Any]:
        """``GET /alphas/{id}`` exactly as sent: the page reads blocks the model leaves out
        (``is.investabilityConstrained``, ``classifications``)."""
        r = await self.client.request("GET", f"/alphas/{alpha_id}", patience=patience)
        return r.body if isinstance(r.body, dict) else {}

    async def recordset_body(
        self, alpha_id: str, name: str, *, patience: float | None = None
    ) -> dict[str, Any]:
        r = await self.client.poll(f"/alphas/{alpha_id}/recordsets/{name}", patience=patience)
        return r.body if isinstance(r.body, dict) else {}

    async def before_and_after(self, alpha_id: str) -> dict[str, Any]:
        """The pool's stats before and after adding this Alpha.

        Asynchronous: answers with ``Retry-After`` first.
        """
        r = await self.client.poll(f"/users/self/alphas/{alpha_id}/before-and-after-performance")
        return r.body if isinstance(r.body, dict) else {}

    async def update_alpha(self, alpha_id: str, properties: dict[str, Any]) -> dict[str, Any]:
        """``PATCH /alphas/{id}``: name, category, color, tags, descriptions. Never submits."""
        r = await self.client.request("PATCH", f"/alphas/{alpha_id}", json_body=properties)
        return r.body if isinstance(r.body, dict) else {}

    async def start_submission(self, alpha_id: str) -> None:
        """Submit an Alpha. Irreversible, so it is sent once and never retried."""
        await self.client.request("POST", f"/alphas/{alpha_id}/submit")

    async def submission(self, alpha_id: str) -> dict[str, Any]:
        """Wait for a started submission to settle, and return the checks BRAIN sent, if any.

        Neither answer proves it went in: BRAIN ends a successful one with a 404 or with a 200
        carrying the checks, so the caller reads the Alpha's status.
        """
        try:
            r = await self.client.poll(f"/alphas/{alpha_id}/submit")
        except BrainNotFound:
            return {}
        return r.body if isinstance(r.body, dict) else {}

    async def list_alphas(
        self, query: AlphaQuery, *, read_timeout: float | None = None
    ) -> dict[str, Any]:
        """One page of your alphas, with the total match count."""
        r = await self.client.request(
            "GET", query.path(), version=V_ALPHA_LIST, read_timeout=read_timeout
        )
        body = r.body if isinstance(r.body, dict) else {}
        count = body.get("count")
        if not isinstance(body.get("results"), list) or not isinstance(count, int) or count < 0:
            raise BrainServiceUnavailable("BRAIN did not return the requested Alpha list.")
        return {
            "count": count,
            "results": body["results"],
            "limit": query.limit,
            "offset": query.offset,
        }

    async def alphas_summary(self) -> dict[str, Any]:
        """Aggregate counts: ``{unsubmitted, active, decommissioned}``."""
        r = await self.client.request("GET", "/users/self/alphas/summary", version=V_ALPHA_SUMMARY)
        return r.body if isinstance(r.body, dict) else {}

    async def competitions(self) -> list[dict[str, Any]]:
        """Every competition, past and ongoing, with this account's ``status`` in each."""
        r = await self.client.request("GET", "/competitions")
        body = r.body if isinstance(r.body, dict) else {}
        return list(body.get("results") or [])

    async def competition(self, competition_id: str) -> dict[str, Any]:
        """One competition. Only this carries the account's ``leaderboard`` standing."""
        r = await self.client.request("GET", f"/competitions/{competition_id}")
        return r.body if isinstance(r.body, dict) else {}

    async def spc_submissions(self, limit: int, offset: int) -> dict[str, Any]:
        """This account's Systematic Predictions Challenge prompts, with BRAIN's status for each."""
        r = await self.client.request(
            "GET", "/competitions/spc/submissions", params={"limit": limit, "offset": offset}
        )
        if isinstance(r.body, list):
            return {"results": r.body}
        return r.body if isinstance(r.body, dict) else {}

    async def submit_spc(self, body: dict[str, Any]) -> dict[str, Any]:
        """Enter one SPC prompt. BRAIN cannot edit its text afterwards."""
        r = await self.client.request("POST", "/competitions/spc/submissions", json_body=body)
        return r.body if isinstance(r.body, dict) else {}

    async def set_spc_weight(self, submission_id: str, weight: float) -> dict[str, Any]:
        """Change one SPC prompt's weight; BRAIN applies it from the prompt's next cycle."""
        r = await self.client.request(
            "PATCH", f"/competitions/spc/submissions/{submission_id}", json_body={"weight": weight}
        )
        return r.body if isinstance(r.body, dict) else {}

    ALL_FIELDS_TIMEOUT = 120.0

    async def list_data_fields_all(self, **params: Any) -> list[BulkField]:
        """Every field in one scope, in one request.

        Needs all four scope parameters and ``version=3.0``.
        The body is taken as bytes and decoded by msgspec: a market is ~40 MB, and the
        standard library's parser spent that on the event loop.
        """
        r = await self.client.request_retrying(
            "GET",
            "/data-fields",
            version=V_FIELDS_ALL,
            params=params,
            raw=True,
            read_timeout=self.ALL_FIELDS_TIMEOUT,
        )
        if not isinstance(r.body, bytes):
            return []
        if r.body[:64].lstrip().startswith(b"{"):
            return BULK_FIELDS_ENVELOPE.decode(r.body).results
        return BULK_FIELDS.decode(r.body)

    async def list_data_fields_paged(self, dataset_id: str, **params: Any) -> list[BulkField]:
        """Every field of one dataset in one scope, fifty at a time.

        Region ``ALL`` answers an unlimited read with an empty list (it once refused it with
        ``400 ["Invalid query"]``) and caps its flat listing at 10,000, well below what it holds,
        so the only complete route is one dataset at a time.
        Every other region is served whole by :meth:`list_data_fields_all`.
        """
        out: list[BulkField] = []
        offset = 0
        while offset < ALL_FIELDS_CEILING:
            r = await self.client.request_retrying(
                "GET",
                "/data-fields",
                version=V_FIELDS_ALL,
                params={
                    **params,
                    "dataset.id": dataset_id,
                    "limit": ALL_FIELDS_PAGE,
                    "offset": offset,
                },
                raw=True,
            )
            if not isinstance(r.body, bytes):
                break
            page = BULK_FIELDS_ENVELOPE.decode(r.body).results
            out.extend(page)
            if len(page) < ALL_FIELDS_PAGE:
                return out
            offset += ALL_FIELDS_PAGE
        raise BrainError(
            f"{dataset_id} has more than {ALL_FIELDS_CEILING:,} fields, which is as far "
            "as BRAIN will page this market."
        )

    async def pyramid_multipliers(self) -> list[dict[str, Any]]:
        """``{category, region, delay, multiplier}`` for every pyramid on this account.

        The response shape is undocumented: ``{pyramids: [...]}``.
        """
        r = await self.client.request_retrying("GET", "/users/self/activities/pyramid-multipliers")
        items = r.body.get("pyramids") if isinstance(r.body, dict) else None
        return items if isinstance(items, list) else []

    async def pyramid_alphas(
        self, start_date: str | None = None, end_date: str | None = None
    ) -> list[dict[str, Any]]:
        """``{category, region, delay, alphaCount}`` submitted between two ISO dates, or ever
        without them."""
        dates = {"startDate": start_date, "endDate": end_date}
        r = await self.client.request_retrying(
            "GET",
            "/users/self/activities/pyramid-alphas",
            params={k: v for k, v in dates.items() if v is not None},
        )
        items = r.body.get("pyramids") if isinstance(r.body, dict) else None
        return items if isinstance(items, list) else []

    async def consultant(self) -> dict[str, Any]:
        """BRAIN's own ``/users/self/consultant``: the value factor and the day's Osmosis rank."""
        body = (await self.client.request_retrying("GET", "/users/self/consultant")).body
        return body if isinstance(body, dict) else {}

    async def consultant_summary(self) -> dict[str, Any]:
        """The Genius page's figures by quarter, plus the Osmosis points allocated per market."""
        body = (await self.client.request_retrying("GET", "/users/self/consultant/summary")).body
        return body if isinstance(body, dict) else {}

    async def messages(self, kind: str, limit: int, offset: int) -> dict[str, Any]:
        """One page of ``NOTIFICATION`` or ``ANNOUNCEMENT`` messages, newest first, their
        bodies in HTML: ``{count, results}``."""
        r = await self.client.request_retrying(
            "GET",
            "/users/self/messages",
            params={"type": kind, "order": "-dateCreated", "limit": limit, "offset": offset},
        )
        return r.body if isinstance(r.body, dict) else {}

    #: A board answers in a second or two, or hangs.
    BOARD_TIMEOUT = 12.0

    async def board_fields(self, path: str, params: dict[str, Any]) -> dict[str, dict[str, Any]]:
        """What a leaderboard offers: each column's label, type and choices, and
        under ``aggregate`` the columns and filters of each grouping."""
        r = await self.client.request(
            "OPTIONS", path, params=params, read_timeout=self.BOARD_TIMEOUT
        )
        body = r.body if isinstance(r.body, dict) else {}
        return (body.get("actions") or {}).get("GET") or {}

    async def board_rows(
        self, path: str, params: dict[str, Any], containing: dict[str, str] | None = None
    ) -> dict[str, Any]:
        """One page of a leaderboard: ``{count, results}``.

        ``containing`` is BRAIN's ``column~text``, which has no ``=`` and so cannot go through
        ``params``.
        """
        query = [urlencode({k: v for k, v in params.items() if v is not None}, quote_via=quote)]
        query += [f"{column}~{quote(text, safe='')}" for column, text in (containing or {}).items()]
        r = await self.client.request(
            "GET", f"{path}?{'&'.join(query)}", read_timeout=self.BOARD_TIMEOUT
        )
        return r.body if isinstance(r.body, dict) else {}

    async def streak(self) -> dict[str, Any]:
        """The simulation streak, its last days and this quarter's streak freeze."""
        body = (await self.client.request_retrying("GET", "/users/self/streak")).body
        return body if isinstance(body, dict) else {}

    async def activity(self, name: str) -> dict[str, Any]:
        """One daily record from the Performance page: totals by period, and dated rows laid
        out by the ``schema`` beside them."""
        version = V_BASE_PAYMENT if name == "base-payment" else DEFAULT_VERSION
        r = await self.client.request_retrying(
            "GET", f"/users/self/activities/{name}", version=version
        )
        return r.body if isinstance(r.body, dict) else {}

    async def alpha_distribution(self) -> dict[str, Any]:
        """Active Alphas by region, delay and data category: ``{count, alphas}``.

        A row with no category is its delay's total, and one with no delay its region's.
        """
        r = await self.client.request_retrying(
            "GET",
            "/users/self/activities/diversity",
            params={"grouping": "region,delay,dataCategory"},
        )
        return r.body if isinstance(r.body, dict) else {}

    async def quarters(self) -> list[dict[str, str]]:
        """``{name, startDate, endDate}`` for each quarter BRAIN's Genius page offers, newest
        first. ``name`` reads ``2026-Q4``; both dates are inclusive."""
        body = (await self.client.request_retrying("GET", "/users/self/consultant/summary")).body
        performance = (body or {}).get("performance") or {}
        listed = [performance.get("currentQuarter")] + [
            h.get("quarter") for h in performance.get("history") or []
        ]
        unique = {q["name"]: q for q in listed if isinstance(q, dict) and q.get("name")}
        return sorted(unique.values(), key=lambda q: q.get("startDate") or "", reverse=True)

    async def pyramids_completed(self) -> int | None:
        """The quarter's completed pyramids as BRAIN's Genius page counts them, if it says."""
        body = (await self.client.request_retrying("GET", "/users/self/consultant/summary")).body
        count = (((body or {}).get("performance") or {}).get("current") or {}).get("pyramidCount")
        return count if isinstance(count, int) and not isinstance(count, bool) else None

    ALL_SETS_TIMEOUT = 45.0

    async def submission_activity(self) -> list[tuple[str, int]]:
        """Alphas submitted per day, as ``(date, count)`` oldest first.

        BRAIN's own schema titles this "Submitted Alphas". The envelope's ``current`` window
        is two months rather than a quarter, so the dated rows are what a quarterly figure
        has to be built from.
        """
        body = (await self.client.request_retrying("GET", SUBMISSIONS_PATH)).body
        rows = ((body or {}).get("records") or {}).get("records") or []
        return [
            (str(r[0]), int(r[1]))
            for r in rows
            if isinstance(r, list) and len(r) >= 2 and str(r[1]).lstrip("-").isdigit()
        ]

    async def list_data_sets_all(self, **params: Any) -> list[DataSet]:
        """Every dataset matching a scope, however partial that scope is.

        Naming only the region answers for its whole column of markets, which is how a sync
        reads them; all four parameters answer for one market. Omitting ``limit`` returns the
        whole list rather than a page; a ``limit`` above the platform's page cap is refused
        outright. The envelope's ``count`` is checked, so a truncated response fails here
        instead of quietly shrinking the catalog.
        """
        r = await self.client.request_retrying(
            "GET",
            "/data-sets",
            params=params,
            read_timeout=self.ALL_SETS_TIMEOUT,
        )
        body = r.body
        rows = body if isinstance(body, list) else (body or {}).get("results", [])
        if not isinstance(rows, list):
            return []
        total = body.get("count") if isinstance(body, dict) else None
        if isinstance(total, int) and len(rows) < total:
            raise BrainError(f"/data-sets returned {len(rows)} of {total} datasets")
        return [DataSet.model_validate(item) for item in rows]
