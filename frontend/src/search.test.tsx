import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { json, mockFetch } from "./test/http";

const item = (id: number, title: string, extra: object = {}) => ({
  id, media_type: "movie", tmdb_id: id, tvdb_id: 0, title, year: 2000, art_url: "", size_bytes: 0, radarr_id: id,
  radarr_4k_id: null, sonarr_id: null, requested_by: "", requested_at: "", last_watched_at: null, play_count: 0,
  watcher_count: 0, watchers: [], sources: [], whitelisted: false, whitelist_id: null, whitelist_reason: "", links: {},
  rating: null, rating_votes: 0, rating_source: "", ...extra,
});

const library = (items: object[], stats: object = {}) =>
  json({ items, stats: { count: items.length, pages: 1, ...stats }, total: items.length, page: 1, page_size: 50, sync: { status: "idle", message: "" } });

// mockFetch routes ignore the query string, so the search term is read off the request here.
function signedIn(respond: (q: string, watched: string) => Response | Promise<Response>) {
  const fetchMock = mockFetch({
    "GET /api/auth/status": () => json({ setup_required: false, sso: { enabled: false, label: "" }, password_login: true }),
    "GET /api/auth/me": () => json({ username: "admin", method: "password", using_default_password: false }),
    "GET /api/sync": () => json({ status: "idle", message: "" }),
    "GET /api/unmatched": () => json({ stats: { count: 0 } }),
  });
  const routed = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname !== "/api/library") return routed(input, init);
    return respond(url.searchParams.get("q") ?? "", url.searchParams.get("watched") ?? "");
  });
}

const searchBox = () => screen.findByRole("searchbox") as Promise<HTMLInputElement>;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe("Search", () => {
  it("ignores a response that arrives after a newer one", async () => {
    let releaseSlow: (() => void) | undefined;
    signedIn((q) => {
      if (q === "a") return new Promise((resolve) => { releaseSlow = () => resolve(library([item(1, "Stale result")])); });
      return library(q === "ab" ? [item(2, "Fresh result")] : []);
    });
    const user = userEvent.setup();
    render(<App />);

    const box = await searchBox();
    await user.type(box, "a");
    await vi.waitFor(() => expect(releaseSlow).toBeDefined());
    await user.type(box, "b");
    await screen.findByText("Fresh result");
    releaseSlow!();
    await wait(50);

    expect(screen.queryByText("Stale result")).toBeNull();
    expect(screen.getByText("Fresh result")).toBeTruthy();
  });

  it('focuses with "/" and clears with Escape', async () => {
    signedIn(() => library([]));
    const user = userEvent.setup();
    render(<App />);

    const box = await searchBox();
    await user.keyboard("/");
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe("");
    await user.keyboard("and/or");
    expect(box.value).toBe("and/or");
    await user.keyboard("{Escape}");
    expect(box.value).toBe("");
  });

  it("says why a row matched", async () => {
    signedIn(() => library([item(1, "Heat", { match_requester: "Robin", match_watchers: ["sam", "kim"] })]));
    render(<App />);

    expect(await screen.findByText("Matched requester Robin · watchers sam, kim")).toBeTruthy();
  });

  it("offers a way out of an empty search", async () => {
    signedIn((q, watched) => {
      if (watched === "protected") return library([item(1, "Kept title", { whitelisted: true })]);
      return library([], q ? { whitelisted: 1 } : {});
    });
    const user = userEvent.setup();
    render(<App />);

    const box = await searchBox();
    await user.type(box, "kept");
    await screen.findByText("No titles match “kept”.");
    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(box.value).toBe("");

    await user.type(box, "kept");
    await user.click(await screen.findByRole("button", { name: "Show 1 protected" }));
    expect(await screen.findByText("Kept title")).toBeTruthy();
  });
});
