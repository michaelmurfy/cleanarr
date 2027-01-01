import json

import httpx2
import pytest

from app.identity import UserDirectory
from app.services import http
from app.services import jellystat as js
from app.services.http import ServiceError
from app.services.jellystat import Jellystat, _page_chunk, expand_history, play_title, provider_ids

URL = "https://jellystat.example/"
KEY = "secret-token"
_REAL_CLIENT = httpx2.Client


def serve(monkeypatch, routes):
    """Route (method, path) to a payload, a Response, or a callable returning either; unknown routes 404."""
    seen: list[httpx2.Request] = []

    def handler(request):
        seen.append(request)
        route = routes.get((request.method, request.url.path))
        if route is None:
            return httpx2.Response(404, json={"error": "not found"})
        result = route(request) if callable(route) else route
        return result if isinstance(result, httpx2.Response) else httpx2.Response(200, json=result)

    monkeypatch.setattr(http.httpx2, "Client", lambda **kw: _REAL_CLIENT(transport=httpx2.MockTransport(handler), **kw))
    return seen


def page_args(request):
    if request.method == "GET":
        return int(request.url.params["page"]), int(request.url.params["size"])
    body = json.loads(request.content)
    return body["page"], body["size"]


def paged(rows, pages=None):
    def handle(request):
        page, size = page_args(request)
        chunk = rows[(page - 1) * size : page * size]
        total = pages if pages is not None else max(1, -(-len(rows) // size))
        return {"results": chunk, "pages": total, "current_page": page}

    return handle


def endless(request):
    page, size = page_args(request)
    return {"results": [{"Id": f"{page}-{i}"} for i in range(size)], "pages": 9999}


def make_rows(n):
    return [{"Id": str(i), "UserId": "u1", "NowPlayingItemName": f"Movie {i}"} for i in range(n)]


# --- auth on the wire ---


def test_outgoing_request_carries_only_x_api_token(monkeypatch):
    seen = serve(monkeypatch, {("GET", "/api/getLibraries"): []})
    Jellystat(URL, KEY).test()

    request = seen[0]
    assert str(request.url) == "https://jellystat.example/api/getLibraries"
    token_headers = [name for name, _ in request.headers.raw if name.lower() == b"x-api-token"]
    assert len(token_headers) == 1
    assert request.headers["x-api-token"] == KEY
    assert "authorization" not in request.headers
    assert not any(value == KEY.encode() for name, value in request.headers.raw if name.lower() != b"x-api-token")


def test_post_requests_carry_the_same_single_token(monkeypatch):
    seen = serve(monkeypatch, {("POST", "/api/getLibraryItems"): []})
    Jellystat(URL, KEY).library_items("lib1")

    assert seen[0].headers["x-api-token"] == KEY
    assert "authorization" not in seen[0].headers
    assert json.loads(seen[0].content) == {"libraryid": "lib1"}


def test_cross_host_redirect_does_not_forward_token(monkeypatch):
    redirect = httpx2.Response(302, headers={"location": "https://evil.example/api/getLibraries"})
    seen = serve(monkeypatch, {("GET", "/api/getLibraries"): redirect})

    with pytest.raises(ServiceError):
        Jellystat(URL, KEY).test()
    assert [r.url.host for r in seen] == ["jellystat.example"]


# --- test() / users() ---


def test_test_counts_libraries(monkeypatch):
    serve(monkeypatch, {("GET", "/api/getLibraries"): [{"Id": "a"}, {"Id": "b"}]})
    assert Jellystat(URL, KEY).test() == "2 libraries"


def test_test_reports_ok_for_non_list(monkeypatch):
    serve(monkeypatch, {("GET", "/api/getLibraries"): {"status": "fine"}})
    assert Jellystat(URL, KEY).test() == "ok"


def test_test_raises_on_auth_failure(monkeypatch):
    serve(monkeypatch, {("GET", "/api/getLibraries"): httpx2.Response(401, json={"error": "bad token"})})
    with pytest.raises(ServiceError) as caught:
        Jellystat(URL, KEY).test()
    assert caught.value.status == 401


def test_users_returns_list(monkeypatch):
    users = [{"UserId": "u1", "UserName": "carol"}, {"UserId": "u2", "UserName": "dave"}]
    seen = serve(monkeypatch, {("GET", "/stats/getAllUserActivity"): users})
    assert Jellystat(URL, KEY).users() == users
    assert seen[0].url.path == "/stats/getAllUserActivity"


@pytest.mark.parametrize(
    "response",
    [
        {"users": []},
        httpx2.Response(500, text="boom"),
        httpx2.Response(200, content=b""),
        httpx2.Response(200, text="not json"),
    ],
    ids=["dict", "server-error", "empty-body", "bad-json"],
)
def test_users_swallows_errors_and_non_lists(monkeypatch, response):
    serve(monkeypatch, {("GET", "/stats/getAllUserActivity"): response})
    assert Jellystat(URL, KEY).users() == []


# --- libraries / library_map ---


def test_libraries_ignores_non_list_and_empty(monkeypatch):
    serve(monkeypatch, {("GET", "/api/getLibraries"): {"error": "x"}})
    assert Jellystat(URL, KEY).libraries() == []
    serve(monkeypatch, {("GET", "/api/getLibraries"): httpx2.Response(200, content=b"")})
    assert Jellystat(URL, KEY).libraries() == []


@pytest.mark.parametrize(
    "payload, expected",
    [
        ([{"Id": "1"}], [{"Id": "1"}]),
        ({"results": [{"Id": "1"}]}, [{"Id": "1"}]),
        ({"data": [{"Id": "2"}]}, [{"Id": "2"}]),
        ({"items": [{"Id": "3"}]}, [{"Id": "3"}]),
        ({"results": "nope"}, []),
        ("plain text", []),
        (None, []),
    ],
)
def test_library_items_shapes(monkeypatch, payload, expected):
    response = httpx2.Response(200, content=b"") if payload is None else (
        httpx2.Response(200, text=payload) if isinstance(payload, str) else payload
    )
    serve(monkeypatch, {("POST", "/api/getLibraryItems"): response})
    assert Jellystat(URL, KEY).library_items("lib") == expected


def test_library_map(monkeypatch):
    libraries = [
        {"Id": "movies", "CollectionType": "movies"},
        {"Id": "shows", "CollectionType": "tvshows"},
        {"Id": "music", "CollectionType": "music"},
        {"Id": "", "CollectionType": "movies"},
        {"Id": "broken", "CollectionType": "movies"},
    ]
    items = {
        "movies": [
            {
                "Id": "m1",
                "Name": "The Matrix",
                "Type": "Movie",
                "ProductionYear": 1999,
                "ProviderIds": {"Tmdb": "603", "Imdb": "tt0133093"},
            },
            {"Name": "No id"},
            {"Id": "m2", "name": "Lowercase", "productionYear": 2001, "providerIds": {"tmdb": "42"}},
        ],
        "shows": {
            "results": [
                {
                    "Id": "s1",
                    "Name": "Breaking Bad",
                    "Type": "Series",
                    "ProductionYear": 2008,
                    "ProviderIds": {"Tvdb": "81189", "Tmdb": "1396", "Imdb": "tt0903747"},
                },
                {"Id": "s1e1", "Name": "Pilot", "Type": "Episode"},
                {"Id": "s1s1", "Name": "Season 1", "Type": "Season"},
                {"Id": "s2", "Name": "Untyped Show"},
                {"Id": "m3", "Name": "Stray Movie", "Type": "Movie"},
            ]
        },
    }
    requested: list[str] = []

    def library_items(request):
        library_id = json.loads(request.content)["libraryid"]
        requested.append(library_id)
        if library_id == "broken":
            return httpx2.Response(500, text="nope")
        return items[library_id]

    serve(
        monkeypatch,
        {("GET", "/api/getLibraries"): libraries, ("POST", "/api/getLibraryItems"): library_items},
    )
    client = Jellystat(URL, KEY)
    mapping = client.library_map()

    assert client.library_error is not None
    assert requested == ["movies", "shows", "broken"]
    assert set(mapping) == {"m1", "m2", "s1", "s2", "m3"}
    assert mapping["m1"] == {
        "title": "The Matrix",
        "year": 1999,
        "media_type": "movie",
        "tmdb_id": 603,
        "tvdb_id": 0,
        "imdb_id": "tt0133093",
    }
    assert mapping["m2"]["title"] == "Lowercase" and mapping["m2"]["year"] == 2001
    assert mapping["m2"]["tmdb_id"] == 42
    assert mapping["s1"] == {
        "title": "Breaking Bad",
        "year": 2008,
        "media_type": "tv",
        "tmdb_id": 1396,
        "tvdb_id": 81189,
        "imdb_id": "tt0903747",
    }
    assert mapping["s2"]["media_type"] == "tv"
    # An explicit Movie type beats the library's tv fallback.
    assert mapping["m3"]["media_type"] == "movie"


# --- provider_ids ---


def test_provider_ids_prefers_provider_ids():
    item = {"ProviderIds": {"Tmdb": "603", "Tvdb": "1", "Imdb": "tt0133093"}, "Path": "/x {tmdb-999}"}
    assert provider_ids(item) == {"tmdb_id": 603, "tvdb_id": 1, "imdb_id": "tt0133093"}


def test_provider_ids_accepts_long_key_names():
    item = {"ProviderIds": {"TheMovieDb": "11", "TheTvdb": "22"}}
    assert provider_ids(item) == {"tmdb_id": 11, "tvdb_id": 22, "imdb_id": ""}


def test_provider_ids_falls_back_to_guid_and_path():
    item = {"Guid": "tmdb-603 imdb tt0133093", "ProviderIds": {}}
    assert provider_ids(item) == {"tmdb_id": 603, "tvdb_id": 0, "imdb_id": "tt0133093"}
    assert provider_ids({"Path": "/tv/Show {tvdb-81189}"})["tvdb_id"] == 81189


def test_provider_ids_ignores_junk():
    assert provider_ids({"ProviderIds": "not a dict"}) == {"tmdb_id": 0, "tvdb_id": 0, "imdb_id": ""}
    assert provider_ids({"ProviderIds": {"Tmdb": "abc", "Tvdb": "x1"}}) == {"tmdb_id": 0, "tvdb_id": 0, "imdb_id": ""}
    assert provider_ids({}) == {"tmdb_id": 0, "tvdb_id": 0, "imdb_id": ""}


# --- play_title ---


def test_play_title_episode_uses_series():
    row = {"SeriesName": "Breaking Bad", "NowPlayingItemName": "Pilot"}
    assert play_title(row) == ("tv", "Breaking Bad")


def test_play_title_movie_uses_item_name():
    assert play_title({"NowPlayingItemName": "The Matrix", "SeriesName": None}) == ("movie", "The Matrix")
    assert play_title({"Name": "Heat"}) == ("movie", "Heat")
    assert play_title({"title": "Alien"}) == ("movie", "Alien")


def test_play_title_case_insensitive_and_blank_series():
    assert play_title({"seriesname": "Lost", "nowplayingitemname": "Pilot"}) == ("tv", "Lost")
    assert play_title({"SeriesName": "   ", "NowPlayingItemName": " Up "}) == ("movie", "Up")
    assert play_title({}) == ("movie", "")


# --- history paging ---


def test_history_pages_through_playback_activity(monkeypatch):
    rows = make_rows(450)
    seen = serve(monkeypatch, {("GET", "/stats/getPlaybackActivity"): paged(rows)})
    client = Jellystat(URL, KEY)
    progress: list[int] = []

    result = client.history(on_progress=progress.append)

    assert result == rows
    assert progress == [200, 400, 450]
    assert [page_args(r) for r in seen] == [(1, 200), (2, 200), (3, 200)]
    assert client.history_truncated is False


def test_history_stops_on_short_page_even_if_pages_says_more(monkeypatch):
    seen = serve(monkeypatch, {("GET", "/stats/getPlaybackActivity"): paged(make_rows(250), pages=50)})
    assert len(Jellystat(URL, KEY).history()) == 250
    assert len(seen) == 2


def test_history_stops_at_last_page(monkeypatch):
    seen = serve(monkeypatch, {("GET", "/stats/getPlaybackActivity"): paged(make_rows(400))})
    assert len(Jellystat(URL, KEY).history()) == 400
    assert len(seen) == 2


def test_history_cap_marks_truncated(monkeypatch):
    monkeypatch.setattr(js, "HISTORY_ROW_CAP", 400)
    seen = serve(monkeypatch, {("GET", "/stats/getPlaybackActivity"): endless})
    client = Jellystat(URL, KEY)

    assert len(client.history()) == 400
    assert client.history_truncated is True
    assert len(seen) == 2

    # The flag is per fetch, so a later complete fetch clears it.
    serve(monkeypatch, {("GET", "/stats/getPlaybackActivity"): paged(make_rows(10))})
    assert len(client.history()) == 10
    assert client.history_truncated is False


def test_history_cap_on_post_fallback_marks_truncated(monkeypatch):
    monkeypatch.setattr(js, "HISTORY_ROW_CAP", 400)
    serve(monkeypatch, {("POST", "/api/getHistory"): endless})
    client = Jellystat(URL, KEY)

    assert len(client.history()) == 400
    assert client.history_truncated is True


def test_history_reads_up_to_the_row_cap_then_marks_truncated(monkeypatch):
    calls = 0
    page = [{"Id": "x"}] * 200

    def fake_get(url, headers=None, params=None):
        nonlocal calls
        calls += 1
        return {"results": page, "pages": 10_000}

    monkeypatch.setattr(js, "json_get", fake_get)
    client = Jellystat(URL, KEY)
    rows = client.history()

    assert calls == 1000 and len(rows) == js.HISTORY_ROW_CAP
    assert client.history_truncated is True


def test_history_ending_exactly_on_the_cap_is_complete(monkeypatch):
    monkeypatch.setattr(js, "HISTORY_ROW_CAP", 400)
    serve(monkeypatch, {("GET", "/stats/getPlaybackActivity"): paged(make_rows(400))})
    client = Jellystat(URL, KEY)

    assert len(client.history()) == 400
    assert client.history_truncated is False


def test_history_falls_back_to_get_history_and_expands(monkeypatch):
    nested = [{"Id": "act-1", "ActivityDateInserted": "2024-01-01"}, {"Id": "act-2"}]
    rows = [{"UserId": "u1", "UserName": "carol", "NowPlayingItemName": "Heat", "results": json.dumps(nested)}]
    seen = serve(
        monkeypatch,
        {
            ("GET", "/stats/getPlaybackActivity"): {"results": []},
            ("GET", "/api/getHistory"): {"results": rows, "pages": 1},
        },
    )
    result = Jellystat(URL, KEY).history()

    assert [r["Id"] for r in result] == ["act-1", "act-2"]
    assert all(r["UserId"] == "u1" and r["NowPlayingItemName"] == "Heat" for r in result)
    assert all("results" not in r for r in result)
    assert [r.url.path for r in seen] == ["/stats/getPlaybackActivity", "/api/getHistory"]


def test_history_falls_back_to_post(monkeypatch):
    rows = make_rows(300)
    seen = serve(
        monkeypatch,
        {
            ("GET", "/stats/getPlaybackActivity"): httpx2.Response(500, text="err"),
            ("POST", "/api/getHistory"): paged(rows),
        },
    )
    progress: list[int] = []
    result = Jellystat(URL, KEY).history(on_progress=progress.append)

    assert result == rows
    assert progress == [200, 300]
    posts = [r for r in seen if r.method == "POST"]
    assert [json.loads(r.content) for r in posts] == [{"page": 1, "size": 200}, {"page": 2, "size": 200}]
    assert all(r.headers["x-api-token"] == KEY and "authorization" not in r.headers for r in posts)


def test_history_raises_last_error_when_every_route_fails(monkeypatch):
    serve(monkeypatch, {("POST", "/api/getHistory"): httpx2.Response(403, text="forbidden")})
    with pytest.raises(ServiceError) as caught:
        Jellystat(URL, KEY).history()
    assert caught.value.status == 403


def test_history_empty_everywhere_returns_empty(monkeypatch):
    serve(
        monkeypatch,
        {
            ("GET", "/stats/getPlaybackActivity"): [],
            ("GET", "/api/getHistory"): {"results": []},
            ("POST", "/api/getHistory"): httpx2.Response(200, content=b""),
        },
    )
    client = Jellystat(URL, KEY)
    assert client.history() == []
    assert client.history_truncated is False


def test_history_rows_resolve_to_user_id_not_activity_id(monkeypatch):
    rows = [{"UserId": "user-carol", "UserName": "carol", "results": [{"Id": "activity-1"}, {"Id": "activity-2"}]}]
    serve(monkeypatch, {("GET", "/api/getHistory"): rows})
    directory = UserDirectory()

    for row in Jellystat(URL, KEY).history():
        directory.ingest_jellystat(row)

    assert len(directory.people) == 1
    person = directory.people[0]
    assert person["jellystat_id"] == "user-carol"
    assert "jellystat:activity-1" not in person["aliases"]


# --- helpers ---


def test_expand_history_edge_cases():
    rows = [
        {"Id": "a", "results": "{not json"},
        {"Id": "b", "results": []},
        {"Id": "c", "UserId": "u", "results": [{"Id": "c1"}, "junk", {"UserId": "override"}]},
        {"Id": "d"},
    ]
    out = expand_history(rows)
    assert out[0] == {"Id": "a", "results": "{not json"}
    assert out[1] == {"Id": "b", "results": []}
    assert out[2] == {"Id": "c1", "UserId": "u"}
    assert out[3] == {"Id": "c", "UserId": "override"}
    assert out[4] == {"Id": "d"}
    assert len(out) == 5


@pytest.mark.parametrize(
    "data, expected",
    [
        (None, ([], 1)),
        ([{"a": 1}], ([{"a": 1}], 1)),
        ({"data": [{"a": 1}], "total_pages": 4}, ([{"a": 1}], 4)),
        ({"items": [], "pages": 0}, ([], 1)),
        ({"history": [{"a": 1}]}, ([{"a": 1}], 1)),
        ({"results": "nope", "pages": 2}, ([], 2)),
        ({"results": [], "pages": 2, "current_page": 5}, ([], 5)),
        ({"results": [], "pages": 3, "page": "x"}, ([], 3)),
    ],
)
def test_page_chunk_shapes(data, expected):
    assert _page_chunk(data) == expected
