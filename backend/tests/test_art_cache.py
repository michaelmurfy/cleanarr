import sqlite3

import httpx2
import pytest
from fastapi import HTTPException
from fastapi.responses import FileResponse

from app import art

PNG = b"\x89PNG\r\n\x1a\n" + b"p" * 32
JPEG = b"\xff\xd8\xff\xe0" + b"j" * 32


@pytest.fixture
def art_dir(tmp_path, monkeypatch):
    path = tmp_path / "art"
    monkeypatch.setattr(art, "ART_DIR", path)
    return path


class ClosingConnection(sqlite3.Connection):
    def __exit__(self, *exc):
        try:
            return super().__exit__(*exc)
        finally:
            self.close()


@pytest.fixture
def media_db(tmp_path, monkeypatch):
    # A private DB keeps these rows away from the shared test database.
    db_path = tmp_path / "media.db"
    conn = sqlite3.connect(db_path)
    conn.execute(
        "CREATE TABLE media (id INTEGER PRIMARY KEY, media_type TEXT, tmdb_id INTEGER,"
        " tvdb_id INTEGER, poster_url TEXT NOT NULL DEFAULT '')"
    )
    conn.commit()
    conn.close()

    def connect():
        handle = sqlite3.connect(db_path, factory=ClosingConnection)
        handle.row_factory = sqlite3.Row
        return handle

    monkeypatch.setattr(art, "connect", connect)

    def add(item_id, media_type, tmdb_id, tvdb_id, poster_url):
        with connect() as handle:
            handle.execute(
                "INSERT INTO media VALUES (?, ?, ?, ?, ?)", (item_id, media_type, tmdb_id, tvdb_id, poster_url)
            )

    return add


@pytest.fixture
def fetches(monkeypatch):
    """Route outbound fetches to a per-URL table and record every request."""
    routes, seen = {}, []
    real = httpx2.Client

    def handler(request):
        seen.append(str(request.url))
        route = routes.get(str(request.url))
        if route is None:
            return httpx2.Response(404)
        if isinstance(route, Exception):
            raise route
        return route

    monkeypatch.setattr(art.httpx2, "Client", lambda **kw: real(transport=httpx2.MockTransport(handler), **kw))
    return routes, seen


@pytest.fixture
def sync_thread(monkeypatch):
    """Run warm_cache's worker inline so its effects are visible on return."""

    class Inline:
        def __init__(self, target, daemon=None):
            self.target = target

        def start(self):
            self.target()

    monkeypatch.setattr(art.threading, "Thread", Inline)


def image(content, kind="image/jpeg"):
    return httpx2.Response(200, headers={"content-type": kind}, content=content)


def test_path_for_normalises_kind_and_ids(art_dir):
    assert art._path_for("tv", 5, 7) == art_dir / "tv-5-7.img"
    assert art._path_for("anime", 5, None) == art_dir / "movie-5-0.img"
    assert art._path_for("movie", "12", "0") == art_dir / "movie-12-0.img"
    assert art_dir.is_dir()


def test_path_for_rejects_non_numeric_ids(art_dir):
    # int() coercion is what keeps traversal strings out of the file name.
    with pytest.raises(ValueError):
        art._path_for("movie", "../../etc/passwd", 0)


def test_art_url():
    assert art.art_url(42, "") == ""
    assert art.art_url("42", "https://img.example/p.jpg") == "/api/art/42"


def test_serve_art_miss_downloads_and_caches(art_dir, media_db, fetches):
    routes, seen = fetches
    routes["https://img.example/a.png"] = image(PNG, "image/png; charset=binary")
    media_db(1, "movie", 10, 0, "https://img.example/a.png")

    response = art.serve_art(1)

    assert not isinstance(response, FileResponse)
    assert response.body == PNG
    assert response.media_type == "image/png"
    assert response.headers["cache-control"] == art.CACHE_HEADERS["Cache-Control"]
    assert (art_dir / "movie-10-0.img").read_bytes() == PNG
    assert not (art_dir / "movie-10-0.tmp").exists()
    assert seen == ["https://img.example/a.png"]


def test_serve_art_hit_skips_network(art_dir, media_db, fetches):
    routes, seen = fetches
    media_db(2, "tv", 0, 99, "https://img.example/b.jpg")
    art_dir.mkdir()
    (art_dir / "tv-0-99.img").write_bytes(PNG)

    response = art.serve_art(2)

    assert isinstance(response, FileResponse)
    assert response.media_type == "image/png"
    assert response.headers["cache-control"] == art.CACHE_HEADERS["Cache-Control"]
    assert seen == []


def test_serve_art_refetches_empty_cache_file(art_dir, media_db, fetches):
    routes, seen = fetches
    routes["https://img.example/c.jpg"] = image(JPEG)
    media_db(3, "movie", 30, 0, "https://img.example/c.jpg")
    art_dir.mkdir()
    (art_dir / "movie-30-0.img").write_bytes(b"")

    response = art.serve_art(3)

    assert response.body == JPEG
    assert seen == ["https://img.example/c.jpg"]
    assert (art_dir / "movie-30-0.img").read_bytes() == JPEG


@pytest.mark.parametrize("poster_url", ["", None])
def test_serve_art_404s_without_poster(art_dir, media_db, poster_url):
    media_db(4, "movie", 40, 0, poster_url or "")
    with pytest.raises(HTTPException) as caught:
        art.serve_art(4)
    assert caught.value.status_code == 404


def test_serve_art_404s_for_unknown_item(art_dir, media_db):
    with pytest.raises(HTTPException) as caught:
        art.serve_art(999)
    assert caught.value.status_code == 404


@pytest.mark.parametrize(
    "url",
    ["ftp://img.example/p.jpg", "file:///etc/passwd", "javascript:alert(1)", "https://", "not a url"],
)
def test_download_rejects_bad_urls_without_fetching(art_dir, fetches, url):
    _, seen = fetches
    with pytest.raises(HTTPException) as caught:
        art._download(url, art_dir / "x.img")
    assert caught.value.status_code == 400
    assert seen == []


@pytest.mark.parametrize("kind", ["", "text/html", "image/svg+xml", "application/octet-stream"])
def test_download_rejects_non_images(art_dir, fetches, kind):
    routes, _ = fetches
    headers = {"content-type": kind} if kind else {}
    routes["https://img.example/p"] = httpx2.Response(200, headers=headers, content=b"<html>")
    target = art_dir / "x.img"
    with pytest.raises(HTTPException) as caught:
        art._download("https://img.example/p", target)
    assert caught.value.status_code == 502
    assert "did not return an image" in caught.value.detail
    assert not target.exists()


def test_download_accepts_uppercase_content_type(art_dir, fetches):
    routes, _ = fetches
    routes["https://img.example/p"] = image(b"webp", "IMAGE/WEBP")
    art_dir.mkdir()
    assert art._download("https://img.example/p", art_dir / "x.img") == (b"webp", "image/webp")


def test_download_rejects_empty_body(art_dir, fetches):
    routes, _ = fetches
    routes["https://img.example/p"] = image(b"")
    target = art_dir / "x.img"
    with pytest.raises(HTTPException) as caught:
        art._download("https://img.example/p", target)
    assert caught.value.detail == "Empty artwork"
    assert not target.exists()


def test_download_body_exactly_at_cap_is_kept(art_dir, fetches, monkeypatch):
    routes, _ = fetches
    monkeypatch.setattr(art, "MAX_ART_BYTES", 64)
    routes["https://img.example/p"] = image(b"x" * 64)
    data, _ = art._download("https://img.example/p", art_dir / "x.img")
    assert len(data) == 64


@pytest.mark.parametrize("status", [403, 404, 500])
def test_download_http_errors_become_502(art_dir, fetches, status):
    routes, _ = fetches
    routes["https://img.example/p"] = httpx2.Response(status, headers={"content-type": "image/jpeg"}, content=b"x")
    with pytest.raises(HTTPException) as caught:
        art._download("https://img.example/p", art_dir / "x.img")
    assert caught.value.status_code == 502
    assert caught.value.detail.startswith("Artwork fetch failed")


def test_download_follows_redirect(art_dir, fetches):
    routes, seen = fetches
    routes["https://img.example/old"] = httpx2.Response(302, headers={"location": "https://img.example/new"})
    routes["https://img.example/new"] = image(JPEG)
    data, _ = art._download("https://img.example/old", art_dir / "x.img")
    assert data == JPEG
    assert seen == ["https://img.example/old", "https://img.example/new"]


def test_download_caps_redirect_chain(art_dir, fetches):
    routes, seen = fetches
    for hop in range(6):
        routes[f"https://img.example/{hop}"] = httpx2.Response(302, headers={"location": f"https://img.example/{hop + 1}"})
    with pytest.raises(HTTPException) as caught:
        art._download("https://img.example/0", art_dir / "x.img")
    assert caught.value.status_code == 502
    assert len(seen) == 4


def test_download_sends_user_agent(art_dir, monkeypatch):
    agents = []
    real = httpx2.Client

    def handler(request):
        agents.append(request.headers.get("user-agent"))
        return image(JPEG)

    monkeypatch.setattr(art.httpx2, "Client", lambda **kw: real(transport=httpx2.MockTransport(handler), **kw))
    art._download("https://img.example/p", art_dir / "x.img")
    assert agents == ["Cleanarr"]


def test_remove_art(art_dir):
    art_dir.mkdir()
    (art_dir / "tv-1-2.img").write_bytes(PNG)
    art.remove_art("tv", 1, 2)
    assert not (art_dir / "tv-1-2.img").exists()
    art.remove_art("tv", 1, 2)


def test_cache_stats_and_clear(art_dir):
    assert art.cache_stats() == {"files": 0, "bytes": 0}
    (art_dir / "movie-1-0.img").write_bytes(b"abc")
    (art_dir / "tv-0-2.img").write_bytes(b"defgh")
    (art_dir / "subdir").mkdir()

    assert art.cache_stats() == {"files": 2, "bytes": 8}
    assert art.clear_cache() == 2
    assert art.cache_stats() == {"files": 0, "bytes": 0}
    assert (art_dir / "subdir").is_dir()


@pytest.mark.parametrize(
    ("head", "expected"),
    [
        (PNG, "image/png"),
        (b"GIF89a" + b"g" * 10, "image/gif"),
        (b"RIFF\x00\x00\x00\x00WEBPVP8 ", "image/webp"),
        (b"RIFF\x00\x00\x00\x00WAVEfmt ", "image/jpeg"),
        (JPEG, "image/jpeg"),
        (b"", "image/jpeg"),
    ],
)
def test_guess_type(tmp_path, head, expected):
    path = tmp_path / "f.img"
    path.write_bytes(head)
    assert art._guess_type(path) == expected


def test_warm_cache_fetches_only_missing_and_survives_failures(art_dir, media_db, fetches, sync_thread):
    routes, seen = fetches
    routes["https://img.example/new.jpg"] = image(JPEG)
    routes["https://img.example/html"] = httpx2.Response(200, headers={"content-type": "text/html"}, content=b"<html>")
    routes["https://img.example/down"] = httpx2.ConnectError("refused")
    routes["https://img.example/empty"] = image(b"")
    media_db(1, "movie", 1, 0, "https://img.example/cached.jpg")
    media_db(2, "movie", 2, 0, "https://img.example/html")
    media_db(3, "movie", 3, 0, "ftp://img.example/bad")
    media_db(4, "tv", 0, 4, "https://img.example/down")
    media_db(5, "movie", 5, 0, "https://img.example/empty")
    media_db(6, "tv", 0, 6, "https://img.example/new.jpg")
    media_db(7, "movie", 7, 0, "")
    art_dir.mkdir()
    (art_dir / "movie-1-0.img").write_bytes(PNG)

    art.warm_cache()

    assert sorted(seen) == sorted(
        ["https://img.example/html", "https://img.example/down", "https://img.example/empty", "https://img.example/new.jpg"]
    )
    assert (art_dir / "tv-0-6.img").read_bytes() == JPEG
    assert sorted(p.name for p in art_dir.iterdir()) == ["movie-1-0.img", "tv-0-6.img"]
    assert art._warming is False


def test_warm_cache_resets_flag_when_db_fails(art_dir, monkeypatch, sync_thread):
    def broken():
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(art, "connect", broken)
    with pytest.raises(sqlite3.OperationalError):
        art.warm_cache()
    assert art._warming is False


def test_warm_cache_skips_while_running(monkeypatch):
    started = []
    monkeypatch.setattr(art.threading, "Thread", lambda **kw: started.append(kw) or pytest.fail("thread started"))
    monkeypatch.setattr(art, "_warming", True)
    art.warm_cache()
    assert started == []


def test_warm_cache_runs_in_daemon_thread(art_dir, media_db, fetches, monkeypatch):
    routes, _ = fetches
    routes["https://img.example/d.jpg"] = image(JPEG)
    media_db(1, "movie", 8, 0, "https://img.example/d.jpg")
    threads = []
    real_thread = art.threading.Thread

    def capture(**kw):
        thread = real_thread(**kw)
        threads.append(thread)
        return thread

    monkeypatch.setattr(art.threading, "Thread", capture)
    art.warm_cache()
    assert len(threads) == 1 and threads[0].daemon
    threads[0].join(timeout=5)
    assert (art_dir / "movie-8-0.img").read_bytes() == JPEG


@pytest.mark.xfail(
    strict=True,
    reason="_warming is only set inside the worker, so a second call before it is scheduled starts a second warmer",
)
def test_back_to_back_warm_cache_starts_one_worker(monkeypatch):
    started = []

    class Deferred:
        def __init__(self, target, daemon=None):
            self.target = target

        def start(self):
            started.append(self.target)

    monkeypatch.setattr(art.threading, "Thread", Deferred)
    monkeypatch.setattr(art, "_warming", False)
    art.warm_cache()
    art.warm_cache()
    assert len(started) == 1
