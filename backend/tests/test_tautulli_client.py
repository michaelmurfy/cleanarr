from __future__ import annotations

import pytest

from app.services import tautulli
from app.services.http import ServiceError
from app.services.tautulli import (
    Tautulli,
    as_int,
    parse_ids,
    pick_live_rating_key,
    rating_key_score,
)


class FakeApi:
    """Stands in for json_get; handlers are keyed on the Tautulli `cmd` param."""

    def __init__(self, monkeypatch, handlers):
        self.handlers = handlers
        self.calls: list[tuple[str, dict]] = []
        monkeypatch.setattr(tautulli, "json_get", self)

    def __call__(self, url, headers=None, params=None):
        self.calls.append((url, dict(params or {})))
        handler = self.handlers[params["cmd"]]
        return handler(params) if callable(handler) else handler

    def cmds(self):
        return [params["cmd"] for _, params in self.calls]


def ok(data):
    return {"response": {"result": "success", "data": data}}


def paged(total, wrap=True):
    def handler(params):
        start, length = params["start"], params["length"]
        chunk = [{"id": i} for i in range(start, min(start + length, total))]
        return ok({"recordsFiltered": total, "data": chunk} if wrap else chunk)

    return handler


# as_int


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (None, 0),
        ("", 0),
        (False, 0),
        ("abc", 0),
        ([1], 0),
        ({}, 0),
        (float("nan"), 0),
        ("12", 12),
        ("12.9", 12),
        (7.6, 7),
        ("-3", -3),
        (True, 1),
        ("1e3", 1000),
    ],
)
def test_as_int(value, expected):
    assert as_int(value) == expected


def test_as_int_custom_default():
    assert as_int(None, 9) == 9
    assert as_int("junk", -1) == -1
    assert as_int("4", 9) == 4


@pytest.mark.xfail(
    strict=True,
    reason="as_int catches TypeError/ValueError but not OverflowError, so an infinite value raises",
)
def test_as_int_infinite_value_returns_default():
    assert as_int("1e999") == 0


# parse_ids


@pytest.mark.parametrize(
    ("blob", "expected"),
    [
        ("tmdb://603", {"tmdb_id": 603, "tvdb_id": 0, "imdb_id": ""}),
        ("tvdb://81189", {"tmdb_id": 0, "tvdb_id": 81189, "imdb_id": ""}),
        ("imdb://tt0133093", {"tmdb_id": 0, "tvdb_id": 0, "imdb_id": "tt0133093"}),
        ("com.plexapp.agents.themoviedb://603?lang=en", {"tmdb_id": 603, "tvdb_id": 0, "imdb_id": ""}),
        ("com.plexapp.agents.thetvdb://81189/1/2?lang=en", {"tmdb_id": 0, "tvdb_id": 81189, "imdb_id": ""}),
        ("thetvdb://series/81189", {"tmdb_id": 0, "tvdb_id": 81189, "imdb_id": ""}),
        ("com.plexapp.agents.imdb://tt0133093?lang=en", {"tmdb_id": 0, "tvdb_id": 0, "imdb_id": "tt0133093"}),
        ("plex://movie/5d776825880197001ec967c4", {"tmdb_id": 0, "tvdb_id": 0, "imdb_id": ""}),
        ("", {"tmdb_id": 0, "tvdb_id": 0, "imdb_id": ""}),
        (None, {"tmdb_id": 0, "tvdb_id": 0, "imdb_id": ""}),
        ([], {"tmdb_id": 0, "tvdb_id": 0, "imdb_id": ""}),
    ],
)
def test_parse_ids(blob, expected):
    assert parse_ids(blob) == expected


def test_parse_ids_plex_guid_list():
    guids = ["imdb://tt0944947", "tmdb://1399", "tvdb://121361"]
    assert parse_ids(guids) == {"tmdb_id": 1399, "tvdb_id": 121361, "imdb_id": "tt0944947"}


def test_parse_ids_guid_dicts_are_stringified():
    guids = [{"id": "tmdb://1399"}, {"id": "tvdb://121361"}]
    assert parse_ids(guids) == {"tmdb_id": 1399, "tvdb_id": 121361, "imdb_id": ""}


def test_parse_ids_short_imdb_id_ignored():
    assert parse_ids("imdb://tt123")["imdb_id"] == ""


# pick_live_rating_key


def row(key, **extra):
    return {"rating_key": key, **extra}


def test_pick_live_rating_key_empty():
    assert pick_live_rating_key({}, lambda key: True) == ""
    assert pick_live_rating_key({"a": {"rating_key": ""}, "b": {}}, lambda key: True) == ""


def test_pick_live_rating_key_single_live_row_skips_exists_check():
    def exists(key):
        raise AssertionError("should not be called")

    options = {"x": row("10", in_library=True, file_size=500)}
    assert pick_live_rating_key(options, exists) == "10"


def test_pick_live_rating_key_single_row_with_thumb_counts_as_live():
    options = {"x": row("10", in_library=True, thumb="/library/metadata/10/thumb")}
    assert pick_live_rating_key(options, lambda key: pytest.fail("no check")) == "10"


def test_pick_live_rating_key_single_row_not_in_library_is_checked():
    seen = []
    options = {"x": row("10", file_size=500)}
    assert pick_live_rating_key(options, lambda key: seen.append(key) or False) == ""
    assert seen == ["10"]


def test_pick_live_rating_key_single_row_in_library_without_file_is_checked():
    options = {"x": row("10", in_library=True)}
    assert pick_live_rating_key(options, lambda key: True) == "10"
    assert pick_live_rating_key(options, lambda key: False) == ""


def test_pick_live_rating_key_prefers_live_key_over_first_hit():
    # The first (stale) history hit is deleted from Plex; the library copy is live.
    options = {
        "stale": row("5", last_played=999, play_count=40),
        "live": row("8", in_library=True, file_size=100),
    }
    seen = []

    def exists(key):
        seen.append(key)
        return key == "8"

    assert pick_live_rating_key(options, exists) == "8"
    assert seen == ["8"]


def test_pick_live_rating_key_falls_back_when_top_choice_is_gone():
    options = {
        "a": row("20", in_library=True, file_size=100),
        "b": row("10", in_library=True, file_size=100),
    }
    seen = []

    def exists(key):
        seen.append(key)
        return key == "10"

    assert pick_live_rating_key(options, exists) == "10"
    assert seen == ["20", "10"]


def test_pick_live_rating_key_none_exist():
    options = {"a": row("1"), "b": row("2")}
    assert pick_live_rating_key(options, lambda key: False) == ""


def test_rating_key_score_order():
    scores = [
        rating_key_score(row("1", in_library=True)),
        rating_key_score(row("1", thumb="t")),
        rating_key_score(row("99")),
    ]
    assert scores == sorted(scores, reverse=True)
    assert rating_key_score({}) == (0, 0, 0, 0, 0, 0)
    assert rating_key_score(row("7", file_size="10", last_played="3", play_count=2, added_at="1")) == (
        0,
        1,
        7,
        3,
        2,
        1,
    )


# _cmd / test


def test_cmd_sends_api_key_and_strips_trailing_slash(monkeypatch):
    api = FakeApi(monkeypatch, {"arnold": ok("I'll be back")})
    client = Tautulli("http://tautulli:8181/", "secret")
    assert client.test() == "I'll be back"
    assert api.calls == [("http://tautulli:8181/api/v2", {"apikey": "secret", "cmd": "arnold"})]


def test_test_returns_ok_when_no_data(monkeypatch):
    FakeApi(monkeypatch, {"arnold": {"response": {"result": "success"}}})
    assert Tautulli("http://t", "k").test() == "ok"


def test_cmd_error_result_raises_message(monkeypatch):
    FakeApi(monkeypatch, {"arnold": {"response": {"result": "error", "message": "Invalid apikey"}}})
    with pytest.raises(RuntimeError, match="Invalid apikey"):
        Tautulli("http://t", "bad").test()


def test_cmd_error_result_without_message(monkeypatch):
    FakeApi(monkeypatch, {"arnold": {"response": {"result": "error"}}})
    with pytest.raises(RuntimeError, match="Tautulli error"):
        Tautulli("http://t", "k").test()


@pytest.mark.parametrize("payload", [None, {}, {"response": None}, {"response": {}}])
def test_cmd_empty_payload_returns_none(monkeypatch, payload):
    FakeApi(monkeypatch, {"get_users": payload})
    assert Tautulli("http://t", "k")._cmd("get_users") is None


def test_http_error_propagates(monkeypatch):
    def boom(params):
        raise ServiceError("http", "http://t/api/v2 returned 500", 500)

    FakeApi(monkeypatch, {"get_users": boom})
    with pytest.raises(ServiceError):
        Tautulli("http://t", "k").users()


# users


def test_users_list(monkeypatch):
    FakeApi(monkeypatch, {"get_users": ok([{"user_id": 1, "username": "alice"}])})
    assert Tautulli("http://t", "k").users() == [{"user_id": 1, "username": "alice"}]


@pytest.mark.parametrize(
    ("data", "expected"),
    [
        ({"data": [{"user_id": 2}]}, [{"user_id": 2}]),
        ({"users": [{"user_id": 3}]}, [{"user_id": 3}]),
        ({"data": "nope"}, []),
        ({}, []),
        (None, []),
        ("weird", []),
    ],
)
def test_users_shapes(monkeypatch, data, expected):
    FakeApi(monkeypatch, {"get_users": ok(data)})
    assert Tautulli("http://t", "k").users() == expected


# history


def test_history_single_page(monkeypatch):
    api = FakeApi(monkeypatch, {"get_history": paged(3)})
    client = Tautulli("http://t", "k")
    assert [r["id"] for r in client.history()] == [0, 1, 2]
    assert client.history_truncated is False
    assert api.calls[0][1] == {"apikey": "k", "cmd": "get_history", "start": 0, "length": 1000}


def test_history_pages_until_short_chunk(monkeypatch):
    api = FakeApi(monkeypatch, {"get_history": paged(2500)})
    progress = []
    client = Tautulli("http://t", "k")
    rows = client.history(on_progress=progress.append)
    assert len(rows) == 2500
    assert [r["id"] for r in rows[:2]] == [0, 1] and rows[-1]["id"] == 2499
    assert [params["start"] for _, params in api.calls] == [0, 1000, 2000]
    assert progress == [1000, 2000, 2500]
    assert client.history_truncated is False


def test_history_exact_multiple_fetches_empty_last_page(monkeypatch):
    api = FakeApi(monkeypatch, {"get_history": paged(2000)})
    client = Tautulli("http://t", "k")
    assert len(client.history()) == 2000
    assert [params["start"] for _, params in api.calls] == [0, 1000, 2000]
    assert client.history_truncated is False


def test_history_accepts_bare_list(monkeypatch):
    FakeApi(monkeypatch, {"get_history": paged(4, wrap=False)})
    assert len(Tautulli("http://t", "k").history()) == 4


@pytest.mark.parametrize("data", [None, {}, {"data": None}, []])
def test_history_empty(monkeypatch, data):
    progress = []
    client = Tautulli("http://t", "k")
    FakeApi(monkeypatch, {"get_history": ok(data)})
    assert client.history(on_progress=progress.append) == []
    assert progress == [0]
    assert client.history_truncated is False


def test_history_cap_marks_truncated(monkeypatch):
    monkeypatch.setattr(tautulli, "HISTORY_ROW_CAP", 3000)
    api = FakeApi(monkeypatch, {"get_history": paged(10_000)})
    client = Tautulli("http://t", "k")
    rows = client.history()
    assert len(rows) == 3000
    assert len(api.calls) == 3
    assert client.history_truncated is True


def test_history_truncated_resets_on_next_run(monkeypatch):
    monkeypatch.setattr(tautulli, "HISTORY_ROW_CAP", 1000)
    client = Tautulli("http://t", "k")
    FakeApi(monkeypatch, {"get_history": paged(5000)})
    client.history()
    assert client.history_truncated is True
    FakeApi(monkeypatch, {"get_history": paged(10)})
    assert len(client.history()) == 10
    assert client.history_truncated is False


def test_history_default_cap_is_large():
    assert tautulli.HISTORY_ROW_CAP == 100_000


def test_history_error_raises(monkeypatch):
    FakeApi(monkeypatch, {"get_history": {"response": {"result": "error", "message": "db locked"}}})
    with pytest.raises(RuntimeError, match="db locked"):
        Tautulli("http://t", "k").history()


# libraries / library_media


@pytest.mark.parametrize(("data", "expected"), [([{"section_id": 1}], [{"section_id": 1}]), (None, []), ({"x": 1}, [])])
def test_libraries(monkeypatch, data, expected):
    FakeApi(monkeypatch, {"get_libraries": ok(data)})
    assert Tautulli("http://t", "k").libraries() == expected


def test_library_media_pages(monkeypatch):
    api = FakeApi(monkeypatch, {"get_library_media_info": paged(1200)})
    rows = Tautulli("http://t", "k").library_media(4)
    assert len(rows) == 1200
    assert [(p["section_id"], p["start"]) for _, p in api.calls] == [(4, 0), (4, 1000)]


def test_library_media_bare_list_and_empty(monkeypatch):
    FakeApi(monkeypatch, {"get_library_media_info": paged(2, wrap=False)})
    assert len(Tautulli("http://t", "k").library_media(1)) == 2
    FakeApi(monkeypatch, {"get_library_media_info": ok(None)})
    assert Tautulli("http://t", "k").library_media(1) == []


# metadata


@pytest.mark.parametrize(
    "data",
    [{"rating_key": "10"}, {"title": "The Matrix"}, {"guid": "plex://movie/abc"}],
)
def test_metadata_returns_dict(monkeypatch, data):
    api = FakeApi(monkeypatch, {"get_metadata": ok(data)})
    assert Tautulli("http://t", "k").metadata(10) == data
    assert api.calls[0][1]["rating_key"] == "10"


@pytest.mark.parametrize("data", [{}, None, [], {"year": 1999}, "gone"])
def test_metadata_missing_returns_none(monkeypatch, data):
    FakeApi(monkeypatch, {"get_metadata": ok(data)})
    assert Tautulli("http://t", "k").metadata("10") is None


def test_metadata_swallows_errors(monkeypatch):
    FakeApi(monkeypatch, {"get_metadata": {"response": {"result": "error", "message": "not found"}}})
    assert Tautulli("http://t", "k").metadata("10") is None

    def boom(params):
        raise ServiceError("http", "500", 500)

    FakeApi(monkeypatch, {"get_metadata": boom})
    assert Tautulli("http://t", "k").metadata("10") is None


# rating_map


def test_rating_map(monkeypatch):
    media = {
        1: [
            {
                "rating_key": 101,
                "title": "The Matrix",
                "year": 1999,
                "guid": "com.plexapp.agents.imdb://tt0133093?lang=en",
                "play_count": "3",
                "last_played": "1700000000",
                "added_at": 1600000000,
                "file_size": "123456",
                "thumb": "/library/metadata/101/thumb",
            },
            {"rating_key": "", "title": "No key"},
            {"rating_key": 102, "title": "Season 1", "media_type": "season"},
            {"rating_key": 103, "title": "Episode", "media_type": "Episode"},
        ],
        2: [
            {
                "rating_key": "201",
                "title": "Game of Thrones",
                "media_type": "show",
                "guids": ["tmdb://1399", "tvdb://121361"],
            },
            {"title": "Untitled", "rating_key": "202", "media_type": "photo"},
        ],
    }
    api = FakeApi(
        monkeypatch,
        {
            "get_libraries": ok(
                [
                    {"section_id": 1, "section_type": "movie"},
                    {"section_id": 2, "section_type": "show"},
                    {"section_type": "artist"},  # no section_id: skipped
                ]
            ),
            "get_library_media_info": lambda params: ok({"data": media[params["section_id"]]}),
        },
    )
    mapping = Tautulli("http://t", "k").rating_map()
    assert set(mapping) == {"101", "201"}
    assert mapping["101"] == {
        "tmdb_id": 0,
        "tvdb_id": 0,
        "imdb_id": "tt0133093",
        "title": "The Matrix",
        "year": 1999,
        "media_type": "movie",
        "play_count": 3,
        "last_played": 1700000000,
        "added_at": 1600000000,
        "file_size": 123456,
        "thumb": "/library/metadata/101/thumb",
        "in_library": True,
    }
    assert mapping["201"] == {
        "tmdb_id": 1399,
        "tvdb_id": 121361,
        "imdb_id": "",
        "title": "Game of Thrones",
        "year": None,
        "media_type": "show",
        "play_count": 0,
        "last_played": 0,
        "added_at": 0,
        "file_size": 0,
        "thumb": "",
        "in_library": True,
    }
    assert api.cmds() == ["get_libraries", "get_library_media_info", "get_library_media_info"]


def test_rating_map_skips_by_library_section_type(monkeypatch):
    FakeApi(
        monkeypatch,
        {
            "get_libraries": ok([{"section_id": 5, "section_type": "photo"}]),
            "get_library_media_info": ok({"data": [{"rating_key": "1", "title": "Holiday"}]}),
        },
    )
    assert Tautulli("http://t", "k").rating_map() == {}


def test_rating_map_no_libraries(monkeypatch):
    api = FakeApi(monkeypatch, {"get_libraries": ok(None)})
    assert Tautulli("http://t", "k").rating_map() == {}
    assert api.cmds() == ["get_libraries"]
