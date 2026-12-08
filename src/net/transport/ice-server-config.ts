export const DEFAULT_ICE_SERVERS = [{ urls: "stun:stun.cloudflare.com:3478" }];

type IceServer = {
  urls: string | string[];
  username?: string;
  credential?: string;
};

function isIceServerUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  const match = /^(stuns?|turns?):(\[[a-f\d:]+\]|[a-z\d.-]+)(?::(\d{1,5}))?(\?transport=(?:udp|tcp))?$/i.exec(url);
  if (!match) return false;
  const [, scheme, host, port, transport] = match;
  if (port && (Number(port) === 0 || Number(port) > 65535)) return false;
  if (transport && /^stun/i.test(scheme)) return false;
  try {
    new URL(`http://${host}`);
    return true;
  } catch {
    return false;
  }
}

function readIceServer(value: unknown): IceServer | undefined {
  if (!value || typeof value !== "object" || !("urls" in value)) return;
  const urls = Array.isArray(value.urls) ? value.urls : [value.urls];
  if (!urls.length || !urls.every(isIceServerUrl)) return;
  const server = { urls: Array.isArray(value.urls) ? urls : urls[0] };
  if (!urls.some((url) => /^turns?:/i.test(url))) return server;

  if (
    "username" in value && typeof value.username === "string" && value.username.length > 0
    && "credential" in value && typeof value.credential === "string" && value.credential.length > 0
  ) return { ...server, username: value.username, credential: value.credential };
}

export function readIceServers(value: unknown): IceServer[] | undefined {
  if (!value || typeof value !== "object" || !("iceServers" in value)) return;
  if (!Array.isArray(value.iceServers) || !value.iceServers.length) return;
  const iceServers: IceServer[] = [];
  for (const entry of value.iceServers) {
    const server = readIceServer(entry);
    if (!server) return;
    iceServers.push(server);
  }
  return iceServers;
}
