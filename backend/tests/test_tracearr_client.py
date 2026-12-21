from __future__ import annotations

import httpx2
import pytest

from app.services import http as http_mod
from app.services import tracearr as tracearr_mod
from app.services.http import ServiceError
from app.services.tracearr import Tracearr

BASE = "https://tracearr.example"
KEY = "trr_pub_test"
V1 = "/api/v1/public/history"
V2 = "/api/v2/public/history"
LEGACY = "/api/v1/history"


@pytest.fixture
def server(monkeypatch):
    """Route every httpx2.Client the http helper opens to a per-test handler."""
    state = {"handler": None, "requests": []}
    real_client = httpx2.Client

    def dispatch(request: httpx2.Request) -> httpx2.Response:
        state["requests"].append(request)
        return state["handler"](request)

    def client_factory(**kwargs):
        return real_client(transport=httpx2.MockTransport(dispatch), **kwargs)

    monkeypatch.setattr(http_mod.httpx2, "Client", client_factory)
    return state


def _rows(start: int, count: int) -> list[dict]:
    return [{"id": f"play-{i}"} for i in range(start, start + count)]


def _param(request: httpx2.Request, name: str) -> str | None:
    return request.url.params.get(name)


def test_history_sends_both_auth_headers_and_paging_params(server):
    server["handler"] = lambda request: httpx2.Response(200, json=[])
    Tracearr(BASE + "/", KEY).history()

    (request,) = server["requests"]
    assert str(request.url).startswith(f"{BASE}{V1}?")
    assert request.headers["Authorization"] == f"Bearer {KEY}"
    assert request.headers["X-Api-Key"] == KEY
    assert dict(request.url.params) == {"pageSize": "100", "page_size": "100", "limit": "100", "page": "1"}


def test_bare_list_response_is_a_single_page(server):
    server["handler"] = lambda request: httpx2.Response(200, json=_rows(0, 3))
    client = Tracearr(BASE, KEY)

    assert client.history() == _rows(0, 3)
    assert len(server["requests"]) == 1
    assert client.history_truncated is False


@pytest.mark.parametrize(
    "shape",
    [
        lambda rows, cur: {"data": rows, "meta": {"nextCursor": cur}},
        lambda rows, cur: {"data": rows, "meta": {"next_cursor": cur}},
        lambda rows, cur: {"data": rows, "pagination": {"nextCursor": cur}},
        lambda rows, cur: {"data": rows, "nextCursor": cur},
        lambda rows, cur: {"data": rows, "next": cur},
    ],
    ids=["meta.nextCursor", "meta.next_cursor", "pagination.nextCursor", "nextCursor", "next"],
)
def test_cursor_pagination_follows_every_cursor_location(server, shape):
    pages = {None: ("c1", _rows(0, 2)), "c1": ("c2", _rows(2, 2)), "c2": (None, _rows(4, 1))}

    def handler(request):
        cursor, rows = pages[_param(request, "cursor")]
        return httpx2.Response(200, json=shape(rows, cursor))

    server["handler"] = handler
    client = Tracearr(BASE, KEY)

    assert client.history() == _rows(0, 5)
    assert [_param(r, "cursor") for r in server["requests"]] == [None, "c1", "c2"]
    assert [_param(r, "page") for r in server["requests"]] == ["1", "2", "3"]
    assert client.history_truncated is False


@pytest.mark.parametrize("key", ["data", "results", "items", "history", "records"])
def test_rows_are_read_from_any_known_list_key(server, key):
    server["handler"] = lambda request: httpx2.Response(200, json={key: _rows(0, 2)})
    assert Tracearr(BASE, KEY).history() == _rows(0, 2)


def test_page_count_pagination_walks_every_page(server):
    def handler(request):
        page = int(_param(request, "page"))
        return httpx2.Response(200, json={"data": _rows(page * 10, 2), "page": page, "pages": 3})

    server["handler"] = handler
    client = Tracearr(BASE, KEY)

    rows = client.history()
    assert rows == _rows(10, 2) + _rows(20, 2) + _rows(30, 2)
    assert [_param(r, "page") for r in server["requests"]] == ["1", "2", "3"]
    assert all(_param(r, "cursor") is None for r in server["requests"])
    assert client.history_truncated is False


def test_empty_page_stops_even_with_a_cursor(server):
    server["handler"] = lambda request: httpx2.Response(200, json={"data": [], "meta": {"nextCursor": "more"}})
    client = Tracearr(BASE, KEY)

    assert client.history() == []
    assert len(server["requests"]) == 1
    assert client.history_truncated is False


def test_empty_page_stops_even_when_pages_remain(server):
    server["handler"] = lambda request: httpx2.Response(200, json={"data": [], "page": 1, "pages": 5})
    assert Tracearr(BASE, KEY).history() == []
    assert len(server["requests"]) == 1


def test_on_progress_reports_running_total(server):
    pages = {None: ("c1", _rows(0, 3)), "c1": (None, _rows(3, 2))}

    def handler(request):
        cursor, rows = pages[_param(request, "cursor")]
        return httpx2.Response(200, json={"data": rows, "meta": {"nextCursor": cursor}})

    server["handler"] = handler
    seen: list[int] = []
    Tracearr(BASE, KEY).history(on_progress=seen.append)
    assert seen == [3, 5]


def test_cursor_cap_marks_history_truncated(server, monkeypatch):
    monkeypatch.setattr(tracearr_mod, "HISTORY_ROW_CAP", 3)
    server["handler"] = lambda request: httpx2.Response(
        200, json={"data": _rows(0, 1), "meta": {"nextCursor": "forever"}}
    )
    client = Tracearr(BASE, KEY)

    assert len(client.history()) == 3
    assert len(server["requests"]) == 3
    assert client.history_truncated is True


def test_page_count_cap_marks_history_truncated(server, monkeypatch):
    monkeypatch.setattr(tracearr_mod, "HISTORY_ROW_CAP", 3)

    def handler(request):
        page = int(_param(request, "page"))
        return httpx2.Response(200, json={"data": _rows(page, 1), "page": page, "pages": 10})

    server["handler"] = handler
    client = Tracearr(BASE, KEY)

    assert len(client.history()) == 3
    assert len(server["requests"]) == 3
    assert client.history_truncated is True


def test_last_page_landing_on_the_cap_is_not_truncated(server, monkeypatch):
    monkeypatch.setattr(tracearr_mod, "HISTORY_ROW_CAP", 3)

    def handler(request):
        page = int(_param(request, "page"))
        return httpx2.Response(200, json={"data": _rows(page, 1), "page": page, "pages": 3})

    server["handler"] = handler
    client = Tracearr(BASE, KEY)

    assert len(client.history()) == 3
    assert client.history_truncated is False


def test_truncated_flag_resets_on_the_next_complete_fetch(server, monkeypatch):
    monkeypatch.setattr(tracearr_mod, "HISTORY_ROW_CAP", 2)
    client = Tracearr(BASE, KEY)

    server["handler"] = lambda request: httpx2.Response(200, json={"data": _rows(0, 1), "next": "again"})
    client.history()
    assert client.history_truncated is True

    server["handler"] = lambda request: httpx2.Response(200, json=_rows(0, 1))
    client.history()
    assert client.history_truncated is False


def test_history_falls_back_through_paths(server):
    def handler(request):
        if request.url.path == V1:
            return httpx2.Response(404)
        return httpx2.Response(200, json=_rows(0, 2))

    server["handler"] = handler
    assert Tracearr(BASE, KEY).history() == _rows(0, 2)
    assert [r.url.path for r in server["requests"]] == [V1, V2]


def test_history_raises_the_last_error_when_every_path_fails(server):
    def handler(request):
        return httpx2.Response(503 if request.url.path == LEGACY else 401)

    server["handler"] = handler
    with pytest.raises(ServiceError) as info:
        Tracearr(BASE, KEY).history()

    assert info.value.status == 503
    assert [r.url.path for r in server["requests"]] == [V1, V2, LEGACY]


def test_empty_body_yields_no_rows(server):
    server["handler"] = lambda request: httpx2.Response(200, content=b"")
    client = Tracearr(BASE, KEY)

    assert client.history() == []
    assert client.history_truncated is False


def test_unrecognised_payload_yields_no_rows(server):
    server["handler"] = lambda request: httpx2.Response(200, json={"data": {"not": "a list"}, "total": 4})
    assert Tracearr(BASE, KEY).history() == []


def test_v1_page_meta_fetches_every_page(server):
    # Mirrors paginationSchema + paginatedResponse() in Tracearr apps/server/src/routes/public.ts.
    total = 250

    def handler(request):
        page = int(_param(request, "page") or 1)
        size = int(_param(request, "pageSize") or 25)
        if size > 100:
            return httpx2.Response(400, json={"message": "Invalid query parameters"})
        start = (page - 1) * size
        rows = _rows(start, max(0, min(size, total - start)))
        return httpx2.Response(200, json={"data": rows, "meta": {"total": total, "page": page, "pageSize": size}})

    server["handler"] = handler
    client = Tracearr(BASE, KEY)
    rows = client.history()
    assert rows == _rows(0, total)
    assert client.history_truncated is False
    assert [_param(r, "page") for r in server["requests"]] == ["1", "2", "3"]


def test_v1_page_meta_hitting_the_cap_flags_truncation(server, monkeypatch):
    monkeypatch.setattr(tracearr_mod, "HISTORY_ROW_CAP", 2)

    def handler(request):
        page = int(_param(request, "page"))
        return httpx2.Response(200, json={"data": _rows(page, 1), "meta": {"total": 10, "page": page, "pageSize": 1}})

    server["handler"] = handler
    client = Tracearr(BASE, KEY)
    assert len(client.history()) == 2
    assert client.history_truncated is True


def test_malformed_page_meta_stops_after_one_page(server):
    body = {"data": _rows(0, 2), "meta": {"total": "lots", "page": 1, "pageSize": 2}}
    server["handler"] = lambda request: httpx2.Response(200, json=body)
    client = Tracearr(BASE, KEY)
    assert len(client.history()) == 2
    assert len(server["requests"]) == 1


def test_connection_test_hits_status_endpoint(server):
    server["handler"] = lambda request: httpx2.Response(200, json={"status": "ok"})
    assert Tracearr(BASE, KEY).test() == "ok"

    (request,) = server["requests"]
    assert request.url.path == "/api/v1/public/status"
    assert dict(request.url.params) == {"page_size": "1", "limit": "1"}
    assert request.headers["Authorization"] == f"Bearer {KEY}"


def test_connection_test_falls_back_and_accepts_empty_body(server):
    def handler(request):
        if request.url.path == "/api/v2/public/status":
            return httpx2.Response(200, content=b"")
        return httpx2.Response(404)

    server["handler"] = handler
    assert Tracearr(BASE, KEY).test() == "ok"
    assert [r.url.path for r in server["requests"]] == ["/api/v1/public/status", "/api/v2/public/status"]


def test_connection_test_raises_when_every_path_fails(server):
    server["handler"] = lambda request: httpx2.Response(401)
    with pytest.raises(ServiceError) as info:
        Tracearr(BASE, KEY).test()
    assert info.value.status == 401
    assert len(server["requests"]) == 3


def test_try_with_no_paths_returns_none():
    assert Tracearr(BASE, KEY)._try([]) is None
