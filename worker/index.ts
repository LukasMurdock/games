import { DEFAULT_ICE_SERVERS, readIceServers } from "../src/net/transport/ice-server-config";

type WorkerEnv = Env & {
  CLOUDFLARE_TURN_KEY_ID?: string;
  CLOUDFLARE_TURN_API_TOKEN?: string;
};

const NO_STORE = { "Cache-Control": "no-store" };
const TURN_TTL_SECONDS = 2 * 60 * 60;

async function serveIceServers(request: Request, env: WorkerEnv): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { ...NO_STORE, Allow: "GET" },
    });
  }
  const { CLOUDFLARE_TURN_KEY_ID: keyId, CLOUDFLARE_TURN_API_TOKEN: token } = env;
  if (!keyId || !token) {
    return Response.json({ iceServers: DEFAULT_ICE_SERVERS }, { headers: NO_STORE });
  }

  try {
    const upstream = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
        signal: AbortSignal.timeout(2_000),
      },
    );
    if (upstream.ok) {
      const iceServers = readIceServers(await upstream.json());
      if (iceServers) return Response.json({ iceServers }, { headers: NO_STORE });
    }
  } catch {
    // The browser can continue with STUN while credential issuance is unavailable.
  }
  return Response.json({ iceServers: DEFAULT_ICE_SERVERS }, { headers: NO_STORE, status: 502 });
}

export default {
  fetch(request: Request, env: WorkerEnv): Response | Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/ice-servers") return serveIceServers(request, env);
    if (url.pathname === "/api/health") {
      return Response.json({ ok: true, service: "lukasmurdock-games" });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<WorkerEnv>;
