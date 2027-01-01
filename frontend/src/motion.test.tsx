import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { json, mockFetch } from "./test/http";

const idle = { status: "idle", message: "" };
const item = (id: number, title: string) => ({
  id, media_type: "movie", tmdb_id: id, tvdb_id: 0, title, year: 2000, art_url: "", size_bytes: 1, requested_by: "", requested_at: "",
  last_watched_at: null, play_count: 0, watchers: [], whitelisted: false, links: {}, rating: null,
});

let deletes: string[][];

beforeEach(() => {
  deletes = [];
  let items = [item(1, "Iron Wren"), item(2, "Estuary")];
  // jsdom has neither; with both present the app takes its animated path.
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  Element.prototype.animate = vi.fn(() => ({ cancel() {} }) as unknown as Animation);
  mockFetch({
    "GET /api/auth/status": () => json({ setup_required: false, sso: { enabled: false, label: "" }, password_login: true }),
    "GET /api/auth/me": () => json({ username: "admin", method: "password", using_default_password: false }),
    "GET /api/sync": () => json(idle),
    "GET /api/unmatched": () => json({ stats: { count: 0 } }),
    "GET /api/library": () => json({ items, stats: { count: items.length, pages: 1 }, total: items.length, page: 1, page_size: 50, sync: idle }),
    "POST /api/cleanup": (init) => {
      const titles = JSON.parse(String(init?.body)).items.map((row: { title: string }) => row.title);
      deletes.push(titles);
      items = items.filter((row) => !titles.includes(row.title));
      return json({ results: titles.map((title: string) => ({ title, ok: true })) });
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  delete (Element.prototype as Partial<Element>).animate;
});

async function openDialog(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("checkbox", { name: "Select Iron Wren" }));
  await user.click(screen.getByRole("button", { name: "Delete from disk" }));
  return screen.getByRole("dialog", { name: "Delete from disk" });
}

it("keeps a cancelled delete dialog inert while it leaves, then drops it", async () => {
  const user = userEvent.setup();
  render(<App />);
  const dialog = await openDialog(user);

  const cancel = within(dialog).getByRole("button", { name: "Cancel" });
  const remove = within(dialog).getByRole("button", { name: "Delete 1 title" });
  expect(document.activeElement).toBe(cancel);
  await user.tab();
  expect(document.activeElement).toBe(remove);
  await user.tab();
  expect(document.activeElement).toBe(cancel);

  await user.keyboard("{Escape}");
  const leaving = document.querySelector<HTMLElement>(".modal-back.leaving");
  expect(leaving?.inert).toBe(true);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Delete from disk" }));
  remove.click();
  expect(deletes).toEqual([]);
  await waitFor(() => expect(document.querySelector(".leaving")).toBeNull());
});

it("removes a deleted row once it has faded and keeps the rest", async () => {
  const user = userEvent.setup();
  render(<App />);
  await user.click(within(await openDialog(user)).getByRole("button", { name: "Delete 1 title" }));

  await waitFor(() => expect(screen.queryByText("Iron Wren")).toBeNull());
  expect(screen.getByText("Estuary")).toBeTruthy();
  expect(deletes).toEqual([["Iron Wren"]]);
});
