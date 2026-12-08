import { afterEach, describe, expect, it, vi } from "vitest";
import { DirectInviteCodec } from "../../../net/invite/codec";
import { decodeDirectFragment, encodeResponseFragment } from "../../../net/invite/fragment";
import { createDirectInvite, createDirectResponse } from "../../../net/invite/proof";
import { GameNetCodec } from "../../../net/protocol/codec";
import { configurableDrivingPayloadCodec } from "./configurable-protocol";
import { HostedDrivingSession } from "./hosted-session";
import { JoinedDrivingSession } from "./joined-session";
import { createMultiplayerDrivingConfig } from "./ruleset";

const mocks = vi.hoisted(() => ({
  answer: vi.fn<() => Promise<RTCSessionDescriptionInit>>(),
  offer: vi.fn<() => Promise<RTCSessionDescriptionInit>>(),
  accept: vi.fn<() => Promise<void>>(),
  closed: vi.fn(),
  consume: vi.fn<(fragment: string) => Promise<{ accepted: boolean }>>(),
  status: vi.fn<(connection: RTCPeerConnectionState, channels?: RTCDataChannelState) => void>(),
  send: vi.fn<(bytes: Uint8Array) => void>(),
  receive: vi.fn<(bytes: Uint8Array) => void>(),
}));

vi.mock("../../../net/transport/webrtc", () => ({
  WebRTCPeerConnection: class {
    readonly peerId: string;
    private handlers = new Set<() => void>();
    private isClosed = false;
    constructor({ peerId }: { peerId: string }) { this.peerId = peerId; }
    createOffer = mocks.offer;
    acceptOffer = mocks.answer;
    acceptAnswer = mocks.accept;
    onReliable(handler: typeof mocks.receive) {
      if (this.peerId === "direct-host") mocks.receive.mockImplementation(handler);
    }
    onRealtime() {}
    onError() {}
    sendReliable = mocks.send;
    onStatus(handler: (status: {
      connection: RTCPeerConnectionState;
      reliable?: RTCDataChannelState;
      realtime?: RTCDataChannelState;
    }) => void) {
      mocks.status.mockImplementation((connection, channels) => handler({
        connection, reliable: channels, realtime: channels,
      }));
    }
    onClose(handler: () => void) { this.handlers.add(handler); }
    close() {
      if (this.isClosed) return;
      this.isClosed = true;
      mocks.closed();
      for (const handler of this.handlers) handler();
    }
  },
}));

vi.mock("../../../net/invite/handoff", () => ({
  DirectResponseReceiver: class {
    constructor(_sessionId: Uint8Array, consume: typeof mocks.consume) {
      mocks.consume.mockImplementation(consume);
    }
    close() {}
  },
}));

const base = "https://example.test/drive/";
const world = {
  spawn: { x: 0, z: 0, heading: 0 },
  isOnPavement: () => true,
  queryCollision: () => null,
  isOutsideBoundary: () => false,
};
const codec = new DirectInviteCodec();

afterEach(() => vi.resetAllMocks());

describe("Drive multiplayer session lifecycle", () => {
  it("creates a lobby invite, consumes its answer, connects and closes", async () => {
    const dispose = vi.fn();
    const host = new HostedDrivingSession(world, base, dispose);
    try {
      host.setPaused(true);
      expect(host.paused).toBe(true);
      expect(host.canResume).toBe(true);
      mocks.offer.mockResolvedValue({ type: "offer", sdp: "offer" });
      mocks.accept.mockImplementation(async () => {
        expect(slot.status).toBe("connecting");
        mocks.status("connected");
      });
      const slot = await host.createInvite(" Alex ");
      expect(slot.name).toBe("Alex");
      expect(slot.status).toBe("waiting");
      const decoded = decodeDirectFragment(new URL(slot.inviteUrl).hash, codec);
      if (!decoded.ok || decoded.value.message.type !== "invite") throw new Error("Expected an invite.");
      const answer = await createDirectResponse(decoded.value.message, "answer");
      const result = await mocks.consume(encodeResponseFragment(answer, codec));
      expect(result.accepted).toBe(true);
      expect(slot.status).toBe("connected");
      slot.close();
      mocks.status("connected");
      expect(slot.status).toBe("closed");
    } finally {
      host.close();
      host.close();
    }
    expect(host.state).toBe("closed");
    expect(host.canResume).toBe(false);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("preserves a failed invite after the peer closes", async () => {
    const host = new HostedDrivingSession(world, base);
    try {
      mocks.offer.mockResolvedValue({ type: "offer", sdp: "offer" });
      const slot = await host.createInvite();
      mocks.status("failed");
      slot.close();
      mocks.status("connected");
      expect(slot.status).toBe("failed");
    } finally {
      host.close();
    }
  });

  it("reserves seats while gathering and discards offers completed after shutdown", async () => {
    const host = new HostedDrivingSession(world, base);
    let completeOffer: (value: RTCSessionDescriptionInit) => void = () => undefined;
    const offer = new Promise<RTCSessionDescriptionInit>((resolve) => { completeOffer = resolve; });
    mocks.offer.mockReturnValue(offer);
    const invites = Array.from({ length: 7 }, () => host.createInvite());
    const settled = Promise.allSettled(invites);
    await expect(host.createInvite()).rejects.toThrow("eight-player limit");
    host.close();
    completeOffer({ type: "offer", sdp: "offer" });
    expect((await settled).map(({ status }) => status)).toEqual(Array(7).fill("rejected"));
    expect(mocks.closed).toHaveBeenCalledTimes(7);
  });

  it("waits for the new epoch and disposes the outgoing world once", async () => {
    const oldWorld = vi.fn();
    const newWorld = vi.fn();
    const host = new HostedDrivingSession(world, base, oldWorld);
    try {
      await vi.waitFor(() => expect(host.state).toBe("connected"));
      host.reconfigure(createMultiplayerDrivingConfig(world, "crosswind", "chase"), newWorld);
      expect(host.paused).toBe(true);
      expect(host.canResume).toBe(false);
      expect(host.readiness.unreadyPlayers).toEqual(["host"]);
      expect(oldWorld).toHaveBeenCalledOnce();
      host.sendInput({ steering: 0, throttle: 0, brake: false, handbrake: false, readyEpoch: 1 });
      await vi.waitFor(() => expect(host.canResume).toBe(true));
      host.setPaused(false);
      expect(host.readiness.waiting).toBe(false);
      expect(host.paused).toBe(false);
    } finally {
      host.close();
    }
    expect(newWorld).toHaveBeenCalledOnce();
  });

  it("requires both guest channels and WELCOME, and ignores late transport callbacks after close", async () => {
    const invite = createDirectInvite({ sessionId: new Uint8Array(16), peerSlot: 1, offerSdp: "offer" });
    mocks.answer.mockResolvedValue({ type: "answer", sdp: "answer" });
    const guest = await JoinedDrivingSession.create(invite, base);
    expect(guest.state).toBe("negotiating");
    mocks.status("connected");
    expect(mocks.send).not.toHaveBeenCalled();
    mocks.status("connected", "open");
    mocks.status("connected", "open");
    expect(mocks.send).toHaveBeenCalledOnce();

    const protocol = new GameNetCodec(configurableDrivingPayloadCodec);
    const hello = protocol.decodeForChannel(mocks.send.mock.calls[0][0], "reliable");
    if (!hello.ok || hello.value.type !== "hello") throw new Error("Expected HELLO.");
    mocks.receive(protocol.encode({
      type: "welcome",
      protocolMajor: 1,
      playerId: "guest-1",
      gameId: hello.value.gameId,
      rulesetId: hello.value.rulesetId,
      features: [],
    }));
    expect(guest.state).toBe("connected");
    expect(guest.playerId).toBe("guest-1");
    guest.close();
    guest.close();
    mocks.status("connected", "open");
    await Promise.resolve();
    expect(guest.state).toBe("closed");
    expect(guest.update(performance.now())).toBeNull();
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.closed).toHaveBeenCalledOnce();
  });

  it.each(["offer", "proof", "encoding", "url"])("closes the guest peer when %s creation fails", async (stage) => {
    const invite = createDirectInvite({ sessionId: new Uint8Array(16), peerSlot: 1, offerSdp: "offer" });
    mocks.answer.mockResolvedValue({ type: "answer", sdp: "answer" });
    if (stage === "offer") mocks.answer.mockRejectedValue(new Error("ICE failure"));
    if (stage === "proof") invite.inviteSecret = new Uint8Array();
    if (stage === "encoding") mocks.answer.mockResolvedValue({ type: "answer", sdp: "a".repeat(1_000_000) });
    await expect(JoinedDrivingSession.create(invite, stage === "url" ? "" : base)).rejects.toThrow();
    expect(mocks.closed).toHaveBeenCalledOnce();
  });
});
