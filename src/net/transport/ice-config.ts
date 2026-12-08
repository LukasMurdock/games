import { DEFAULT_ICE_SERVERS, readIceServers } from "./ice-server-config";

const REQUEST_TIMEOUT_MS = 2_500;
const CACHE_MS = 5 * 60_000;
const RETRY_MS = 10_000;

let pending: Promise<RTCIceServer[]> | undefined;
let cached: { iceServers: RTCIceServer[]; expiresAt: number } | undefined;

export async function getIceServers(): Promise<RTCIceServer[]> {
  if (typeof window === "undefined") return DEFAULT_ICE_SERVERS;
  if (cached && cached.expiresAt > Date.now()) return cached.iceServers;
  pending ??= loadIceServers().then((iceServers) => {
    const lifetime = iceServers ? CACHE_MS : RETRY_MS;
    cached = { iceServers: iceServers ?? DEFAULT_ICE_SERVERS, expiresAt: Date.now() + lifetime };
    pending = undefined;
    return cached.iceServers;
  });
  return pending;
}

async function loadIceServers() {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
  });

  try {
    const request = async () => {
      const response = await fetch("/api/ice-servers", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (response.ok) return readIceServers(await response.json());
    };
    return await Promise.race([request(), deadline]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
