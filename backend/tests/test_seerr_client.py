import functools
import json

import httpx2
import pytest

from app.services import http
from app.services.http import ServiceError
from app.services.seerr import (
    Seerr,
    media_available,
    media_blocked,
    request_is_open,
    request_was_made,
)

URL = "https://seerr.example"
KEY = "seerr-key"


@pytest.fixture
def seerr(monkeypatch):
    """Seerr client whose HTTP goes to `routes` instead of the network.

    A route value is a response, a list of responses served in order, or a callable taking the request.
    """
    routes: dict[tuple[str, str], object] = {}
    calls: list[httpx2.Request] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        calls.append(request)
        route = routes.get((request.method, request.url.path))
        if route is None:
            return httpx2.Response(404)
        if callable(route):
            return route(request)
        if isinstance(route, list):
            return route.pop(0) if len(route) > 1 else route[0]
        return route

    real_client = httpx2.Client
    monkeypatch.setattr(
        http.httpx2, "Client", functools.partial(real_client, transport=httpx2.MockTransport(handler))
    )
    client = Seerr(URL + "/", KEY)
    client.routes = routes
    client.calls = calls
    return client


def ok(body=None, status=200):
    return httpx2.Response(status, json=body) if body is not None else httpx2.Response(status)


def params(request):
    return dict(request.url.params)


def paths(client):
    return [(r.method, r.url.path) for r in client.calls]


def test_url_is_tidied_and_key_sent(seerr):
    seerr.routes[("GET", "/api/v1/status")] = ok({"version": "2.1.0"})
    assert seerr.url == URL
    assert seerr.test() == "2.1.0"
    assert seerr.calls[0].headers["X-Api-Key"] == KEY


def test_status_without_version_reports_ok(seerr):
    seerr.routes[("GET", "/api/v1/status")] = ok()
    assert seerr.test() == "ok"


def test_status_error_raises_service_error(seerr):
    seerr.routes[("GET", "/api/v1/status")] = ok(status=401)
    with pytest.raises(ServiceError) as info:
        seerr.test()
    assert info.value.status == 401


def test_requests_pages_until_page_info_total(seerr):
    def page(request):
        skip = int(params(request)["skip"])
        rows = [{"id": i} for i in range(skip, min(skip + 100, 150))]
        return ok({"pageInfo": {"results": 150}, "results": rows})

    seerr.routes[("GET", "/api/v1/request")] = page
    rows = seerr.requests()
    assert [r["id"] for r in rows] == list(range(150))
    assert [params(r) for r in seerr.calls] == [
        {"take": "100", "skip": "0", "filter": "all", "sort": "added"},
        {"take": "100", "skip": "100", "filter": "all", "sort": "added"},
    ]


def test_media_stops_on_short_page_without_total(seerr):
    seerr.routes[("GET", "/api/v1/media")] = ok({"results": [{"id": 1}, {"id": 2}]})
    assert seerr.media() == [{"id": 1}, {"id": 2}]
    assert len(seerr.calls) == 1
    assert params(seerr.calls[0]) == {"take": "100", "skip": "0", "filter": "all"}


def test_paged_accepts_data_and_pagination_keys(seerr):
    def page(request):
        skip = int(params(request)["skip"])
        rows = [{"id": i} for i in range(skip, min(skip + 100, 120))]
        return ok({"pagination": {"total": 120}, "data": rows})

    seerr.routes[("GET", "/api/v1/user")] = page
    assert len(seerr.users()) == 120
    assert len(seerr.calls) == 2


def test_users_sends_only_paging_params(seerr):
    seerr.routes[("GET", "/api/v1/user")] = ok({"pageInfo": {"results": 1}, "results": [{"id": 7}]})
    assert seerr.users() == [{"id": 7}]
    assert params(seerr.calls[0]) == {"take": "100", "skip": "0"}


def test_paged_accepts_a_bare_list(seerr):
    seerr.routes[("GET", "/api/v1/user")] = ok([{"id": 1}])
    assert seerr.users() == [{"id": 1}]
    assert len(seerr.calls) == 1


@pytest.mark.parametrize("body", [{}, {"results": []}, {"results": "nope"}, None])
def test_paged_stops_on_empty_or_malformed_page(seerr, body):
    seerr.routes[("GET", "/api/v1/media")] = ok(body)
    assert seerr.media() == []
    assert len(seerr.calls) == 1


def test_paged_stops_when_an_empty_page_arrives_before_total(seerr):
    # Total claims more rows than the server ever hands out.
    seerr.routes[("GET", "/api/v1/media")] = [
        ok({"pageInfo": {"results": 500}, "results": [{"id": i} for i in range(100)]}),
        ok({"pageInfo": {"results": 500}, "results": []}),
    ]
    assert len(seerr.media()) == 100
    assert len(seerr.calls) == 2


def test_paged_retries_with_a_smaller_page_after_an_error(seerr):
    def page(request):
        if params(request)["take"] == "100":
            return ok(status=500)
        return ok({"results": [{"id": 1}]})

    seerr.routes[("GET", "/api/v1/request")] = page
    assert seerr.requests() == [{"id": 1}]
    assert [params(r)["take"] for r in seerr.calls] == ["100", "20"]


def test_paged_raises_when_the_smaller_page_fails_too(seerr):
    seerr.routes[("GET", "/api/v1/request")] = ok(status=503)
    with pytest.raises(ServiceError) as info:
        seerr.requests()
    assert info.value.status == 503
    assert [params(r)["take"] for r in seerr.calls] == ["100", "20"]


def test_paged_gives_up_past_the_skip_cap(seerr):
    # Full pages and no total would loop forever without the 50k guard.
    seerr.routes[("GET", "/api/v1/media")] = lambda request: ok({"results": [{"id": 0}] * 100})
    assert len(seerr.media()) == 50_100
    assert len(seerr.calls) == 501


@pytest.mark.parametrize(("media_type", "path"), [("tv", "/api/v1/tv/1399"), ("movie", "/api/v1/movie/1399")])
def test_detail_looks_up_the_tmdb_proxy(seerr, media_type, path):
    seerr.routes[("GET", path)] = ok({"id": 1399, "name": "Game of Thrones"})
    assert seerr.detail(media_type, "1399")["name"] == "Game of Thrones"
    assert paths(seerr) == [("GET", path)]


def test_detail_unknown_type_falls_back_to_movie(seerr):
    seerr.routes[("GET", "/api/v1/movie/603")] = ok({"title": "The Matrix"})
    assert seerr.detail("anime", 603) == {"title": "The Matrix"}


@pytest.mark.parametrize("body", [None, ["not", "a", "dict"]])
def test_detail_non_object_body_is_empty(seerr, body):
    seerr.routes[("GET", "/api/v1/movie/603")] = ok(body)
    assert seerr.detail("movie", 603) == {}


def test_detail_error_raises(seerr):
    with pytest.raises(ServiceError) as info:
        seerr.detail("movie", 603)
    assert info.value.status == 404


def test_delete_media_sends_delete(seerr):
    seerr.routes[("DELETE", "/api/v1/media/42")] = ok(status=204)
    assert seerr.delete_media(42) is None
    assert paths(seerr) == [("DELETE", "/api/v1/media/42")]
    assert seerr.calls[0].headers["X-Api-Key"] == KEY


def test_delete_media_error_carries_status(seerr):
    seerr.routes[("DELETE", "/api/v1/media/42")] = httpx2.Response(500, text="db locked")
    with pytest.raises(ServiceError) as info:
        seerr.delete_media(42)
    assert info.value.status == 500
    assert "db locked" in str(info.value)


def test_request_movie_body(seerr):
    seerr.routes[("POST", "/api/v1/request")] = ok({"id": 9, "status": 2}, status=201)
    assert seerr.request_media("603", "movie") == {"id": 9, "status": 2}
    assert json.loads(seerr.calls[0].content) == {"mediaType": "movie", "mediaId": 603}


def test_request_tv_asks_for_all_seasons(seerr):
    seerr.routes[("POST", "/api/v1/request")] = ok({"id": 10}, status=201)
    seerr.request_media(1399, "tv")
    assert json.loads(seerr.calls[0].content) == {"mediaType": "tv", "mediaId": 1399, "seasons": "all"}


def test_request_non_object_reply_is_empty(seerr):
    seerr.routes[("POST", "/api/v1/request")] = httpx2.Response(201, text="created")
    assert seerr.request_media(603, "movie") == {}


def test_request_conflict_raises_with_status(seerr):
    seerr.routes[("POST", "/api/v1/request")] = ok({"message": "Request already exists"}, status=409)
    with pytest.raises(ServiceError) as info:
        seerr.request_media(603, "movie")
    assert info.value.status == 409


def test_ban_uses_blocklist_first(seerr):
    seerr.routes[("POST", "/api/v1/blocklist")] = ok(status=201)
    seerr.blacklist(603, "movie", "The Matrix")
    assert paths(seerr) == [("POST", "/api/v1/blocklist")]
    assert json.loads(seerr.calls[0].content) == {"tmdbId": 603, "mediaType": "movie", "title": "The Matrix"}


@pytest.mark.parametrize("missing", [404, 405])
def test_ban_falls_back_to_blacklist(seerr, missing):
    seerr.routes[("POST", "/api/v1/blocklist")] = ok(status=missing)
    seerr.routes[("POST", "/api/v1/blacklist")] = ok(status=201)
    seerr.blacklist(603, "movie", "The Matrix")
    assert paths(seerr) == [("POST", "/api/v1/blocklist"), ("POST", "/api/v1/blacklist")]


def test_ban_raises_when_both_paths_are_missing(seerr):
    # AGENTS.md: never claim a Ban that neither endpoint accepted.
    with pytest.raises(ServiceError) as info:
        seerr.blacklist(603, "movie", "The Matrix")
    assert info.value.status == 404
    assert paths(seerr) == [("POST", "/api/v1/blocklist"), ("POST", "/api/v1/blacklist")]


def test_ban_raises_when_fallback_errors(seerr):
    seerr.routes[("POST", "/api/v1/blacklist")] = ok(status=500)
    with pytest.raises(ServiceError) as info:
        seerr.blacklist(603, "movie", "The Matrix")
    assert info.value.status == 500


def test_ban_real_error_does_not_try_the_old_path(seerr):
    seerr.routes[("POST", "/api/v1/blocklist")] = ok(status=500)
    seerr.routes[("POST", "/api/v1/blacklist")] = ok(status=201)
    with pytest.raises(ServiceError) as info:
        seerr.blacklist(603, "movie", "The Matrix")
    assert info.value.status == 500
    assert paths(seerr) == [("POST", "/api/v1/blocklist")]


def test_blocklist_read_prefers_new_path(seerr):
    seerr.routes[("GET", "/api/v1/blocklist")] = ok({"results": [{"tmdbId": 603}]})
    assert seerr.blocklist() == [{"tmdbId": 603}]
    assert {p for _, p in paths(seerr)} == {"/api/v1/blocklist"}


def test_blocklist_read_falls_back_to_blacklist(seerr):
    seerr.routes[("GET", "/api/v1/blacklist")] = ok({"results": [{"tmdbId": 603}]})
    assert seerr.blocklist() == [{"tmdbId": 603}]


def test_blocklist_read_is_empty_when_neither_path_exists(seerr):
    assert seerr.blocklist() == []


def test_blocklist_read_raises_when_fallback_errors(seerr):
    seerr.routes[("GET", "/api/v1/blacklist")] = ok(status=500)
    with pytest.raises(ServiceError) as info:
        seerr.blocklist()
    assert info.value.status == 500


def test_blocklist_read_surfaces_a_real_error_on_the_new_path(seerr):
    seerr.routes[("GET", "/api/v1/blocklist")] = ok(status=500)
    with pytest.raises(ServiceError) as info:
        seerr.blocklist()
    assert info.value.status == 500
    assert {p for _, p in paths(seerr)} == {"/api/v1/blocklist"}


@pytest.mark.parametrize(
    ("media", "available"),
    [
        ({"status": "Available"}, True),
        ({"status": "Partially Available"}, True),
        ({"status4k": "5"}, True),
        ({"status": True}, False),  # bools are not status codes
        ({"status": "processing"}, False),
        ({"status": "gibberish"}, False),
        (None, False),
    ],
)
def test_media_available_reads_names_and_digits(media, available):
    assert media_available(media) is available


@pytest.mark.parametrize(
    "media",
    [
        {"status4k": "blocklisted"},
        {"isBlacklisted": True},
        {"isBlocklisted": 1},
        {"blocklist": {"id": 3}},
        {"blacklist": [1]},
    ],
)
def test_media_blocked_by_any_marker(media):
    assert media_blocked(media)


@pytest.mark.parametrize("media", [None, {"blocklist": {}}, {"blacklist": ""}, {"isBlacklisted": False, "status": 5}])
def test_media_not_blocked_by_empty_markers(media):
    assert not media_blocked(media)


@pytest.mark.parametrize(
    ("requests", "is_open"),
    [
        ([{"status": 1}], True),
        ([{"status": 2}], True),
        (["junk", {"status": 3}, {"status": 5}], False),
        ([{"status": "approved"}], True),
        (None, False),
    ],
)
def test_request_is_open(requests, is_open):
    assert request_is_open(requests) is is_open


@pytest.mark.parametrize(
    ("requests", "made"),
    [
        ([{"status": 2}], True),
        ([{"status": 4}], True),
        ([{"status": "completed"}], True),
        ([{"status": 9}], True),  # unknown numeric status still means a request existed
        ([{"status": 1}], False),
        ([{"status": "declined"}], False),
        ([{"status": ""}, {}], False),
        ([{"status": "weird"}], False),
        (["junk", None], False),
        (None, False),
    ],
)
def test_request_was_made(requests, made):
    assert request_was_made(requests) is made
