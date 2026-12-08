import { DirectInviteCodec } from "../../../net/invite/codec";
import { createDirectUrl, encodeResponseFragment } from "../../../net/invite/fragment";
import { createDirectResponse } from "../../../net/invite/proof";
import type { DirectInvite } from "../../../net/invite/types";
import { getIceServers } from "../../../net/transport/ice-config";
import { WebRTCPeerConnection } from "../../../net/transport/webrtc";
import type { AuthoritativeDrivingEvent, AuthoritativeDrivingInput } from "./simulation";
import { joinedSessionMachine } from "./session-machines";
import { NetworkDrivingSession } from "./network-session";

const directCodec = new DirectInviteCodec();

export class JoinedDrivingSession {
  readonly peer: WebRTCPeerConnection;
  private responseLink = "";
  get responseUrl() { return this.responseLink; }
  private network: NetworkDrivingSession | null = null;
  private lifecycle = joinedSessionMachine.initialState;
  private readonly eventHandlers = new Set<(event: AuthoritativeDrivingEvent) => void>();

  private constructor(peer: WebRTCPeerConnection) {
    this.peer = peer;
    peer.onClose(() => this.transition({ type: "close" }));
  }

  private startNegotiation(responseUrl: string) {
    if (!this.transition({ type: "response" })) throw new Error("The multiplayer peer closed while gathering.");
    this.responseLink = responseUrl;
    const { peer } = this;
    peer.onStatus((status) => {
      if (status.connection === "failed" || status.connection === "closed") {
        this.close();
        return;
      }
      if (status.reliable !== "open" || status.realtime !== "open") return;
      if (!this.transition({ type: "channelsOpen" })) return;
      const network = new NetworkDrivingSession({ peer });
      this.network = network;
      network.onState((state) => {
        if (state === "connected") this.transition({ type: "welcome" });
        else if (state === "closed") this.transition({ type: "close" });
      });
      network.onEvent((event) => {
        for (const handler of this.eventHandlers) handler(event);
      });
      try {
        network.start();
      } catch {
        this.close();
      }
    });
  }

  private transition(event: Parameters<typeof joinedSessionMachine.transition>[1]) {
    const [next] = joinedSessionMachine.transition(this.lifecycle, event);
    if (next === this.lifecycle) return false;
    this.lifecycle = next;
    return true;
  }

  static async create(invite: DirectInvite, responseBaseUrl: string) {
    const iceServers = await getIceServers();
    if (invite.expiresAt !== undefined && Date.now() / 1000 >= invite.expiresAt) {
      throw new Error("This Direct Invite has expired.");
    }
    const peer = new WebRTCPeerConnection({
      peerId: "direct-host",
      role: "client",
      iceServers,
    });
    const session = new JoinedDrivingSession(peer);
    try {
      const answer = await peer.acceptOffer({ type: "offer", sdp: invite.offerSdp });
      if (!answer.sdp) throw new Error("WebRTC produced an empty answer SDP.");
      const response = await createDirectResponse(invite, answer.sdp);
      const responseUrl = createDirectUrl(
        responseBaseUrl,
        encodeResponseFragment(response, directCodec),
      );
      session.startNegotiation(responseUrl);
      if (session.state === "closed") throw new Error("The multiplayer peer closed while gathering.");
      return session;
    } catch (error) {
      session.transition({ type: "close" });
      peer.close();
      throw error;
    }
  }

  get playerId() { return this.network?.playerId ?? null; }
  get diagnostics() { return this.network?.diagnostics ?? null; }
  getPlayerName(playerId: string) {
    if (playerId === this.playerId) return "You";
    if (playerId === "host") return "Host";
    const guest = /^guest-(\d+)$/.exec(playerId)?.[1];
    return guest ? `Guest ${guest}` : playerId;
  }
  get state() { return this.lifecycle.value === "closed" || this.lifecycle.value === "connected"
    ? this.lifecycle.value
    : "negotiating"; }

  update(now: number) {
    return this.state === "closed" ? null : this.network?.sample(now) ?? null;
  }

  sendInput(input: AuthoritativeDrivingInput) {
    if (this.state === "connected") this.network?.sendInput(input);
  }

  onEvent(handler: (event: AuthoritativeDrivingEvent) => void) {
    this.eventHandlers.add(handler);
  }

  close() {
    if (!this.transition({ type: "close" })) return;
    if (this.network) this.network.close();
    else this.peer.close();
  }
}
