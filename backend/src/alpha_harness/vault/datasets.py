"""Datasets referenced by stored Fast Expressions, resolved in each Alpha's market."""

import asyncio
from datetime import datetime  # noqa: TC003
from typing import TYPE_CHECKING, Any

from ..brain.platform import INSTRUMENT_TYPE
from ..labs.fastexpr import ParseError, data_fields, parse
from ..schemas import Out
from .yields import SUBMITTED

if TYPE_CHECKING:
    from ..db.duck import Catalog

INDEX_BATCH = 20_000
ELIGIBLE = """
    a.date_created IS NOT NULL AND coalesce(a.sim_type, 'REGULAR') IN ('REGULAR', 'RA_CHILD')
    AND coalesce(a.language, 'FASTEXPR') = 'FASTEXPR'
"""

REFERENCES = f"""
    SELECT a.alpha_id, a.date_created, {SUBMITTED} AS submitted,
           coalesce(a.instrument_type, 'EQUITY') AS instrument_type, a.region, a.delay, a.universe,
           unnest(CASE WHEN len(e.field_ids) > 0 THEN e.field_ids ELSE [NULL] END) AS field_id
    FROM alpha a LEFT JOIN expression_fields e ON e.expression = a.expression
    WHERE {ELIGIBLE}
"""  # noqa: S608

RESOLVED = """
    field_map AS (
        SELECT instrument_type, region, delay, universe, field_id, min(dataset_id) AS dataset_id
        FROM data_field
        WHERE dataset_id IS NOT NULL AND dataset_id <> ''
          AND field_id IN (SELECT field_id FROM refs)
        GROUP BY ALL HAVING count(DISTINCT dataset_id) = 1
    ),
    resolved AS (
        SELECT r.*, m.dataset_id, d.name
        FROM refs r
        LEFT JOIN field_map m USING (instrument_type, region, delay, universe, field_id)
        LEFT JOIN data_set d USING (instrument_type, region, delay, universe, dataset_id)
    )
"""


class DatasetSource(Out):
    dataset_id: str | None
    name: str | None
    fields: list[str]


class DatasetUse(Out):
    dataset_id: str
    name: str | None
    alphas: int
    submitted: int
    fields: int
    last_used: datetime


class DatasetUsage(Out):
    remaining: int
    unmatched: int
    datasets: list[DatasetUse]


class DatasetAlpha(Out):
    alpha_id: str
    region: str | None
    delay: int | None
    universe: str | None
    submitted: bool
    date_created: datetime
    fields: list[str]


def _fields(expression: str) -> list[str] | None:
    try:
        return data_fields(parse(expression))
    except ParseError, RecursionError:
        return None


def _index(rows: list[dict[str, Any]]) -> list[tuple[str, list[str] | None]]:
    return [(row["expression"], _fields(row["expression"])) for row in rows]


class DatasetTracker:
    def __init__(self, catalog: Catalog) -> None:
        self.catalog = catalog
        self._indexing = asyncio.Lock()

    async def sources(
        self,
        expression: str | None,
        *,
        region: str | None,
        delay: int | None,
        universe: str | None,
        instrument_type: str | None,
    ) -> list[DatasetSource]:
        fields = _fields(expression) if expression else None
        if not fields:
            return []
        rows = await self.catalog.query(
            f"""
            WITH refs AS (
                SELECT unnest(?::VARCHAR[]) AS field_id, ?::VARCHAR AS instrument_type,
                       ?::VARCHAR AS region, ?::INTEGER AS delay, ?::VARCHAR AS universe
            ), {RESOLVED}
            SELECT dataset_id, max(name) AS name, list(field_id ORDER BY field_id) AS fields
            FROM resolved GROUP BY dataset_id ORDER BY dataset_id NULLS LAST
            """,  # noqa: S608
            [fields, instrument_type or INSTRUMENT_TYPE, region, delay, universe],
        )
        return [DatasetSource.model_validate(row) for row in rows]

    async def _index_batch(self) -> int:
        async with self._indexing:
            rows = await self.catalog.query(
                f"""
                SELECT expression, count(*) OVER () AS pending FROM (
                    SELECT DISTINCT a.expression FROM alpha a
                    ANTI JOIN expression_fields e ON e.expression = a.expression
                    WHERE {ELIGIBLE} AND a.expression IS NOT NULL
                ) LIMIT ?
                """,  # noqa: S608
                [INDEX_BATCH],
            )
            if not rows:
                return 0
            batch = await asyncio.to_thread(_index, rows)
            await self.catalog.upsert(
                "expression_fields", ("expression", "field_ids"), batch, overwrite=False
            )
            return int(rows[0]["pending"]) - len(batch)

    async def usage(self) -> DatasetUsage:
        remaining = await self._index_batch()
        if remaining:
            return DatasetUsage(remaining=remaining, unmatched=0, datasets=[])
        rows = await self.catalog.query(
            f"""
            WITH refs AS ({REFERENCES}), {RESOLVED}
            SELECT dataset_id, max(name) AS name, count(DISTINCT alpha_id) AS alphas,
                   count(DISTINCT alpha_id) FILTER (WHERE submitted) AS submitted,
                   count(DISTINCT field_id) AS fields, max(date_created) AS last_used
            FROM resolved GROUP BY dataset_id ORDER BY alphas DESC, dataset_id
            """  # noqa: S608
        )
        return DatasetUsage(
            remaining=0,
            unmatched=sum(r["alphas"] for r in rows if r["dataset_id"] is None),
            datasets=[DatasetUse.model_validate(r) for r in rows if r["dataset_id"] is not None],
        )

    async def alphas(self, dataset_id: str, limit: int, offset: int) -> list[DatasetAlpha]:
        rows = await self.catalog.query(
            f"""
            WITH refs AS ({REFERENCES}), {RESOLVED}
            SELECT alpha_id, region, delay, universe, submitted, date_created,
                   list(field_id ORDER BY field_id) AS fields
            FROM resolved WHERE dataset_id = ?
            GROUP BY ALL ORDER BY date_created DESC, alpha_id LIMIT ? OFFSET ?
            """,  # noqa: S608
            [dataset_id, limit, offset],
        )
        return [DatasetAlpha.model_validate(row) for row in rows]
