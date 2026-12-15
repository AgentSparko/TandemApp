"""Read the controller route list and resolve ownership on path segment boundaries."""

from __future__ import annotations

import json
from pathlib import Path

LIST = Path(__file__).resolve().parents[1] / "docs/controller-routes.json"


def routes() -> list[dict]:
    with open(LIST, encoding="utf-8") as fh:
        doc = json.load(fh)
    return doc["routes"]


def owner_of(path: str, rows: list[dict]) -> dict | None:
    """Return the most specific matching route."""
    best = None
    for r in rows:
        p = r["prefix"]
        hit = path == p or (r["match"] == "prefix" and path.startswith(p.rstrip("/") + "/"))
        if hit and (best is None or len(p) > len(best["prefix"])):
            best = r
    return best
