from __future__ import annotations

import math
from typing import Any

from .http import json_get, tidy_url


HISTORY_ROW_CAP = 100_000
# Tracearr caps pageSize at 100; v1 ignores it and always sends 25.
PAGE_SIZE = 100


class Tracearr:
    def __init__(self, url: str, api_key: str):
        self.url = tidy_url(url)
        self.api_key = api_key
        self.history_truncated = False
        self.headers = {
            "Authorization": f"Bearer {api_key}",
            "X-Api-Key": api_key,
        }

    def _try(self, paths: list[str], params: dict[str, Any] | None = None) -> Any:
        last_error: Exception | None = None
        for path in paths:
            try:
                return json_get(f"{self.url}{path}", headers=self.headers, params=params)
            except Exception as exc:
                last_error = exc
        if last_error:
            raise last_error
        return None

    def test(self) -> str:
        data = self._try(
            [
                "/api/v1/public/status",
                "/api/v2/public/status",
                "/api/v1/public/history",
            ],
            params={"page_size": 1, "limit": 1},
        )
        return "ok" if data is not None else "ok"

    def history(self, on_progress=None) -> list[dict[str, Any]]:
        self.history_truncated = False
        rows: list[dict[str, Any]] = []
        cursor = None
        page = 1
        while True:
            params: dict[str, Any] = {
                "pageSize": PAGE_SIZE,
                "page_size": PAGE_SIZE,
                "limit": PAGE_SIZE,
                "page": page,
            }
            if cursor:
                params["cursor"] = cursor
            data = self._try(
                ["/api/v1/public/history", "/api/v2/public/history", "/api/v1/history"],
                params=params,
            )
            chunk, next_cursor = _extract_page(data)
            rows.extend(chunk)
            if on_progress:
                on_progress(len(rows))
            if not chunk:
                break
            if not next_cursor:
                served, pages = _page_numbers(data, len(chunk))
                if served is not None and served != page:
                    # Server ignored ?page=, so asking again would loop on the same rows.
                    self.history_truncated = True
                    break
                if pages is None or page >= pages:
                    break
            if len(rows) >= HISTORY_ROW_CAP:
                self.history_truncated = True
                break
            cursor = next_cursor
            page += 1
        return rows


def _extract_page(data: Any) -> tuple[list[dict[str, Any]], str | None]:
    if data is None:
        return [], None
    if isinstance(data, list):
        return data, None
    for key in ("data", "results", "items", "history", "records"):
        if isinstance(data.get(key), list):
            meta = data.get("meta") or data.get("pagination") or {}
            cursor = meta.get("nextCursor") or meta.get("next_cursor") or data.get("nextCursor") or data.get("next")
            return data[key], cursor
    return [], None


def _int(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _page_numbers(data: Any, chunk_len: int) -> tuple[int | None, int | None]:
    """(page served, total pages) from `meta`/`pagination` or the top level (older builds)."""
    if not isinstance(data, dict):
        return None, None
    meta = data.get("meta") or data.get("pagination") or {}
    if not isinstance(meta, dict):
        meta = {}

    def pick(*keys: str) -> int | None:
        for source in (meta, data):
            for key in keys:
                if (value := _int(source.get(key))) is not None:
                    return value
        return None

    served = pick("page")
    pages = pick("pages", "totalPages", "total_pages", "pageCount")
    if pages is None:
        total = pick("total", "totalCount", "total_count")
        size = pick("pageSize", "page_size", "limit") or chunk_len
        if total is not None and size > 0:
            pages = math.ceil(total / size)
    return served, pages
