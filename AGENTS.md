# AGENTS.md

Cleanarr is a FastAPI + React app that reclaims disk from Radarr/Sonarr using watch history (Tautulli, Tracearr, Jellystat) and request data (Seerr / Overseerr / Jellyseerr).

## Layout

- `backend/app/`: FastAPI app. SQLite + poster cache under `DATA_DIR` (local `./data`, Docker `/data`).
- `backend/app/services/`: HTTP clients for each external app.
- `backend/tests/`: pytest. `conftest.py` must set `DATA_DIR` **before** importing `app` (`config` and `db` pin paths at import).
- `frontend/src/`: Vite + React 19. Almost everything lives in `App.tsx`; `api.ts` is the client.
- `frontend/src/*.test.ts(x)`: Vitest + Testing Library in jsdom; `src/test/http.ts` stubs `fetch` per route.
- `frontend/public/`: icons and the web manifest, copied to the bundle root by Vite. Generated, not hand-edited.
- Docker image: Node 24 builds the UI, Python 3.15 serves it from `backend/static`. Entrypoint drops to `PUID`/`PGID`.

## Commands

```bash
make test                         # backend suite in a throwaway container
cd backend && pip install -r requirements-dev.txt && pytest --cov=app
cd frontend && npm ci && npm run typecheck && npm test && npm run build
```

Local run: API `uvicorn app.main:app --reload --port 7585` from `backend/`; UI `npm run dev` from `frontend/` (Vite proxies `/api` to 7585). Docker: `make up` (optional `make env` copies `.env.example`).

CI (`.github/workflows/ci.yml`) runs backend pytest, frontend Vitest and frontend typecheck/build on every push and PR. Python 3.15, Node 24.

## Domain rules (do not regress)

**Secrets.** Never return API keys (or passwords) from `/api/settings`. Saved keys stay blank in the UI. Do not commit `.env`. Anything written through `add_log`, and any connection-test detail, goes through `security.redact` first, because upstream errors quote URLs that carry keys. A bare `.env` or a placeholder `CLEANARR_PASSWORD` must not overwrite a UI-set password; only a real env password seeds credentials.

**Security.** The SPA catch-all takes an attacker-controlled path: resolve it and confirm the result is still inside `STATIC_DIR` before serving, and never let an unknown `/api/...` fall through to `index.html`. It is registered even when no bundle was built, so the `bundle` fixture can exercise it instead of tests passing on a missing route. `index.html` is served `no-cache` because it names the hashed bundles. OpenAPI/`/docs` stay disabled. Sessions are `username:issued_at:nonce:sig`, expire at `SESSION_MAX_AGE`, and are signed with a key derived from the stored credentials plus `session_epoch` so a password change or logout invalidates them. Changing username/password requires the current password and returns a fresh cookie. Password checks (login and `current_password`) are throttled by `security.login_throttle` on client IP alone, counted before the password is verified. Only a caller with a valid session can bump `session_epoch` through logout. Compare secrets and user input with `security.same` (`hmac.compare_digest` raises on non-ASCII `str`). The anonymous SSO routes log failures only for a sign-in this server started, truncated and rate limited. `SecurityMiddleware` adds the CSP and hardening headers and rejects unsafe methods unless `Sec-Fetch-Site` is `same-origin`/`none` (or `Origin` matches `Host` when that header is absent). If you add an inline `<script>` or a new outbound origin, update `CONTENT_SECURITY_POLICY` with it.

**Single sign-on.** `oidc.py` runs the OIDC code flow (Pocket ID or any provider with discovery): PKCE, a signed `cleanarr_oidc` state cookie holding state/nonce/verifier, and an ID token checked against the JWKS for signature (asymmetric algorithms only), issuer, audience/azp, expiry and nonce. SSO sessions share the cookie format but are signed with a key derived from issuer, client ID and the allow lists, so changing any of them, or turning SSO off, signs those sessions out. Changing issuer, client ID, client secret or an allow list through `PUT /api/settings` requires the current password (an SSO session when no password exists), so a stolen session cannot repoint SSO. An email marked `email_verified: false` never satisfies the allow list. `OIDC_KEYS` are login settings: hidden by `CLEANARR_HIDE_SETTINGS`, locked by env, kept out of backups, and the client secret is treated like an API key (never returned, redacted). `CLEANARR_DISABLE_PASSWORD_LOGIN` is env-only and only applies while SSO is configured. Callback failures redirect to `/?sso_error=<code>`, never with upstream text in the URL.

**Settings.** `CLEANARR_HIDE_SETTINGS=1` hides all service URLs/keys, public links, and login from Settings (including unused services); `GET /api/settings` returns those values blank. `APP_SETTING_KEYS` (schedule + auto-delete) stay writable. Env-set values are locked even when the flag is off. Settings ends with a link to the GitHub repository; there is no in-app version or update check.

**Matching.** `CatalogIndex` matches tmdb → tvdb → imdb, then unique normalized primary title with exact year or ±1 (yearless only when the query has no year). Alternate / original titles only match with an exact year. Digit-only titles (e.g. `1917`) are not years. `normalize` keeps Unicode letters so non-Latin titles still match. Each linked row stores `seerr_match_via` and `seerr_title`. Title-guessed links (`title` / `title_alt`) are listed under Unmatched → Check matches, never on the Library page; the user either keeps or unlinks each one (`match_ignored.action`), an unlinked pair stays detached across syncs (`match_ignore_key` uses seerr_tvdb=0 because Seerr is TMDB-keyed), and pending checks count toward `stats.actionable`. Unmatched is Seerr ↔ *arr only. Ignore titles named `Unknown`. Skip Seerr blocklisted (status 6) and deleted (status 7) when deciding stale. `mediaAddedAt` alone is not proof Seerr still has the title. Seerr is keyed on TMDB, so a row with no TMDB id can never be added there.

**Restore.** A backup section that is present replaces what is stored; an absent one is left alone. Every section is validated before any is written.

**Ignored unmatched.** `unmatched_ignored` is a user preference: it survives a sync and `Clear library`, and only `DELETE /api/unmatched/ignored/{id}` removes an entry. Its key (kind, media type, tmdb, tvdb, lowercased title) deliberately leaves out the year so a metadata fix does not resurrect a row.

**Unmatched rows.** Each row carries a `kind` and a `seerr_state`. `seerr_missing` (states `available` / `orphan` / `requested`) is what Clear in Seerr acts on; `no_seerr` (`absent`) is what Add to Seerr acts on. `seerr_deleted` is history only: Seerr already let the title go so anyone can request it again, so never clear it, and keep it out of the nav badge and the Library Unmatched card (`stats.actionable`, and `kind != 'seerr_deleted'`). A deleted status wins over a `claimed` flag from another payload in the same sync. Name Seerr-only rows before falling back to `TMDB <id>`: look the title up through Seerr's TMDB proxy first (capped by `SEERR_TITLE_LOOKUPS`).

**Watch history.** Tautulli / Tracearr / Jellystat can all be enabled; the same play (same person, same title, within two hours) counts once. Jellystat auth is **only** `x-api-token`, never `Authorization`, never the token in two header casings (403/401). Prefer a live Tautulli rating key over the first hit. Hitting a history fetch cap, or a Jellystat library that fails to load, marks that source degraded so auto-delete fails closed. `services/http.py` raises on any status >= 300 it does not follow: a redirect must never read as an empty history or a finished delete. Jellystat matching should pass ProviderIds when present; history rows prefer `UserId` over activity `Id`.

**Deletes.** Whitelist (title substring or TMDB id) always wins. Manual cleanup deletes *arr files and the Seerr media row; Ban also blocklists in Seerr (try `/blocklist` then `/blacklist`, and do not claim Ban if both fail). A Seerr link that is an unconfirmed title guess is left alone (no Seerr delete or ban, and the result says the ban did not happen). Cleanup returns 409 while a sync is running, and a sync stays `running` until automatic delete has finished. Automatic delete is **off by default**, runs only after a **scheduled** sync (never “Sync now”), skips whitelist (re-read before each title), does not ban, caps per run, and uses Radarr/Sonarr `added_at`. Fail closed: no history source, a failed or truncated source, zero plays, missing `added_at`, any play with no timestamp (`watchers_json` marks it `untimed`), or nothing on disk (`size_bytes` 0, e.g. wanted or unreleased) → do not auto-delete. A new catalog row starts at the lowest availability rank so a no-file title stays `requested`. Library **Stale / unwatched** must use the same candidate rule. A protected title is hidden from every `/api/library` view (default, search included) except the **Protected** filter itself, since it can never be a deletion candidate; `stats.whitelisted` still counts it.

**UI.** Tabs are URL paths (`/users`, `/settings`, …). FastAPI must keep serving `index.html` for those so refresh works. Do not add a router library unless the UI is split up.

**Icons.** `/favicon.ico`, the PNGs and the manifest must stay real bitmaps served from the bundle root without a session, and the catch-all must keep answering `HEAD`: dashboards like Heimdall probe for an icon with `HEAD` and skip an inline SVG or a data URI. FastAPI does not derive `HEAD` from `@app.get`, so the route spells both out. The files come from `frontend/scripts/generate-icons.py`, which redraws the `Logo.tsx` mark with no imaging library because CI installs none. Change the logo and rerun the script; `test_icons.py` redraws the small tiles and fails if the committed bytes drifted.

**Mobile.** Below 720px the document scrolls (not `.page`), because iOS Safari leaves a blank strip above its floating bars and keyboard toolbar otherwise. The primary nav is the fixed bottom bar, not the header row; both render from `NAV_ITEMS`, so a new tab has to get a `NavIcon` case too. Keep inputs at 16px there (anything smaller makes iOS zoom on focus), keep fixed overlays clear of `--bottom-nav-height` and `--safe-bottom`, and keep modals above the bar (`z-index` 60 vs 45). While a text field has focus on a touch device, `useKeyboardAware` sets `html.keyboard-open`, which hides the bottom bar, the bulk bar and the save bar; anything new pinned to the bottom must hide under that class too.

## Style

- Python 3.15, `from __future__ import annotations`, httpx2 for outbound calls.
- Keep service clients small; put cross-service logic in `sync.py`, `identity.py`, `match.py`, `actions.py`.
- Add or extend tests next to the behavior you change (`backend/tests/test_*.py`). Auto-delete, Seerr status, and client headers already have coverage, so use those as the spec.
- Prefer a small, accurate change over a rewrite of `App.tsx` or `sync.py`.
