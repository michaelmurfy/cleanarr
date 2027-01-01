import json

import pytest

from app import sync
from app.db import connect, init_db, set_setting

T0 = 7200 * 236_112  # 1_700_006_400, a multiple of 7200
DAY = 24 * 3600
REAL_RUN_AUTO_DELETE = sync.run_auto_delete
TABLES = ("media", "people", "unmatched", "unmatched_ignored", "match_ignored", "whitelist")


class FakeRadarr:
    def __init__(self, movies):
        self._movies = movies

    def movies(self):
        return list(self._movies)


class FakeSonarr:
    def __init__(self, shows):
        self._shows = shows

    def series(self):
        return list(self._shows)


class FakeHistory:
    """Stands in for Tautulli, Tracearr and Jellystat clients."""

    def __init__(self, rows=(), *, users=(), truncated=False, mapping=None, map_error=None, users_error=None):
        self.rows = list(rows)
        self._users = list(users)
        self.history_truncated = truncated
        self.mapping = mapping or {}
        self.map_error = map_error
        self.users_error = users_error
        self.metadata_calls = []

    def users(self):
        if self.users_error:
            raise self.users_error
        return list(self._users)

    def history(self, on_progress=None):
        if on_progress:
            on_progress(len(self.rows))
        return list(self.rows)

    def _map(self):
        if self.map_error:
            raise self.map_error
        return dict(self.mapping)

    rating_map = _map
    library_map = _map

    def metadata(self, rating_key):
        self.metadata_calls.append(rating_key)
        return {}


class FakeSeerr:
    def __init__(self, *, requests=(), media=(), blocklist=(), users=(), details=None):
        self._requests = list(requests)
        self._media = list(media)
        self._blocklist = list(blocklist)
        self._users = list(users)
        self.details = details or {}
        self.detail_calls = []

    def users(self):
        return list(self._users)

    def requests(self):
        return list(self._requests)

    def media(self):
        return list(self._media)

    def blocklist(self):
        return list(self._blocklist)

    def detail(self, media_type, tmdb_id):
        self.detail_calls.append((media_type, tmdb_id))
        return self.details.get(tmdb_id, {})


def _clear():
    with connect() as conn:
        for table in TABLES:
            conn.execute(f"DELETE FROM {table}")


@pytest.fixture
def world(monkeypatch):
    """Every service unconfigured; tests plug fakes in with world(name=client)."""
    init_db()
    _clear()
    for name in ("tautulli", "jellystat", "tracearr", "seerr", "radarr", "radarr_4k", "sonarr"):
        monkeypatch.setattr(sync, name, lambda: None)
    monkeypatch.setattr(sync, "warm_cache", lambda: None)
    histories = []
    monkeypatch.setattr(sync, "run_auto_delete", lambda history=None: histories.append(history))

    def plug(**clients):
        for name, client in clients.items():
            monkeypatch.setattr(sync, name, lambda client=client: client)

    plug.histories = histories
    yield plug
    _clear()
    sync.reset_job()


def movie(tmdb_id, title, *, id=1, size=1_000, has_file=True, added=None, year=1999):
    return {
        "id": id,
        "tmdbId": tmdb_id,
        "title": title,
        "year": year,
        "sizeOnDisk": size,
        "hasFile": has_file,
        "added": added,
    }


MATRIX = movie(603, "The Matrix")


def tautulli_play(user, ts, tmdb_id=603, title="The Matrix"):
    return {"media_type": "movie", "rating_key": "1", "guid": f"tmdb://{tmdb_id}", "user": user, "title": title, "date": ts}


def tracearr_play(user, ts, tmdb_id=603, title="The Matrix"):
    return {"mediaType": "movie", "tmdbId": tmdb_id, "user": user, "title": title, "viewedAt": ts}


def jellystat_play(user, ts, item_id="j1"):
    return {"NowPlayingItemId": item_id, "NowPlayingItemName": "The Matrix", "UserName": user, "ActivityDateInserted": ts}


JELLY_MAP = {"j1": {"media_type": "movie", "tmdb_id": 603, "title": "The Matrix", "year": 1999}}


def media_rows():
    with connect() as conn:
        return {row["title"]: dict(row) for row in conn.execute("SELECT * FROM media").fetchall()}


def unmatched_rows():
    with connect() as conn:
        return {row["title"]: dict(row) for row in conn.execute("SELECT * FROM unmatched").fetchall()}


def plays_for(title="The Matrix"):
    return media_rows()[title]["play_count"]


# Play dedup


def test_same_play_in_two_sources_counts_once(world):
    world(
        radarr=FakeRadarr([MATRIX]),
        tautulli=FakeHistory([tautulli_play("alice", T0 + 100)]),
        tracearr=FakeHistory([tracearr_play("alice", T0 + 700)]),
    )
    sync._run_sync()

    row = media_rows()["The Matrix"]
    assert row["play_count"] == 1
    assert row["watcher_count"] == 1


def test_different_people_watching_count_separately(world):
    world(
        radarr=FakeRadarr([MATRIX]),
        tautulli=FakeHistory([tautulli_play("alice", T0 + 100)]),
        tracearr=FakeHistory([tracearr_play("bob", T0 + 200)]),
    )
    sync._run_sync()

    row = media_rows()["The Matrix"]
    assert row["play_count"] == 2
    assert row["watcher_count"] == 2
    assert sorted(json.loads(row["sources_json"])) == ["tautulli", "tracearr"]


def test_plays_far_apart_count_twice(world):
    world(
        radarr=FakeRadarr([MATRIX]),
        tautulli=FakeHistory([tautulli_play("alice", T0 + 100)]),
        tracearr=FakeHistory([tracearr_play("alice", T0 + 3 * DAY)]),
    )
    sync._run_sync()

    row = media_rows()["The Matrix"]
    assert row["play_count"] == 2
    assert row["last_watched_at"] == T0 + 3 * DAY
    watchers = json.loads(row["watchers_json"])
    assert len(watchers) == 1 and watchers[0]["plays"] == 2


def test_user_names_differing_in_case_and_spacing_are_one_person(world):
    world(
        radarr=FakeRadarr([MATRIX]),
        tautulli=FakeHistory([tautulli_play("Alice", T0 + 100)]),
        jellystat=FakeHistory([jellystat_play("  alice ", T0 + 400)], mapping=JELLY_MAP),
    )
    sync._run_sync()

    assert plays_for() == 1


def test_plays_seconds_apart_across_a_two_hour_boundary_count_once(world):
    world(
        radarr=FakeRadarr([MATRIX]),
        tautulli=FakeHistory([tautulli_play("alice", T0 - 1)]),
        tracearr=FakeHistory([tracearr_play("alice", T0 + 1)]),
    )
    sync._run_sync()

    assert plays_for() == 1


def _kept(*plays):
    return [(e["user"], e["watched_at"]) for e in sync._dedupe_plays([{"user": u, "watched_at": ts} for u, ts in plays])]


def test_dedup_window_is_two_hours_from_the_last_kept_play():
    w = sync.PLAY_DEDUP_WINDOW
    assert _kept(("a", T0), ("a", T0 + w - 1)) == [("a", T0)]
    assert _kept(("a", T0), ("a", T0 + w)) == [("a", T0), ("a", T0 + w)]
    # Measured from the kept play, not the dropped one, so a long chain is not one play.
    assert _kept(("a", T0), ("a", T0 + w - 100), ("a", T0 + w + 100)) == [("a", T0), ("a", T0 + w + 100)]


def test_dedup_sorts_by_time_and_keeps_people_apart():
    assert _kept(("a", T0 + 60), ("b", T0 + 30), ("a", T0)) == [("a", T0), ("b", T0 + 30)]


def test_untimed_plays_count_once_per_person():
    assert _kept(("a", None), ("a", None), ("b", None), ("a", T0)) == [("a", None), ("b", None), ("a", T0)]


def test_people_table_sums_plays_per_watcher(world):
    world(
        radarr=FakeRadarr([MATRIX, movie(604, "Speed", id=2, year=1994)]),
        tautulli=FakeHistory(
            [tautulli_play("alice", T0), tautulli_play("alice", T0 + 100, tmdb_id=604, title="Speed")],
            users=[{"user_id": 9, "username": "alice", "friendly_name": "Alice"}],
        ),
    )
    sync._run_sync()

    with connect() as conn:
        person = dict(conn.execute("SELECT * FROM people WHERE canonical = 'alice'").fetchone())
    assert person["play_count"] == 2
    assert person["last_watched_at"] == T0 + 100
    assert person["tautulli_id"] == "9"


def test_unmatched_history_plays_attach_to_nothing(world):
    world(
        radarr=FakeRadarr([MATRIX]),
        tracearr=FakeHistory([tracearr_play("alice", T0, tmdb_id=1, title="Not In Library")]),
    )
    sync._run_sync()

    assert plays_for() == 0
    assert list(media_rows()) == ["The Matrix"]


# History health / auto-delete


def test_truncated_history_marks_the_source_degraded(world):
    world(
        radarr=FakeRadarr([MATRIX]),
        tautulli=FakeHistory([tautulli_play("alice", T0)], truncated=True),
        tracearr=FakeHistory([tracearr_play("bob", T0)]),
        jellystat=FakeHistory([jellystat_play("carol", T0)], mapping=JELLY_MAP, truncated=True),
    )
    sync._run_sync(auto_delete=True)

    (history,) = world.histories
    assert history["configured"] == ["tautulli", "tracearr", "jellystat"]
    assert sorted(history["degraded"]) == ["jellystat", "tautulli"]
    assert history["rows"] == 3
    assert sync.history_block_reason(history) == "jellystat, tautulli did not respond properly"


def test_a_library_map_failure_marks_the_source_degraded(world):
    world(
        radarr=FakeRadarr([MATRIX]),
        tautulli=FakeHistory([tautulli_play("alice", T0)], map_error=RuntimeError("boom")),
        jellystat=FakeHistory([jellystat_play("bob", T0)], map_error=RuntimeError("boom")),
    )
    sync._run_sync(auto_delete=True)

    (history,) = world.histories
    assert sorted(history["degraded"]) == ["jellystat", "tautulli"]
    # Plays still match by guid / title even without the map.
    assert plays_for() == 2


def test_a_jellystat_library_that_fails_to_load_marks_the_source_degraded(world):
    jellystat = FakeHistory([jellystat_play("bob", T0)], mapping=JELLY_MAP)
    jellystat.library_error = RuntimeError("one library returned 500")
    world(radarr=FakeRadarr([MATRIX]), jellystat=jellystat)
    sync._run_sync(auto_delete=True)

    (history,) = world.histories
    assert history["degraded"] == ["jellystat"]


def test_one_undated_play_keeps_a_title_from_automatic_delete(world):
    world(
        radarr=FakeRadarr([movie(603, "The Matrix", added="2000-01-01T00:00:00Z")]),
        tautulli=FakeHistory([tautulli_play("alice", T0)]),
        tracearr=FakeHistory([tracearr_play("bob", None)]),
    )
    sync._run_sync()

    # The dated play still shows as last watched; it just cannot vouch for the undated one.
    assert media_rows()["The Matrix"]["last_watched_at"] == T0
    assert sync.auto_delete_candidates(30, 10) == []


def test_the_job_stays_running_while_automatic_delete_works(world, monkeypatch):
    seen = []
    monkeypatch.setattr(sync, "run_auto_delete", lambda history=None: seen.append(sync.job_status()["status"]))
    world(radarr=FakeRadarr([MATRIX]))
    sync._set_job(status="running")  # as start_sync leaves it
    sync._run_sync(auto_delete=True)

    assert seen == ["running"]
    assert sync.job_status()["status"] == "idle"


def test_a_sync_error_is_redacted_in_the_job_status(world):
    class Broken:
        def movies(self):
            raise RuntimeError("GET http://radarr.example/api?apikey=abc123def456 failed")

    world(radarr=Broken())
    sync._run_sync()

    assert sync.job_status()["status"] == "error"
    assert "abc123def456" not in sync.job_status()["message"]


def test_healthy_history_is_passed_through(world):
    world(radarr=FakeRadarr([MATRIX]), tracearr=FakeHistory([tracearr_play("bob", T0)]))
    sync._run_sync(auto_delete=True)

    assert world.histories == [{"configured": ["tracearr"], "degraded": [], "rows": 1}]


def test_manual_sync_never_runs_auto_delete(world):
    world(radarr=FakeRadarr([MATRIX]), tracearr=FakeHistory([tracearr_play("bob", T0)]))
    sync._run_sync()

    assert world.histories == []


def test_a_degraded_source_stops_a_real_auto_delete(world, monkeypatch):
    monkeypatch.setattr(sync, "run_auto_delete", REAL_RUN_AUTO_DELETE)
    old = movie(603, "The Matrix", added="2000-01-01T00:00:00Z")
    world(radarr=FakeRadarr([old]), tracearr=FakeHistory([tracearr_play("bob", T0, tmdb_id=1)], truncated=True))
    monkeypatch.setattr(sync, "delete_item", lambda *a, **k: pytest.fail("must not delete"))
    set_setting("auto_delete_enabled", "1")
    try:
        sync._run_sync(auto_delete=True)
    finally:
        set_setting("auto_delete_enabled", "0")

    with connect() as conn:
        message = conn.execute(
            "SELECT message FROM logs WHERE action = 'auto_delete_skipped' ORDER BY id DESC LIMIT 1"
        ).fetchone()["message"]
    assert message == "Automatic delete skipped: tracearr did not respond properly"
    assert "The Matrix" in media_rows()


# Seerr


def test_deleted_status_wins_over_claimed_from_another_payload(world):
    claimed = {"id": 5, "tmdbId": 999, "mediaType": "movie", "status": 5, "title": "Gone Film"}
    deleted = {"id": 5, "tmdbId": 999, "mediaType": "movie", "status": 7, "title": "Gone Film"}
    world(
        radarr=FakeRadarr([MATRIX]),
        seerr=FakeSeerr(
            requests=[{"id": 1, "status": 2, "type": "movie", "media": claimed, "createdAt": "2024-01-01"}],
            media=[deleted],
        ),
    )
    sync._run_sync()

    row = unmatched_rows()["Gone Film"]
    assert (row["kind"], row["seerr_state"]) == ("seerr_deleted", "deleted")
    assert row["requested_at"] == "2024-01-01"


def test_deleted_without_a_request_is_not_reported(world):
    world(seerr=FakeSeerr(media=[{"id": 5, "tmdbId": 999, "mediaType": "movie", "status": 7, "title": "Gone"}]))
    sync._run_sync()

    assert unmatched_rows() == {}


def test_blocklisted_titles_are_never_stale(world):
    world(
        seerr=FakeSeerr(
            media=[
                {"id": 1, "tmdbId": 777, "mediaType": "movie", "status": 6, "title": "Blocked By Status"},
                {"id": 2, "tmdbId": 778, "mediaType": "movie", "status": 5, "title": "On The Blocklist"},
            ],
            blocklist=[{"tmdbId": 778, "mediaType": "movie"}, {"title": "no id"}],
        )
    )
    sync._run_sync()

    assert unmatched_rows() == {}


def test_a_failing_blocklist_does_not_stop_the_sync(world):
    class Broken(FakeSeerr):
        def blocklist(self):
            raise RuntimeError("nope")

    world(seerr=Broken(media=[{"id": 2, "tmdbId": 778, "mediaType": "movie", "status": 5, "title": "Still Here"}]))
    sync._run_sync()

    assert unmatched_rows()["Still Here"]["seerr_state"] == "available"
    assert sync.job_status()["status"] == "idle"


def test_titles_named_unknown_are_ignored(world):
    world(
        radarr=FakeRadarr([movie(1, "Unknown", id=1), movie(0, "No Tmdb Film", id=2, year=2001)]),
        seerr=FakeSeerr(media=[{"id": 3, "tmdbId": 555, "mediaType": "movie", "status": 5, "title": "Unknown"}]),
    )
    sync._run_sync()

    rows = unmatched_rows()
    assert list(rows) == ["No Tmdb Film"]
    assert rows["No Tmdb Film"]["kind"] == "no_seerr"
    assert rows["No Tmdb Film"]["reason"] == "No TMDB id, so Seerr cannot track it"


def test_seerr_only_rows_are_named_through_a_capped_tmdb_lookup(world, monkeypatch):
    monkeypatch.setattr(sync, "SEERR_TITLE_LOOKUPS", 2)
    client = FakeSeerr(
        media=[{"id": n, "tmdbId": n, "mediaType": "movie", "status": 5} for n in (11, 12, 13)],
        details={11: {"title": "Film Eleven", "releaseDate": "2001-05-01"}, 12: {"title": "Film Twelve"}},
    )
    world(seerr=client)
    sync._run_sync()

    assert client.detail_calls == [("movie", 11), ("movie", 12)]
    rows = unmatched_rows()
    assert sorted(rows) == ["Film Eleven", "Film Twelve", "TMDB 13"]
    assert rows["Film Eleven"]["year"] == 2001


def test_a_failed_tmdb_lookup_falls_back_to_the_id(world):
    class Flaky(FakeSeerr):
        def detail(self, media_type, tmdb_id):
            raise RuntimeError("tmdb down")

    world(seerr=Flaky(media=[{"id": 1, "tmdbId": 21, "mediaType": "movie", "status": 5}]))
    sync._run_sync()

    assert list(unmatched_rows()) == ["TMDB 21"]


def test_seerr_states_orphan_available_and_requested(world):
    world(
        seerr=FakeSeerr(
            requests=[
                {"id": 1, "status": 2, "type": "movie", "media": {"id": 3, "tmdbId": 300, "status": 1, "title": "Never Came"}},
            ],
            media=[
                {"id": 1, "tmdbId": 100, "mediaType": "movie", "status": 1, "externalServiceId": 4, "title": "Orphaned"},
                {"id": 2, "tmdbId": 200, "mediaType": "movie", "status": 5, "title": "Claims Available"},
                {"id": 4, "tmdbId": 400, "mediaType": "movie", "status": 3, "title": "Processing"},
                {"id": 5, "tmdbId": 500, "mediaType": "movie", "status": 1, "title": "Never Requested"},
            ],
        )
    )
    sync._run_sync()

    rows = unmatched_rows()
    assert {title: row["seerr_state"] for title, row in rows.items()} == {
        "Orphaned": "orphan",
        "Claims Available": "available",
        "Never Came": "requested",
    }
    assert all(row["kind"] == "seerr_missing" for row in rows.values())


def test_seerr_request_links_requester_and_media_id(world):
    world(
        radarr=FakeRadarr([MATRIX]),
        seerr=FakeSeerr(
            users=[{"id": 1, "displayName": "Bob", "plexUsername": "bob"}],
            requests=[
                {"id": 1, "status": 2, "type": "movie", "requestedBy": 1, "createdAt": "2024-02-02",
                 "media": {"id": 11, "tmdbId": 603, "status": 5}},
            ],
        ),
    )
    sync._run_sync()

    row = media_rows()["The Matrix"]
    assert row["requested_by"] == "Bob"
    assert row["requested_at"] == "2024-02-02"
    assert row["seerr_media_id"] == 11
    assert row["seerr_match_via"] == "tmdb"
    assert unmatched_rows() == {}
    with connect() as conn:
        person = dict(conn.execute("SELECT * FROM people WHERE canonical = 'bob'").fetchone())
    assert person["request_count"] == 1
    assert person["library_size"] == 1_000


def test_open_request_for_a_title_with_nothing_on_disk_marks_it_requested(world):
    world(
        radarr=FakeRadarr([movie(603, "The Matrix", size=0, has_file=True)]),
        seerr=FakeSeerr(media=[{"id": 11, "tmdbId": 603, "mediaType": "movie", "status": 2, "requests": [{"id": 9, "status": 1}]}]),
    )
    sync._run_sync()

    assert media_rows()["The Matrix"]["availability"] == "requested"


def test_an_unlinked_pair_stays_detached(world):
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO match_ignored (media_type, seerr_tmdb_id, seerr_tvdb_id, library_tmdb_id, library_tvdb_id,
                                       action, created_at)
            VALUES ('movie', 603, 0, 603, 0, 'unlink', 0)
            """
        )
    world(radarr=FakeRadarr([MATRIX]), seerr=FakeSeerr(media=[{"id": 11, "tmdbId": 603, "mediaType": "movie", "status": 5}]))
    sync._run_sync()

    assert media_rows()["The Matrix"]["seerr_media_id"] is None
    assert unmatched_rows()["The Matrix"]["kind"] == "no_seerr"


def test_ignored_unmatched_rows_are_not_written_back(world):
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO unmatched_ignored (kind, media_type, tmdb_id, tvdb_id, title_key, created_at)
            VALUES ('no_seerr', 'movie', 603, 0, 'the matrix', 0)
            """
        )
    world(radarr=FakeRadarr([MATRIX]), seerr=FakeSeerr())
    sync._run_sync()

    assert unmatched_rows() == {}


# Radarr / Radarr 4K / Sonarr


def test_radarr_and_4k_share_one_row_with_summed_size(world):
    hd = movie(603, "The Matrix", id=1, size=1_000, added="2020-01-01T00:00:00Z")
    uhd = movie(603, "The Matrix", id=7, size=5_000, added="2019-01-01T00:00:00Z")
    world(radarr=FakeRadarr([hd]), radarr_4k=FakeRadarr([uhd]))
    sync._run_sync()

    rows = media_rows()
    assert list(rows) == ["The Matrix"]
    row = rows["The Matrix"]
    assert (row["radarr_id"], row["radarr_4k_id"]) == (1, 7)
    assert row["size_bytes"] == 6_000
    assert row["added_at"] == 1546300800  # 2019-01-01, the earlier of the two


@pytest.mark.parametrize(
    "hd_file, uhd_file",
    [(False, True), (True, False)],
)
def test_availability_keeps_the_best_copy(world, hd_file, uhd_file):
    hd = movie(603, "The Matrix", id=1, size=1_000 if hd_file else 0, has_file=hd_file)
    uhd = movie(603, "The Matrix", id=7, size=5_000 if uhd_file else 0, has_file=uhd_file)
    world(radarr=FakeRadarr([hd]), radarr_4k=FakeRadarr([uhd]))
    sync._run_sync()

    assert media_rows()["The Matrix"]["availability"] == "downloaded"


GOT = {
    "id": 4,
    "tmdbId": 1399,
    "tvdbId": 121361,
    "title": "Game of Thrones",
    "year": 2011,
    "statistics": {"sizeOnDisk": 9_000, "episodeFileCount": 3, "episodeCount": 10},
    "added": "2021-06-01T00:00:00Z",
    "alternateTitles": [{"title": "GoT"}],
}


def test_sonarr_series_are_loaded_and_matched_by_tvdb(world):
    world(
        sonarr=FakeSonarr([GOT]),
        tracearr=FakeHistory([{"mediaType": "episode", "showTitle": "Game of Thrones", "showTvdbId": 121361,
                               "user": "alice", "viewedAt": T0}]),
    )
    sync._run_sync()

    row = media_rows()["Game of Thrones"]
    assert (row["media_type"], row["sonarr_id"], row["size_bytes"]) == ("tv", 4, 9_000)
    assert row["play_count"] == 1


@pytest.mark.parametrize(
    "service, client, title, expected",
    [
        ("radarr", FakeRadarr([movie(603, "The Matrix", size=0, has_file=False)]), "The Matrix", "requested"),
        ("sonarr", FakeSonarr([GOT]), "Game of Thrones", "partial"),
    ],
)
def test_a_single_copy_keeps_its_own_availability(world, service, client, title, expected):
    world(**{service: client})
    sync._run_sync()

    assert media_rows()[title]["availability"] == expected


def test_a_missing_movie_is_never_a_stale_candidate(world):
    # Monitored in Radarr with no file and no Seerr request: nothing on disk to reclaim.
    world(radarr=FakeRadarr([movie(603, "The Matrix", size=0, has_file=False, added="2019-01-01T00:00:00Z")]))
    sync._run_sync()

    assert sync.auto_delete_candidates(30, 10) == []


def test_library_only_rows_name_their_source(world):
    world(
        radarr_4k=FakeRadarr([movie(603, "The Matrix", id=7)]),
        sonarr=FakeSonarr([GOT]),
        seerr=FakeSeerr(),
    )
    sync._run_sync()

    rows = unmatched_rows()
    assert {title: (row["source"], row["kind"], row["seerr_state"]) for title, row in rows.items()} == {
        "The Matrix": ("radarr_4k", "no_seerr", "absent"),
        "Game of Thrones": ("sonarr", "no_seerr", "absent"),
    }
    assert rows["The Matrix"]["reason"] == "Not in Seerr"


# Tautulli / Jellystat ids


def test_tautulli_rating_key_and_jellystat_item_id_are_stored(world):
    tautulli = FakeHistory(
        [tautulli_play("alice", T0)],
        mapping={"1": {"media_type": "movie", "tmdb_id": 603, "title": "The Matrix", "in_library": True, "file_size": 10}},
    )
    world(
        radarr=FakeRadarr([MATRIX]),
        tautulli=tautulli,
        jellystat=FakeHistory([], mapping=JELLY_MAP),
    )
    sync._run_sync()

    row = media_rows()["The Matrix"]
    assert row["tautulli_rating_key"] == "1"
    assert row["jellystat_item_id"] == "j1"
    assert tautulli.metadata_calls == []  # a live, in-library key needs no existence check


def test_a_stale_rating_key_is_dropped_when_tautulli_cannot_find_it(world):
    tautulli = FakeHistory([tautulli_play("alice", T0)])
    world(radarr=FakeRadarr([MATRIX]), tautulli=tautulli)
    sync._run_sync()

    assert tautulli.metadata_calls == ["1"]
    assert media_rows()["The Matrix"]["tautulli_rating_key"] == ""


# Job state


def test_success_sets_an_idle_summary_and_warms_the_cache(world, monkeypatch):
    warmed = []
    monkeypatch.setattr(sync, "warm_cache", lambda: warmed.append(1))
    world(radarr=FakeRadarr([MATRIX]), seerr=FakeSeerr())
    sync._run_sync()

    status = sync.job_status()
    assert status["status"] == "idle"
    assert status["message"] == "1 titles · 1 unmatched"
    assert warmed == [1]


def test_user_directory_failures_are_logged_not_fatal(world):
    error = RuntimeError("users down")
    world(
        radarr=FakeRadarr([MATRIX]),
        tautulli=FakeHistory(users_error=error),
        jellystat=FakeHistory(users_error=error),
    )
    sync._run_sync()

    assert sync.job_status()["status"] == "idle"
    with connect() as conn:
        messages = [r["message"] for r in conn.execute("SELECT message FROM logs WHERE action = 'users'")]
    assert any(m.startswith("Tautulli: could not load users") for m in messages)
    assert any(m.startswith("Jellystat: could not load users") for m in messages)


def test_a_crash_sets_the_error_state_and_keeps_the_old_library(world):
    class Exploding:
        def movies(self):
            raise RuntimeError("radarr exploded")

    with connect() as conn:
        conn.execute("INSERT INTO media (media_type, tmdb_id, title) VALUES ('movie', 1, 'Kept')")
    world(radarr=Exploding())
    sync._run_sync()

    status = sync.job_status()
    assert (status["status"], status["message"]) == ("error", "radarr exploded")
    assert list(media_rows()) == ["Kept"]


def test_duration_formats_each_range():
    assert sync._duration(-5) == "0s"
    assert sync._duration(59) == "59s"
    assert sync._duration(61) == "1m 01s"
    assert sync._duration(3 * 3600 + 120) == "3h 02m"


def test_unix_accepts_numbers_digit_strings_and_iso_dates():
    assert sync._unix(None) is None
    assert sync._unix("0") is None
    assert sync._unix(T0) == T0
    assert sync._unix(str(T0)) == T0
    assert sync._unix("2019-01-01T00:00:00Z") == 1546300800
    assert sync._unix("not a date") is None
