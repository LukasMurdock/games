export function summarizeIceCandidates(sdp: string) {
  const byType = { host: 0, srflx: 0, prflx: 0, relay: 0 };
  const byTransport = { udp: 0, tcp: 0 };
  let mdnsHosts = 0;
  let total = 0;
  let application = false;

  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) application = /^m=application\s+[1-9]\d*\s/.test(line);
    if (!application) continue;
    const candidate = /^a=candidate:\S+ 1 (udp|tcp) \d+ (\S+) (\d+) typ (host|srflx|prflx|relay)(?:\s|$)/i.exec(line);
    if (!candidate) continue;
    const [, protocol, address, port, kind] = candidate;
    if (Number(port) < 1 || Number(port) > 65535) continue;
    const transport = protocol.toLowerCase() as keyof typeof byTransport;
    const type = kind.toLowerCase() as keyof typeof byType;
    byType[type]++;
    byTransport[transport]++;
    total++;
    if (type === "host" && /\.local\.?$/i.test(address)) mdnsHosts++;
  }

  return { total, byType, byTransport, mdnsHosts };
}

export function safeIceServerUrl(url: string) {
  const match = /^(stuns?|turns?):((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})(:\d+)?(\?transport=(?:udp|tcp))?$/i.exec(url);
  if (!match || /\.local$/i.test(match[2])) return "[server URL unavailable or redacted]";
  return url;
}
