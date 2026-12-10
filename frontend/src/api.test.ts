import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, onAuthChange } from "./api";
import { json, mockFetch } from "./test/http";

afterEach(() => vi.unstubAllGlobals());

describe("api request", () => {
  it("sends JSON bodies with credentials", async () => {
    const fetchMock = mockFetch({ "POST /api/auth/login": () => json({ username: "admin" }) });

    await expect(api.login("admin", "hunter22")).resolves.toEqual({ username: "admin" });

    const [, init] = fetchMock.mock.calls[0];
    expect(init?.credentials).toBe("include");
    expect(init?.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(JSON.parse(String(init?.body))).toEqual({ username: "admin", password: "hunter22" });
  });

  it("drops empty query params", async () => {
    const fetchMock = mockFetch({ "GET /api/library": () => json({ items: [] }) });

    await api.library({ q: "dune", sort: "", page: "2" });

    expect(fetchMock.mock.calls[0][0]).toBe("/api/library?q=dune&page=2");
  });

  it("returns an empty object for 204", async () => {
    mockFetch({ "DELETE /api/whitelist/3": () => new Response(null, { status: 204 }) });

    await expect(api.removeWhitelist(3)).resolves.toEqual({});
  });

  it("raises ApiError with the server detail", async () => {
    mockFetch({ "POST /api/cleanup": () => json({ detail: "Sync in progress" }, 409) });

    const error = await api.cleanup([], false).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, message: "Sync in progress" });
  });

  it("falls back to message, then status text", async () => {
    mockFetch({
      "GET /api/whitelist": () => json({ message: "Database locked" }, 500),
      "GET /api/logs": () => new Response("<html>", { status: 502, statusText: "Bad Gateway" }),
    });

    await expect(api.whitelist()).rejects.toThrow("Database locked");
    await expect(api.logs({})).rejects.toThrow("Bad Gateway");
  });

  it("signals sign-out on 401, except from auth endpoints", async () => {
    const listener = vi.fn();
    const unsubscribe = onAuthChange(listener);
    mockFetch({
      "GET /api/auth/me": () => json({ detail: "Not signed in" }, 401),
      "GET /api/settings": () => json({ detail: "Not signed in" }, 401),
    });

    await expect(api.me()).rejects.toThrow();
    expect(listener).not.toHaveBeenCalled();

    await expect(api.settings()).rejects.toThrow();
    expect(listener).toHaveBeenCalledWith(false);
    unsubscribe();
  });
});

describe("downloadBackup", () => {
  it("uses the filename from Content-Disposition", async () => {
    mockFetch({
      "GET /api/settings/backup": () =>
        json({}, 200, { "Content-Disposition": 'attachment; filename="cleanarr-2026-12-10.json"' }),
    });

    await expect(api.downloadBackup()).resolves.toMatchObject({ filename: "cleanarr-2026-12-10.json" });
  });

  it("falls back to a default filename", async () => {
    mockFetch({ "GET /api/settings/backup": () => json({}) });

    await expect(api.downloadBackup()).resolves.toMatchObject({ filename: "cleanarr-config.json" });
  });
});
