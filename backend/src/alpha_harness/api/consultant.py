"""What BRAIN says about the consultant: value factor, Osmosis rank and Genius performance.

Passed through as BRAIN sends it, because neither shape is documented.
"""

from typing import Any

from fastapi import APIRouter

from .deps import State

router = APIRouter(prefix="/api/consultant", tags=["consultant"])


@router.get("")
async def consultant(state: State) -> dict[str, Any]:
    """``leaderboard`` holds ``valueFactor``, ``weightFactor`` and ``dailyOsmosisRank``."""
    return await state.endpoints.consultant()


@router.get("/summary")
async def summary(state: State) -> dict[str, Any]:
    """Genius performance by quarter and Osmosis points by region and delay."""
    return await state.endpoints.consultant_summary()
