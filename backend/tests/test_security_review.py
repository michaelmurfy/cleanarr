"""Regression tests for the security review findings that have no older home."""

import os
import subprocess
import sys
import textwrap
import time
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from app import actions, auth, main, oidc, sync
from app.db import connect, get_setting, set_setting
from app.security import login_throttle

ISSUER = "https://id.example.com"


@pytest.fixture(autouse=True)
def clean(client):
    def reset():
        with connect() as conn:
            for table in ("media", "whitelist", "match_ignored", "unmatched_ignored"):
                conn.execute(f"DELETE FROM {table}")
            conn.execute("DELETE FROM settings WHERE key LIKE 'oidc_%'")
        login_throttle.reset()
        main.sso_log_throttle.reset()
        oidc.clear_cache()
        client.cookies.clear()
        auth.bootstrap_auth()

    reset()
    yield
    reset()


def save(client, values, password=None):
    return client.put("/api/settings", json={"values": values, "current_password": password})


def test_sso_settings_need_the_current_password(auth_client):
    first = {"oidc_issuer": ISSUER, "oidc_client_id": "cleanarr", "sync_interval_hours": "12"}
    set_setting("sync_interval_hours", "24")
    assert save(auth_client, first).status_code == 400
    assert save(auth_client, first, "wrong").status_code == 400
    # A refused save writes nothing at all.
    assert get_setting("oidc_issuer") == "" and get_setting("sync_interval_hours") == "24"
    # First-time setup, then the UI resending unchanged values on a later save.
    assert save(auth_client, first, "hunter2").status_code == 200
    assert save(auth_client, first).status_code == 200
    assert save(auth_client, {"oidc_button_label": "Company login"}).status_code == 200
    for change in ({"oidc_client_secret": "made-up-secret"}, {"oidc_allowed_users": "mallory"}, {"oidc_issuer": ""}):
        assert save(auth_client, change).status_code == 400, change
    set_setting("sync_interval_hours", "24")


def test_without_a_password_only_an_sso_session_can_change_sso(client, monkeypatch):
    monkeypatch.setenv("OIDC_ISSUER", ISSUER)
    monkeypatch.setenv("OIDC_CLIENT_ID", "cleanarr")
    set_setting("auth_password_hash", "")

    client.cookies.set(auth.COOKIE, auth.sign_session("tester"))
    assert save(client, {"oidc_allowed_users": "ada"}).status_code == 400
    client.cookies.clear()
    client.cookies.set(auth.COOKIE, auth.sign_session("ada", "oidc"))
    assert save(client, {"oidc_allowed_users": "ada"}).status_code == 200


def test_wrong_current_passwords_are_throttled(auth_client):
    body = {"values": {"oidc_issuer": ISSUER}, "current_password": "guess"}
    codes = [auth_client.put("/api/settings", json=body).status_code for _ in range(login_throttle.max_attempts + 1)]
    assert codes == [400] * login_throttle.max_attempts + [429]
    assert auth_client.post("/api/auth/login", json={"username": "tester", "password": "hunter2"}).status_code == 429


def test_parallel_guesses_are_counted_before_they_are_checked(client, monkeypatch):
    def slow_wrong(password):
        time.sleep(0.2)
        return False

    monkeypatch.setattr(main, "verify_password", slow_wrong)
    guess = {"username": "tester", "password": "guess"}
    with ThreadPoolExecutor(20) as pool:
        codes = list(pool.map(lambda _: client.post("/api/auth/login", json=guess).status_code, range(20)))
    assert codes.count(401) == login_throttle.max_attempts
    assert codes.count(429) == 20 - login_throttle.max_attempts


def test_logout_without_a_session_ends_nobody_elses(auth_client):
    token = auth_client.cookies.get(auth.COOKIE)
    auth_client.cookies.clear()
    response = auth_client.post("/api/auth/logout")
    assert response.status_code == 200 and auth.COOKIE in response.headers["set-cookie"]
    assert auth.read_session(token) == "tester"


def test_non_ascii_credentials_and_cookies_are_not_server_errors(client):
    set_setting("auth_username", "José")
    try:
        assert client.post("/api/auth/login", json={"username": "José", "password": "hunter2"}).status_code == 200
        assert client.post("/api/auth/login", json={"username": "Josè", "password": "hunter2"}).status_code == 401
    finally:
        set_setting("auth_username", "tester")
    assert auth.session_info(f"tester:{int(time.time())}:abc:ünsigned") is None
    assert auth.session_info("tester:²:abc:sig") is None
    assert oidc.unpack_state("body.ünsigned") is None


def _sso_logs():
    with connect() as conn:
        return [row["message"] for row in conn.execute("SELECT message FROM logs WHERE action = 'sso_failed'")]


def test_anonymous_callbacks_cannot_flood_the_audit_log(client, monkeypatch):
    monkeypatch.setenv("OIDC_ISSUER", ISSUER)
    monkeypatch.setenv("OIDC_CLIENT_ID", "cleanarr")
    with connect() as conn:
        conn.execute("DELETE FROM logs WHERE action = 'sso_failed'")
    url = "/api/auth/oidc/callback?error=" + "A" * 4000

    client.get(url, follow_redirects=False)
    assert _sso_logs() == []

    cookie = oidc.pack_state({"state": "s", "ts": int(time.time())})
    client.cookies.set(oidc.STATE_COOKIE, cookie)
    for _ in range(login_throttle.max_attempts + 5):
        client.cookies.set(oidc.STATE_COOKIE, cookie)
        client.get(url, follow_redirects=False)
    logged = _sso_logs()
    assert len(logged) == login_throttle.max_attempts
    assert max(map(len, logged)) < 400


def test_hidden_settings_return_no_addresses(auth_client, monkeypatch):
    monkeypatch.setenv("CLEANARR_HIDE_SETTINGS", "1")
    monkeypatch.setenv("RADARR_URL", "http://radarr.example.com")
    monkeypatch.setenv("OIDC_ISSUER", ISSUER)
    monkeypatch.setenv("OIDC_CLIENT_ID", "cleanarr")
    values = auth_client.get("/api/settings").json()["values"]
    assert values["radarr_url"] == values["oidc_issuer"] == values["oidc_client_id"] == ""
    assert values["radarr_url_set"] is True


@pytest.mark.parametrize("verified", [False, "false"])
def test_an_unverified_email_cannot_satisfy_the_allow_list(monkeypatch, verified):
    monkeypatch.setenv("OIDC_ALLOWED_USERS", "owner@example.com")
    claims = {"sub": "s", "preferred_username": "mallory", "email": "owner@example.com", "email_verified": verified}
    with pytest.raises(oidc.OIDCError):
        oidc.authorize(claims)
    assert oidc.authorize({**claims, "email_verified": True}) == "mallory"


def test_userinfo_merge_keeps_an_unverified_flag(monkeypatch):
    monkeypatch.setenv("OIDC_ALLOWED_USERS", "owner@example.com")
    claims = {"sub": "s", "email": "owner@example.com", "email_verified": False}
    monkeypatch.setattr(oidc, "unpack_state", lambda cookie: {"state": "x", "verifier": "v", "redirect_uri": "r", "nonce": "n"})
    monkeypatch.setattr(oidc, "discovery", dict)
    monkeypatch.setattr(oidc, "_exchange", lambda *a: {"id_token": "t"})
    monkeypatch.setattr(oidc, "verify_id_token", lambda *a: claims)
    monkeypatch.setattr(oidc, "_userinfo", lambda *a: {"sub": "s", "email_verified": True})
    with pytest.raises(oidc.OIDCError):
        oidc.complete(None, {"state": "x", "code": "c"}, "cookie")


class Recorder:
    def __init__(self):
        self.calls = []

    def delete(self, *args):
        self.calls.append(("delete", args[0]))

    def delete_media(self, media_id):
        self.calls.append(("delete_media", media_id))

    def blacklist(self, *args):
        self.calls.append(("blacklist", args[0]))


def _media(tmdb_id=5, title="Film", **extra):
    columns = {"media_type": "movie", "tmdb_id": tmdb_id, "title": title, "radarr_id": tmdb_id, "size_bytes": 5, **extra}
    with connect() as conn:
        conn.execute(
            f"INSERT INTO media ({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))})", tuple(columns.values())
        )
        return dict(conn.execute("SELECT * FROM media WHERE tmdb_id = ?", (tmdb_id,)).fetchone())


@pytest.mark.parametrize("confirmed", [False, True])
def test_delete_leaves_seerr_alone_for_an_unconfirmed_guess(confirmed):
    item = _media(seerr_media_id=999, seerr_match_via="title", seerr_tmdb_id=555)
    if confirmed:
        with connect() as conn:
            conn.execute(
                "INSERT INTO match_ignored (media_type, seerr_tmdb_id, seerr_tvdb_id, library_tmdb_id, library_tvdb_id,"
                " action, created_at) VALUES ('movie', 555, 0, 5, 0, 'keep', 0)"
            )
    radarr, seerr = Recorder(), Recorder()
    result = actions.delete_item(item, delete_files=True, blacklist=True, actor="t", radarr_client=radarr, seerr_client=seerr)

    assert radarr.calls == [("delete", 5)]
    assert result["banned"] is confirmed
    assert ("ban_error" in result) is not confirmed
    assert seerr.calls == ([("blacklist", 5), ("delete_media", 999)] if confirmed else [])


def test_a_title_whitelisted_during_automatic_delete_is_spared(monkeypatch):
    added = int(time.time()) - 900 * 24 * 3600
    for tmdb_id in (1, 2):
        _media(tmdb_id, f"Film {tmdb_id}", added_at=added + tmdb_id)
    deleted = []

    def delete_and_protect(item, **kwargs):
        deleted.append(item["title"])
        with connect() as conn:
            conn.execute(
                "INSERT INTO whitelist (match_type, media_type, tmdb_id, pattern, note, created_at)"
                " VALUES ('title', 'any', 0, 'Film 2', '', 0)"
            )

    for name in ("radarr", "radarr_4k", "sonarr", "seerr"):
        monkeypatch.setattr(sync, name, lambda: None)
    monkeypatch.setattr(sync, "delete_item", delete_and_protect)
    set_setting("auto_delete_enabled", "1")
    try:
        sync.run_auto_delete({"configured": ["tautulli"], "degraded": [], "rows": 1})
    finally:
        set_setting("auto_delete_enabled", "0")
    assert deleted == ["Film 1"]


def _backup(**sections):
    return {"format": "cleanarr-config", "version": 1, **sections}


def test_restore_leaves_sections_the_file_does_not_have(auth_client):
    assert auth_client.post("/api/whitelist", json={"pattern": "Keep Me"}).status_code == 200
    set_setting("radarr_url", "http://radarr.example.com")

    assert auth_client.post("/api/settings/restore", json=_backup()).status_code == 200
    assert auth_client.post("/api/settings/restore", json=_backup(unmatched_ignored=[])).status_code == 200

    assert [row["pattern"] for row in auth_client.get("/api/whitelist").json()["items"]] == ["Keep Me"]
    assert get_setting("radarr_url") == "http://radarr.example.com"


@pytest.mark.parametrize(
    "bad",
    [
        {"whitelist": ["junk"]},
        {"match_decisions": "junk"},
        {"settings": {"radarr_url": "x" * 5000}},
    ],
)
def test_a_rejected_restore_writes_nothing(auth_client, bad):
    set_setting("radarr_url", "http://radarr.example.com")
    assert auth_client.post("/api/whitelist", json={"pattern": "Keep Me"}).status_code == 200

    payload = _backup(**{"settings": {}, "whitelist": [], **bad})
    assert auth_client.post("/api/settings/restore", json=payload).status_code == 400

    assert get_setting("radarr_url") == "http://radarr.example.com"
    assert len(auth_client.get("/api/whitelist").json()["items"]) == 1


def test_whitelist_text_has_the_same_limit_on_add_as_on_restore(auth_client):
    assert auth_client.post("/api/whitelist", json={"pattern": "x" * 501}).status_code == 400
    assert auth_client.post("/api/whitelist", json={"pattern": "x", "note": "y" * 501}).status_code == 400
    assert auth_client.post("/api/whitelist", json={"pattern": "x" * 500}).status_code == 200
    saved = auth_client.get("/api/settings/backup").json()
    assert auth_client.post("/api/settings/restore", json=saved).status_code == 200


def test_a_null_byte_in_a_page_path_is_not_found(client, bundle):
    assert client.get("/a%00b").status_code == 404


def test_release_changelog_survives_hostile_commit_subjects(tmp_path):
    workflow = Path(__file__).resolve().parents[2] / ".github" / "workflows" / "release.yml"
    if not workflow.is_file():
        pytest.skip("workflow is not part of this checkout")
    script = textwrap.dedent(workflow.read_text().split("python3 <<'PY'\n", 1)[1].split("\n          PY\n", 1)[0])
    bullets = tmp_path / "bullets.md"
    subject = r"- fix ]]></Changes><Config Name='x'/> \1 \g<9> \d (abc1234)"
    bullets.write_text(subject)
    script = script.replace("/tmp/change-bullets.md", str(bullets))
    template = tmp_path / "templates" / "cleanarr.xml"
    template.parent.mkdir()
    template.write_text("<Container><Date>2000-01-01</Date><Changes>old</Changes></Container>")

    # Twice, because the second run parses what the first one wrote.
    for version in ("1", "2"):
        env = {**os.environ, "VERSION": version, "DAY": "2000-01-02"}
        subprocess.run([sys.executable, "-I", "-c", script], cwd=tmp_path, env=env, check=True)

    root = ET.parse(template).getroot()
    assert [child.tag for child in root] == ["Date", "Changes"]
    assert r"\1 \g<9>".replace("<", "\u2039") in root.find("Changes").text
