import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { json, mockFetch } from "./test/http";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("brings the bars back when a focused field is removed without a focusout", async () => {
  mockFetch({
    "GET /api/auth/status": () => json({ setup_required: false, username: null, sso: { enabled: false }, password_login: true }),
  });
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  HTMLElement.prototype.scrollIntoView = vi.fn(); // jsdom has none
  render(<App />);
  await screen.findByRole("heading", { name: "Sign in" });
  const field = document.body.appendChild(document.createElement("input"));
  // Stand in for Safari: jsdom does send focusout on removal, so keep it from reaching the document.
  field.addEventListener("focusout", (event) => event.stopPropagation());
  field.focus();
  expect(document.documentElement.classList.contains("keyboard-open")).toBe(true);
  field.remove();
  await waitFor(() => expect(document.documentElement.classList.contains("keyboard-open")).toBe(false));
});
