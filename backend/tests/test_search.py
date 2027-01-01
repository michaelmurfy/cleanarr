import json

import pytest

from app.db import connect
from app.logs import add_log
from app.match import matches_search


@pytest.mark.parametrize(
    "query,title,year",
    [
        ("matrix the", "The Matrix", 1999),
        ("spiderman", "Spider-Man", 2002),
        ("spider man", "Spider-Man", 2002),
        ("spider-man", "Spiderman", 2002),
        ("amelie", "Amélie", 2001),
        ("AMÉLIE", "Amelie", 2001),
        ("dune 2021", "Dune", 2021),
        ("blade runner 2049", "Blade Runner 2049", 2017),
        ("1917", "1917", 2019),
        ("schindlers list", "Schindler's List", 1993),
        ("fast and furious", "Fast & Furious", 2009),
        ("walle", "WALL·E", 2008),
        ("soren", "Søren", None),
        ("千と千尋", "千と千尋の神隠し", 2001),
        ("ガン", "ガンダム", 1979),
        ("?", "Who?", None),
    ],
)
def test_search_finds(query, title, year):
    assert matches_search(query, title, year=year)


@pytest.mark.parametrize(
    "query,title,year",
    [
        ("dune 1984", "Dune", 2021),
        ("20", "Dune", 2021),
        ("matrix reloaded", "The Matrix", 1999),
        ("theman", "The Man", None),
        ("カン", "ガンダム", None),
        ("東京", "千と千尋の神隠し", None),
        ("0", "Dune", 0),
    ],
)
def test_search_rejects(query, title, year):
    assert not matches_search(query, title, year=year)


def add(tmdb_id, title, *, year=2000, size=1000, requester="", watchers=()):
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO media (media_type, tmdb_id, title, year, size_bytes, requested_by, watchers_json)
            VALUES ('movie', ?, ?, ?, ?, ?, ?)
            """,
            (tmdb_id, title, year, size, requester, json.dumps([{"user": name, "plays": 1} for name in watchers])),
        )


def setup_function():
    with connect() as conn:
        for table in ("media", "whitelist", "unmatched", "people", "logs"):
            conn.execute(f"DELETE FROM {table}")


def test_title_matches_lead_and_keep_the_chosen_sort(auth_client):
    add(1, "Big Fish", size=9000, requester="Robin")
    add(2, "Robin Hood", size=10)
    add(3, "Christopher Robin", size=500)
    add(4, "Heat", size=20000, watchers=["robin", "sam"])
    add(5, "Unrelated", size=99999)

    items = auth_client.get("/api/library?q=robin&sort=size").json()["items"]

    assert [item["title"] for item in items] == ["Christopher Robin", "Robin Hood", "Heat", "Big Fish"]
    assert "match_requester" not in items[0] and "match_watchers" not in items[0]
    assert (items[2]["match_requester"], items[2]["match_watchers"]) == ("", ["robin"])
    assert (items[3]["match_requester"], items[3]["match_watchers"]) == ("Robin", [])


def test_words_can_span_title_and_requester(auth_client):
    add(1, "The Matrix", year=1999, requester="Robin", watchers=["sam"])

    (item,) = auth_client.get("/api/library", params={"q": "matrix robin 1999"}).json()["items"]

    assert (item["match_requester"], item["match_watchers"]) == ("Robin", [])


def test_protected_titles_stay_hidden_from_search(auth_client):
    add(1, "Amélie")
    with connect() as conn:
        conn.execute("INSERT INTO whitelist (match_type, pattern, created_at) VALUES ('title', 'Amélie', 0)")

    body = auth_client.get("/api/library?q=amelie").json()
    assert body["items"] == [] and body["stats"]["whitelisted"] == 1
    assert len(auth_client.get("/api/library?q=amelie&watched=protected").json()["items"]) == 1


def test_unmatched_and_users_share_the_matching(auth_client):
    with connect() as conn:
        conn.execute("INSERT INTO unmatched (source, title, year) VALUES ('seerr', 'Spider-Man: Homecoming', 2017)")
        conn.execute(
            "INSERT INTO people (canonical, display_name, aliases_json) VALUES ('z', 'Zoë Example', '[\"zee\"]')"
        )

    assert auth_client.get("/api/unmatched", params={"q": "homecoming spiderman 2017"}).json()["total"] == 1
    assert auth_client.get("/api/unmatched", params={"q": "homecoming 2016"}).json()["total"] == 0
    assert len(auth_client.get("/api/users", params={"q": "example zoe"}).json()["items"]) == 1
    assert len(auth_client.get("/api/users", params={"q": "zee"}).json()["items"]) == 1


def test_log_search_takes_words_in_any_order_and_literal_wildcards(auth_client):
    add_log("Deleted The Matrix", actor="robin")
    add_log("Synced 100% of titles")

    def found(q):
        return [item["message"] for item in auth_client.get("/api/logs", params={"q": q}).json()["items"]]

    assert found("matrix robin") == ["Deleted The Matrix"]
    assert found("%") == ["Synced 100% of titles"]
    assert found("_") == []
