import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { json, mockFetch } from "./test/http";

const idle = { status: "idle", message: "" };

function signedIn(path: string, routes: Parameters<typeof mockFetch>[0]) {
  window.history.replaceState(null, "", path);
  mockFetch({
    "GET /api/auth/status": () => json({ setup_required: false, sso: { enabled: false, label: "" }, password_login: true }),
    "GET /api/auth/me": () => json({ username: "admin", method: "password", using_default_password: false }),
    "GET /api/sync": () => json(idle),
    "GET /api/unmatched": () => json({ stats: { count: 0 } }),
    ...routes,
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("Single sign-on settings", () => {
  it("sends the current password when only SSO fields change, even with the username locked", async () => {
    let sent: { current_password: string | null; values: Record<string, string> } | undefined;
    signedIn("/settings", {
      "GET /api/settings": () =>
        json({ values: { oidc_issuer: "", oidc_client_id: "" }, locked: ["auth_username"], username: "admin", username_locked: true, sync: idle }),
      "PUT /api/settings": (init) => {
        sent = JSON.parse(String(init?.body));
        return json({ ok: true });
      },
    });
    const user = userEvent.setup();
    render(<App />);

    await user.type(await screen.findByLabelText("Issuer URL"), "https://id.example.com");
    await user.type(screen.getByLabelText("Current password"), "made-up-password");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    await vi.waitFor(() => expect(sent).toBeDefined());
    expect(sent!.values.oidc_issuer).toBe("https://id.example.com");
    expect(sent!.current_password).toBe("made-up-password");
  });
});

describe("Unmatched bulk actions", () => {
  const row = { id: 1, source: "seerr", media_type: "movie", title: "Only Searched Row", year: 2000, tmdb_id: 1, kind: "seerr_missing", reason: "", requested_by: "", links: {} };

  it("does not preview a searched table as what Clear all will remove", async () => {
    signedIn("/unmatched", {
      "GET /api/unmatched": () => json({ items: [row], total: 1, page: 1, pages: 1, stats: { count: 12, seerr_missing: 12 }, sync: idle }),
      "GET /api/unmatched/ignored": () => json({ items: [] }),
      "GET /api/matches/review": () => json({ items: [] }),
      "GET /api/matches/decisions": () => json({ items: [] }),
    });
    const user = userEvent.setup();
    render(<App />);

    await user.type(await screen.findByRole("searchbox"), "only");
    await new Promise((resolve) => setTimeout(resolve, 500)); // let the debounced search apply
    await user.click(screen.getByRole("button", { name: "Clear all stale Seerr" }));

    expect(screen.getByText("Your search and filters do not narrow this.")).toBeTruthy();
    expect(screen.getByText(/every stale Seerr record \(12\)/)).toBeTruthy();
    expect(screen.queryByRole("listitem")).toBeNull();
  });
});
