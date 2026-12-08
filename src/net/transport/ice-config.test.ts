import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ICE_SERVERS } from "./ice-server-config";

const TURN_SERVERS = [{
  urls: ["turn:turn.cloudflare.com:443?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"],
  username: "ephemeral-user",
  credential: "ephemeral-password",
}];

describe("browser ICE server configuration", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("window", {});
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shares an in-flight request and refreshes the cached credentials", async () => {
    const fetch = vi.fn(async () => Response.json({ iceServers: TURN_SERVERS }));
    vi.stubGlobal("fetch", fetch);
    const { getIceServers } = await import("./ice-config");

    await expect(Promise.all([getIceServers(), getIceServers()])).resolves.toEqual([TURN_SERVERS, TURN_SERVERS]);
    await expect(getIceServers()).resolves.toEqual(TURN_SERVERS);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/ice-servers", {
      cache: "no-store",
      signal: expect.any(AbortSignal),
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await expect(getIceServers()).resolves.toEqual(TURN_SERVERS);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    () => Promise.reject(new TypeError("offline")),
    () => Promise.resolve(new Response(null, { status: 502 })),
    () => Promise.resolve(new Response("not JSON")),
    () => Promise.resolve(Response.json({ iceServers: [{ urls: "stun://invalid" }] })),
    () => Promise.resolve(Response.json({ iceServers: [{ urls: ["turn:turn.cloudflare.com:443"] }] })),
  ])("falls back when the endpoint is unavailable or invalid", async (response) => {
    const fetch = vi.fn(response);
    vi.stubGlobal("fetch", fetch);
    const { getIceServers } = await import("./ice-config");

    await expect(getIceServers()).resolves.toEqual(DEFAULT_ICE_SERVERS);
    await expect(getIceServers()).resolves.toEqual(DEFAULT_ICE_SERVERS);
    expect(fetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds the request even if fetch never settles and retries the fallback later", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(Response.json({ iceServers: TURN_SERVERS }));
    vi.stubGlobal("fetch", fetch);
    const { getIceServers } = await import("./ice-config");

    const result = getIceServers();
    await vi.advanceTimersByTimeAsync(2_500);
    await expect(result).resolves.toEqual(DEFAULT_ICE_SERVERS);
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(getIceServers()).resolves.toEqual(TURN_SERVERS);
  });
});
