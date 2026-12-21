from __future__ import annotations

import pytest

from app.match import CatalogIndex
from app.services import tracearr as tracearr_module
from app.services.tracearr import Tracearr
from app.sync import _tracearr_title


def _client(monkeypatch, respond):
    calls: list[dict] = []

    def fake_json_get(url, headers=None, params=None):
        calls.append(dict(params or {}))
        return respond(dict(params or {}))

    monkeypatch.setattr(tracearr_module, "json_get", fake_json_get)
    return Tracearr("https://tracearr.example", "key"), calls


def _plays(start: int, count: int) -> list[dict]:
    return [{"id": i, "title": f"Play {i}"} for i in range(start, start + count)]


def test_v1_meta_paging_reads_every_page(monkeypatch):
    # v1 ignores pageSize, always sends 25, and nests paging under meta (issue #54).
    total = 60

    def respond(params):
        page = params["page"]
        start = (page - 1) * 25
        return {
            "data": _plays(start, min(25, total - start)),
            "meta": {"total": total, "page": page, "pageSize": 25},
        }

    client, calls = _client(monkeypatch, respond)
    rows = client.history()

    assert [row["id"] for row in rows] == list(range(total))
    assert [call["page"] for call in calls] == [1, 2, 3]
    assert client.history_truncated is False


def test_requests_tracearr_max_page_size(monkeypatch):
    client, calls = _client(monkeypatch, lambda params: {"data": _plays(0, 1), "meta": {"total": 1, "page": 1}})
    client.history()
    assert calls[0]["pageSize"] == 100


def test_follows_next_cursor(monkeypatch):
    pages = {
        None: {"data": _plays(0, 2), "meta": {"nextCursor": "b"}},
        "b": {"data": _plays(2, 2), "meta": {"nextCursor": "c"}},
        "c": {"data": _plays(4, 1), "meta": {"nextCursor": None}},
    }
    client, calls = _client(monkeypatch, lambda params: pages[params.get("cursor")])
    rows = client.history()

    assert [row["id"] for row in rows] == list(range(5))
    assert [call.get("cursor") for call in calls] == [None, "b", "c"]
    assert client.history_truncated is False


def test_top_level_page_and_pages_still_page(monkeypatch):
    def respond(params):
        page = params["page"]
        return {"data": _plays((page - 1) * 2, 2), "page": page, "pages": 3}

    client, calls = _client(monkeypatch, respond)
    assert len(client.history()) == 6
    assert len(calls) == 3


def test_stops_without_paging_info(monkeypatch):
    client, calls = _client(monkeypatch, lambda params: {"data": _plays(0, 25)})
    assert len(client.history()) == 25
    assert len(calls) == 1
    assert client.history_truncated is False


def test_server_ignoring_page_marks_truncated(monkeypatch):
    # Re-requesting would return page 1 forever; stop and fail closed.
    client, calls = _client(
        monkeypatch,
        lambda params: {"data": _plays(0, 25), "meta": {"total": 100, "page": 1, "pageSize": 25}},
    )
    client.history()
    assert len(calls) == 2
    assert client.history_truncated is True


def test_row_cap_marks_truncated(monkeypatch):
    monkeypatch.setattr(tracearr_module, "HISTORY_ROW_CAP", 50)

    def respond(params):
        page = params["page"]
        return {"data": _plays((page - 1) * 25, 25), "meta": {"total": 5169, "page": page, "pageSize": 25}}

    client, calls = _client(monkeypatch, respond)
    rows = client.history()
    assert len(rows) == 50
    assert len(calls) == 2
    assert client.history_truncated is True


@pytest.mark.parametrize("payload", [None, [], {"data": []}])
def test_empty_history(monkeypatch, payload):
    client, calls = _client(monkeypatch, lambda params: payload)
    assert client.history() == []
    assert client.history_truncated is False


MOVIE_ROW = {
    "mediaType": "movie",
    "mediaTitle": "The Lord of the Rings: The Two Towers",
    "showTitle": None,
    "year": 2002,
}
EPISODE_ROW = {
    "mediaType": "episode",
    "mediaTitle": "Pilot",
    "showTitle": "Breaking Bad",
    "year": 2008,
}


def test_movie_rows_use_media_title():
    assert _tracearr_title(MOVIE_ROW, {}) == "The Lord of the Rings: The Two Towers"


def test_episode_rows_keep_the_show_title_over_the_episode_name():
    assert _tracearr_title(EPISODE_ROW, {}) == "Breaking Bad"


def test_plain_title_still_wins_over_media_title():
    assert _tracearr_title({"title": "Heat", "mediaTitle": "Other"}, {}) == "Heat"


def test_movie_row_with_only_media_title_matches_the_catalog():
    index = CatalogIndex()
    index.add(("movie", 121, 0), {"title": "The Lord of the Rings: The Two Towers", "year": 2002})
    title = _tracearr_title(MOVIE_ROW, {})
    assert index.resolve("movie", titles=[title], year=MOVIE_ROW["year"]) == ("movie", 121, 0)


def test_a_sync_with_tracearr_history_completes(monkeypatch):
    # _run_sync once referenced a removed local (show_title), so any Tracearr row failed the sync.
    from app import sync
    from app.db import connect, init_db

    class FakeTracearr:
        history_truncated = False

        def history(self, on_progress=None):
            return [EPISODE_ROW, MOVIE_ROW]

    init_db()
    for name in ("tautulli", "jellystat", "seerr", "radarr", "radarr_4k", "sonarr"):
        monkeypatch.setattr(sync, name, lambda: None)
    monkeypatch.setattr(sync, "tracearr", lambda: FakeTracearr())
    monkeypatch.setattr(sync, "warm_cache", lambda: None)
    try:
        sync._run_sync()
        assert sync.job_status()["status"] == "idle", sync.job_status()["message"]
    finally:
        sync.reset_job()
        with connect() as conn:
            conn.execute("DELETE FROM media")
            conn.execute("DELETE FROM people")
            conn.execute("DELETE FROM unmatched")
