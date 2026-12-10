import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { AuthStatus } from "./api";
import { json, mockFetch } from "./test/http";

function status(overrides: Partial<AuthStatus> = {}): AuthStatus {
  return { setup_required: false, sso: { enabled: false, label: "" }, password_login: true, ...overrides };
}

const signedOut = () => json({ detail: "Not signed in" }, 401);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("App auth screens", () => {
  it("asks for an admin account on first run", async () => {
    const fetchMock = mockFetch({ "GET /api/auth/status": () => json(status({ setup_required: true })) });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { name: "Create admin account" });
    await user.type(screen.getByLabelText("Username"), "admin");
    await user.type(screen.getByLabelText("Password"), "password-one");
    await user.type(screen.getByLabelText("Confirm password"), "password-two");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(screen.getByText("Passwords do not match")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shows the server error when login fails", async () => {
    mockFetch({
      "GET /api/auth/status": () => json(status()),
      "GET /api/auth/me": signedOut,
      "POST /api/auth/login": () => json({ detail: "Invalid username or password" }, 401),
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { name: "Sign in" });
    await user.type(screen.getByLabelText("Username"), "admin");
    await user.type(screen.getByLabelText("Password"), "wrong");
    await user.click(screen.getByRole("button", { name: "Continue" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Invalid username or password");
  });

  it("offers only SSO when password login is off", async () => {
    mockFetch({
      "GET /api/auth/status": () => json(status({ sso: { enabled: true, label: "Pocket ID" }, password_login: false })),
      "GET /api/auth/me": signedOut,
    });
    render(<App />);

    const link = await screen.findByRole("link", { name: "Sign in with Pocket ID" });
    expect(link.getAttribute("href")).toBe("/api/auth/oidc/login");
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("explains an SSO error and strips it from the URL", async () => {
    window.history.replaceState(null, "", "/?sso_error=denied");
    mockFetch({
      "GET /api/auth/status": () => json(status({ sso: { enabled: true, label: "Pocket ID" } })),
      "GET /api/auth/me": signedOut,
    });
    render(<App />);

    expect((await screen.findByRole("alert")).textContent).toBe("Your account is not allowed to use Cleanarr.");
    expect(window.location.search).toBe("");
  });
});
