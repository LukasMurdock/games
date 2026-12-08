import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebRTCPeerConnection } from "./webrtc";

const APPLICATION = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
const HOST = "a=candidate:1 1 udp 123 private-host.local 5000 typ host\r\n";
const SRFLX = "a=candidate:2 1 udp 123 192.0.2.1 5001 typ srflx\r\n";
const RELAY = "a=candidate:3 1 tcp 123 192.0.2.2 5002 typ relay tcptype passive\r\n";
const ICE_URL = "stun:stun.cloudflare.com:3478";
const TIMEOUT = 500;

class FakeConnection extends EventTarget {
  static current: FakeConnection;
  iceGatheringState: RTCIceGatheringState = "new";
  localDescription: RTCSessionDescriptionInit | null = null;
  start = vi.fn<(description: RTCSessionDescriptionInit) => Promise<void>>();
  removeEventListener = vi.fn(super.removeEventListener.bind(this));

  constructor() {
    super();
    FakeConnection.current = this;
  }

  createDataChannel(_label: string, options: RTCDataChannelInit) {
    return Object.assign(new EventTarget(), {
      ordered: options.ordered,
      maxRetransmits: options.maxRetransmits ?? null,
      maxPacketLifeTime: null,
      close: vi.fn(),
    });
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: APPLICATION };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: "answer", sdp: APPLICATION };
  }

  setRemoteDescription = vi.fn(async () => undefined);
  close = vi.fn();

  setLocalDescription(description: RTCSessionDescriptionInit) {
    this.iceGatheringState = "gathering";
    this.localDescription = description;
    return this.start(description);
  }

  setCandidates(candidates: string) {
    if (!this.localDescription) throw new Error("Missing local description");
    this.localDescription.sdp = APPLICATION + candidates;
  }

  complete() {
    this.iceGatheringState = "complete";
    this.dispatchEvent(new Event("icegatheringstatechange"));
  }

  candidate(candidate: { candidate: string } | null) {
    this.dispatchEvent(Object.assign(new Event("icecandidate"), { candidate }));
  }

  candidateError(url: string) {
    this.dispatchEvent(Object.assign(new Event("icecandidateerror"), {
      errorCode: 701, url, address: "192.0.2.3", errorText: "192.0.2.3 failed",
    }));
  }
}

function createPeer(role: "host" | "client" = "host") {
  const peer = new WebRTCPeerConnection({ peerId: "peer", role, iceServers: [], iceGatheringTimeoutMs: TIMEOUT });
  const connection = FakeConnection.current;
  connection.start.mockResolvedValue(undefined);
  return { peer, connection };
}

async function startOffer() {
  const pair = createPeer();
  const result = pair.peer.createOffer();
  await vi.advanceTimersByTimeAsync(0);
  return { ...pair, result };
}

describe("WebRTC ICE gathering", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", FakeConnection);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["host", "client"] as const)("handles synchronous completion before setLocalDescription resolves (%s)", async (role) => {
    const { peer, connection } = createPeer(role);
    connection.start.mockImplementation(async () => {
      connection.setCandidates(HOST);
      connection.complete();
    });
    const result = role === "host" ? peer.createOffer() : peer.acceptOffer({ type: "offer" });
    await expect(result).resolves.toEqual({
      type: role === "host" ? "offer" : "answer",
      sdp: APPLICATION + HOST,
    });
    expect(peer.status.gatheringDiagnostics).toMatchObject({ reason: "complete", role, state: "complete" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for the complete gathering state after setLocalDescription resolves", async () => {
    const { peer, connection, result } = await startOffer();
    connection.setCandidates(SRFLX);
    connection.complete();
    await expect(result).resolves.toEqual({ type: "offer", sdp: APPLICATION + SRFLX });
    expect(peer.status.gatheringDiagnostics?.reason).toBe("complete");
  });

  it("ignores an empty per-transport candidate and accepts a global null candidate", async () => {
    const { peer, connection, result } = await startOffer();
    connection.setCandidates(HOST);
    connection.candidate({ candidate: "" });
    await vi.advanceTimersByTimeAsync(0);
    expect(peer.status.gatheringDiagnostics).toBeUndefined();
    connection.candidate(null);
    await expect(result).resolves.toEqual({ type: "offer", sdp: APPLICATION + HOST });
    expect(peer.status.gatheringDiagnostics).toMatchObject({ reason: "null-candidate", state: "gathering" });
  });

  it("accepts a synchronous null candidate while gathering state remains unchanged", async () => {
    const { peer, connection } = createPeer();
    connection.start.mockImplementation(async () => {
      connection.setCandidates(HOST);
      connection.candidate(null);
    });
    await expect(peer.createOffer()).resolves.toMatchObject({ sdp: APPLICATION + HOST });
    expect(peer.status.gatheringDiagnostics?.reason).toBe("null-candidate");
  });

  it.each([
    { candidates: SRFLX + RELAY, counts: { srflx: 1, relay: 1 }, transport: { udp: 1, tcp: 1 }, mdnsHosts: 0 },
    { candidates: HOST, counts: { host: 1 }, transport: { udp: 1, tcp: 0 }, mdnsHosts: 1 },
  ])("takes a deadline snapshot of the live application SDP ($counts)", async ({ candidates, counts, transport, mdnsHosts }) => {
    const { peer, connection, result } = await startOffer();
    connection.setCandidates(candidates);
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    connection.setCandidates("");
    await expect(result).resolves.toEqual({ type: "offer", sdp: APPLICATION + candidates });
    expect(peer.status.gatheringDiagnostics).toMatchObject({
      reason: "timeout-snapshot",
      candidates: { byType: counts, byTransport: transport, mdnsHosts },
    });
    expect(JSON.stringify(peer.status.gatheringDiagnostics)).not.toMatch(/192\.0\.2|private-host/);
  });

  it("rechecks the complete state at the deadline when no event arrives", async () => {
    const { peer, connection, result } = await startOffer();
    connection.setCandidates(HOST);
    connection.iceGatheringState = "complete";
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    await expect(result).resolves.toMatchObject({ sdp: APPLICATION + HOST });
    expect(peer.status.gatheringDiagnostics?.reason).toBe("complete");
  });

  it("rejects an empty application section at the deadline with redacted server errors", async () => {
    const { peer, connection, result } = await startOffer();
    const rejection = expect(result).rejects.toThrow(/no usable candidates.*gathering.*timeout-empty.*701 \(stun:stun.cloudflare.com:3478\).*retry/i);
    connection.candidate({ candidate: HOST });
    connection.candidateError(ICE_URL);
    connection.candidateError("turn:192.0.2.3:3478");
    connection.setCandidates("m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" + SRFLX);
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    await rejection;
    expect(peer.status.gatheringDiagnostics?.candidates.total).toBe(0);
    expect(peer.status.gatheringDiagnostics?.serverErrors).toEqual([
      { code: 701, url: ICE_URL },
      { code: 701, url: "[server URL unavailable or redacted]" },
    ]);
  });

  it("rejects completed SDP without candidates", async () => {
    const { connection, result } = await startOffer();
    connection.complete();
    await expect(result).rejects.toThrow(/no usable candidates.*complete/i);
  });

  it("cancels while setLocalDescription is pending and cleans up once", async () => {
    const { peer, connection } = createPeer();
    let applyDescription = () => {};
    connection.start.mockImplementation(() => new Promise((resolve) => { applyDescription = resolve; }));
    const result = peer.createOffer();
    const rejection = expect(result).rejects.toThrow("Peer connection is closed.");
    await vi.advanceTimersByTimeAsync(0);
    peer.close();
    await rejection;
    expect(connection.removeEventListener.mock.calls.map(([event]) => event)).toEqual([
      "icegatheringstatechange", "icecandidate", "icecandidateerror",
    ]);
    expect(vi.getTimerCount()).toBe(0);
    const diagnostics = peer.status.gatheringDiagnostics;
    expect(diagnostics?.reason).toBe("closed");
    applyDescription();
    connection.complete();
    connection.candidate(null);
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    expect(peer.status.gatheringDiagnostics).toBe(diagnostics);
  });

  it("cleans up if applying the local description fails", async () => {
    const { peer, connection } = createPeer();
    const failure = new Error("Could not apply local description");
    connection.start.mockRejectedValue(failure);
    await expect(peer.createOffer()).rejects.toBe(failure);
    expect(peer.status.gatheringDiagnostics?.reason).toBe("description-error");
    expect(connection.removeEventListener).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });
});
