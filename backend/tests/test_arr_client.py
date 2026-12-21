from __future__ import annotations

import json

import httpx2
import pytest

from app.services import http
from app.services.arr import Radarr, Sonarr, movie_availability, pick_rating, poster_from, series_availability
from app.services.http import ServiceError

KEY = "arr-key"


@pytest.fixture
def fake_arr(monkeypatch):
    """Route every outbound call through a MockTransport; tests set `routes[(method, path)]`."""
    seen: list[httpx2.Request] = []
    routes: dict[tuple[str, str], httpx2.Response] = {}

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append(request)
        return routes.get((request.method, request.url.path), httpx2.Response(404, text="no route"))

    real = httpx2.Client
    monkeypatch.setattr(http.httpx2, "Client", lambda **kw: real(transport=httpx2.MockTransport(handler), **kw))
    return routes, seen


def _json(status: int, body) -> httpx2.Response:
    return httpx2.Response(status, content=json.dumps(body).encode(), headers={"content-type": "application/json"})


# --- poster_from ---


def test_poster_prefers_remote_url():
    images = [{"coverType": "poster", "url": "/local.jpg", "remoteUrl": "https://img/remote.jpg"}]
    assert poster_from(images) == "https://img/remote.jpg"


def test_poster_falls_back_to_url():
    assert poster_from([{"coverType": "poster", "url": "/local.jpg", "remoteUrl": ""}]) == "/local.jpg"


def test_poster_skips_non_poster_and_matches_case_insensitively():
    images = [
        {"coverType": "fanart", "remoteUrl": "https://img/fanart.jpg"},
        {"coverType": None, "remoteUrl": "https://img/none.jpg"},
        {"coverType": "Poster", "remoteUrl": "https://img/poster.jpg"},
    ]
    assert poster_from(images) == "https://img/poster.jpg"


@pytest.mark.parametrize(
    "images",
    [None, [], [{"coverType": "banner", "url": "/b.jpg"}], [{"coverType": "poster"}]],
)
def test_poster_missing_returns_empty(images):
    assert poster_from(images) == ""


# --- movie_availability ---


@pytest.mark.parametrize(
    "movie, expected",
    [
        (None, "requested"),
        ({}, "requested"),
        ({"hasFile": True}, "downloaded"),
        ({"hasFile": False, "movieFile": {"id": 3}}, "downloaded"),
        ({"hasFile": False, "sizeOnDisk": 1024}, "downloaded"),
        ({"hasFile": False, "sizeOnDisk": 0, "movieFile": {}}, "requested"),
        ({"sizeOnDisk": None}, "requested"),
    ],
)
def test_movie_availability(movie, expected):
    assert movie_availability(movie) == expected


# --- series_availability ---


@pytest.mark.parametrize(
    "show, expected",
    [
        (None, "requested"),
        ({}, "requested"),
        ({"statistics": {"episodeFileCount": 0, "sizeOnDisk": 0, "episodeCount": 10}}, "requested"),
        ({"statistics": {"episodeFileCount": 10, "episodeCount": 10, "percentOfEpisodes": 100}}, "downloaded"),
        ({"statistics": {"episodeFileCount": 4, "episodeCount": 10}}, "partial"),
        # No aired count: fall back to Sonarr's percentage.
        ({"statistics": {"episodeFileCount": 4, "percentOfEpisodes": 40.0}}, "partial"),
        ({"statistics": {"episodeFileCount": 4, "percentOfEpisodes": "n/a"}}, "downloaded"),
        ({"statistics": {"episodeFileCount": 4}}, "downloaded"),
        # Size alone (top-level fallback) counts as something on disk.
        ({"sizeOnDisk": 5000, "statistics": {}}, "downloaded"),
        ({"sizeOnDisk": 5000, "statistics": {"episodeCount": 3}}, "partial"),
    ],
)
def test_series_availability(show, expected):
    assert series_availability(show) == expected


# --- pick_rating ---


def test_rating_empty():
    assert pick_rating(None) == (None, 0, "")
    assert pick_rating({}) == (None, 0, "")


def test_rating_top_level_value_wins():
    assert pick_rating({"value": 7.25, "votes": 300, "imdb": {"value": 9.0, "votes": 5}}) == (7.25, 300, "arr")


def test_rating_zero_top_level_falls_through_to_sources():
    assert pick_rating({"value": 0, "votes": 10, "tmdb": {"value": 6.44, "votes": 12}}) == (6.4, 12, "tmdb")


def test_rating_source_preference_imdb_first():
    ratings = {
        "tmdb": {"value": 6.0, "votes": 50},
        "imdb": {"value": 8.12, "votes": 1000},
        "trakt": {"value": 7.0, "votes": 20},
    }
    assert pick_rating(ratings) == (8.1, 1000, "imdb")


def test_rating_skips_zero_and_non_numeric_sources():
    ratings = {
        "imdb": {"value": 0, "votes": 0},
        "tmdb": {"value": "7.5", "votes": 3},
        "trakt": {"value": 6.66},
    }
    assert pick_rating(ratings) == (6.7, 0, "trakt")


@pytest.mark.parametrize(
    "source, value, expected",
    [("rottenTomatoes", 87, 8.7), ("metacritic", 64, 6.4), ("metacritic", 9, 9.0)],
)
def test_rating_percent_sources_scaled_to_ten(source, value, expected):
    assert pick_rating({source: {"value": value, "votes": None}}) == (expected, 0, source)


def test_rating_no_usable_source():
    assert pick_rating({"imdb": None, "tmdb": {}, "votes": 9}) == (None, 0, "")


# --- Radarr / Sonarr HTTP ---


def test_radarr_movies_sends_key_and_strips_trailing_slash(fake_arr):
    routes, seen = fake_arr
    routes[("GET", "/api/v3/movie")] = _json(200, [{"id": 1, "title": "Heat"}])
    assert Radarr("https://radarr.example/", KEY).movies() == [{"id": 1, "title": "Heat"}]
    assert str(seen[0].url) == "https://radarr.example/api/v3/movie"
    assert seen[0].headers["X-Api-Key"] == KEY


def test_sonarr_series(fake_arr):
    routes, seen = fake_arr
    routes[("GET", "/api/v3/series")] = _json(200, [{"id": 7, "title": "Severance"}])
    assert Sonarr("https://sonarr.example", KEY).series() == [{"id": 7, "title": "Severance"}]
    assert seen[0].headers["X-Api-Key"] == KEY


@pytest.mark.parametrize("response", [_json(200, {"error": "nope"}), httpx2.Response(200, content=b"")])
def test_list_calls_ignore_non_list_bodies(fake_arr, response):
    routes, _ = fake_arr
    routes[("GET", "/api/v3/movie")] = response
    routes[("GET", "/api/v3/series")] = response
    assert Radarr("https://radarr.example", KEY).movies() == []
    assert Sonarr("https://sonarr.example", KEY).series() == []


def test_status_returns_version_or_ok(fake_arr):
    routes, _ = fake_arr
    routes[("GET", "/api/v3/system/status")] = _json(200, {"version": "5.2.6"})
    assert Radarr("https://radarr.example", KEY).test() == "5.2.6"
    routes[("GET", "/api/v3/system/status")] = _json(200, {})
    assert Sonarr("https://sonarr.example", KEY).test() == "ok"


def test_radarr_delete_defaults(fake_arr):
    routes, seen = fake_arr
    routes[("DELETE", "/api/v3/movie/42")] = httpx2.Response(200, content=b"")
    assert Radarr("https://radarr.example", KEY).delete(42) is None
    request = seen[0]
    assert request.method == "DELETE"
    assert dict(request.url.params) == {"deleteFiles": "true", "addImportExclusion": "false"}
    assert request.headers["X-Api-Key"] == KEY


def test_radarr_delete_keep_files_and_exclude(fake_arr):
    routes, seen = fake_arr
    routes[("DELETE", "/api/v3/movie/42")] = httpx2.Response(204)
    Radarr("https://radarr.example", KEY).delete(42, delete_files=False, exclude=True)
    assert dict(seen[0].url.params) == {"deleteFiles": "false", "addImportExclusion": "true"}


def test_sonarr_delete_uses_import_list_exclusion(fake_arr):
    # Sonarr names the flag addImportListExclusion, unlike Radarr's addImportExclusion.
    routes, seen = fake_arr
    routes[("DELETE", "/api/v3/series/9")] = httpx2.Response(200, content=b"")
    Sonarr("https://sonarr.example", KEY).delete(9, exclude=True)
    assert seen[0].url.path == "/api/v3/series/9"
    assert dict(seen[0].url.params) == {"deleteFiles": "true", "addImportListExclusion": "true"}


def test_list_error_raises_service_error(fake_arr):
    routes, _ = fake_arr
    routes[("GET", "/api/v3/movie")] = httpx2.Response(401, text="Unauthorized")
    with pytest.raises(ServiceError) as err:
        Radarr("https://radarr.example", KEY).movies()
    assert err.value.status == 401


def test_status_error_raises_service_error(fake_arr):
    routes, _ = fake_arr
    routes[("GET", "/api/v3/system/status")] = httpx2.Response(500)
    with pytest.raises(ServiceError) as err:
        Sonarr("https://sonarr.example", KEY).test()
    assert err.value.status == 500


def test_delete_error_includes_body_snippet(fake_arr):
    routes, _ = fake_arr
    routes[("DELETE", "/api/v3/series/9")] = httpx2.Response(404, text="Series not found")
    with pytest.raises(ServiceError) as err:
        Sonarr("https://sonarr.example", KEY).delete(9)
    assert err.value.status == 404
    assert "Series not found" in str(err.value)
