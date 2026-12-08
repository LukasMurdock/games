import { DirectInviteCodec } from "../../../net/invite/codec";
import { createDirectUrl, decodeDirectFragment, encodeInviteFragment } from "../../../net/invite/fragment";
import { DirectResponseReceiver } from "../../../net/invite/handoff";
import { createDirectInvite, generateDirectSessionId } from "../../../net/invite/proof";
import { DirectInviteSlot } from "../../../net/invite/slot";
import { GameNetCodec } from "../../../net/protocol/codec";
import { HostRuntime } from "../../../net/runtime/host";
import { createMemoryPeerPair } from "../../../net/transport/memory";
import { getIceServers } from "../../../net/transport/ice-config";
import { WebRTCPeerConnection } from "../../../net/transport/webrtc";
import type { DrivingWorldQuery } from "../core/world-query";
import {
  CONFIGURABLE_DRIVING_RULESET_ID,
  configurableDrivingPayloadCodec,
} from "./configurable-protocol";
import { PRODUCTION_DRIVING_GAME_ID } from "./protocol";
import { PRODUCTION_DRIVING_COMPOSITION, createProductionDrivingConfig } from "./ruleset";
import {
  areAuthoritativeDrivingPlayersReady,
  authoritativeDrivingSimulation,
  reconfigureAuthoritativeDriving,
  setAuthoritativeDrivingPaused,
  type AuthoritativeDrivingConfig,
  type AuthoritativeDrivingEvent,
  type AuthoritativeDrivingInput,
  type AuthoritativeDrivingSnapshot,
  type AuthoritativeDrivingState,
} from "./simulation";
import { hostedSessionMachine, hostPlayMachine, inviteSlotMachine } from "./session-machines";
import { NetworkDrivingSession } from "./network-session";

const directCodec = new DirectInviteCodec();

export type HostedDrivingSlot = {
  id: number;
  name: string;
  inviteUrl: string;
  status: "waiting" | "connecting" | "connected" | "closed" | "failed";
  close(): void;
};

export class HostedDrivingSession {
  private readonly host: HostRuntime<
    AuthoritativeDrivingConfig,
    AuthoritativeDrivingInput,
    AuthoritativeDrivingState,
    AuthoritativeDrivingSnapshot,
    AuthoritativeDrivingEvent
  >;
  private readonly local: NetworkDrivingSession;
  private lifecycle = hostedSessionMachine.initialState;
  private readonly sessionId = generateDirectSessionId();
  private readonly receiver: DirectResponseReceiver;
  private readonly slots = new Map<number, HostedDrivingSlot & {
    peer: WebRTCPeerConnection;
    inviteState: DirectInviteSlot;
    answer(): void;
    fail(): void;
  }>();
  private readonly gatheringPeers = new Set<WebRTCPeerConnection>();
  private readonly slotHandlers = new Set<(slots: readonly HostedDrivingSlot[]) => void>();
  private nextSlot = 1;
  private lastClock = performance.now();
  private disposeSimulationWorld: () => void;

  constructor(
    world: DrivingWorldQuery,
    private readonly inviteBaseUrl: string,
    disposeSimulationWorld: () => void = () => undefined,
  ) {
    this.disposeSimulationWorld = disposeSimulationWorld;
    let nextGuest = 1;
    this.host = new HostRuntime({
      simulation: authoritativeDrivingSimulation,
      simulationConfig: createProductionDrivingConfig(world),
      codec: new GameNetCodec(configurableDrivingPayloadCodec),
      gameId: PRODUCTION_DRIVING_GAME_ID,
      rulesetId: CONFIGURABLE_DRIVING_RULESET_ID,
      tickRate: PRODUCTION_DRIVING_COMPOSITION.tickRate,
      snapshotRate: PRODUCTION_DRIVING_COMPOSITION.snapshotRate,
      createPlayerId: (peerId) => {
        if (peerId === "local-player") return "host";
        const directSlot = /^direct-client-(\d+)$/.exec(peerId)?.[1];
        return directSlot ? `guest-${directSlot}` : `guest-${nextGuest++}`;
      },
    });
    const [hostPeer, clientPeer] = createMemoryPeerPair("local-player", "host-runtime");
    this.host.attach(hostPeer);
    this.local = new NetworkDrivingSession({ peer: clientPeer });
    this.local.start();
    this.receiver = new DirectResponseReceiver(this.sessionId, async (fragment) => {
      const decoded = decodeDirectFragment(fragment, directCodec);
      if (!decoded.ok || decoded.value.message.type !== "response") {
        return { accepted: false, message: "Response link is malformed." };
      }
      const response = decoded.value.message;
      const slot = this.slots.get(response.peerSlot);
      if (!slot || slot.status !== "waiting") return { accepted: false, message: "This host has no matching open slot." };
      const consumed = await slot.inviteState.consume(response);
      if (!consumed.ok) return { accepted: false, message: `Response was ${consumed.reason}.` };
      if (this.state === "closed" || slot.status !== "waiting") {
        return { accepted: false, message: "This host has no matching open slot." };
      }
      try {
        slot.answer();
        if (!this.isSlotActive(slot)) {
          return { accepted: false, message: "This host has no matching open slot." };
        }
        await slot.peer.acceptAnswer({ type: "answer", sdp: consumed.answerSdp });
        if (!this.isSlotActive(slot)) {
          return { accepted: false, message: "This host has no matching open slot." };
        }
        return { accepted: true, message: `${slot.name || `Invite ${slot.id}`} accepted.` };
      } catch {
        slot.fail();
        slot.peer.close();
        return { accepted: false, message: "WebRTC rejected this response." };
      }
    });
  }

  get playerId() { return this.local.playerId; }
  get diagnostics() { return this.local.diagnostics; }
  get state() { return this.lifecycle.value === "closed" ? "closed" : this.local.state; }
  get playerCount() { return this.host.playerCount; }
  getPlayerName(playerId: string) {
    if (playerId === "host") return "Host";
    const slotId = Number(/^guest-(\d+)$/.exec(playerId)?.[1]);
    const slot = Number.isSafeInteger(slotId) ? this.slots.get(slotId) : undefined;
    return slot?.name || (Number.isSafeInteger(slotId) ? `Guest ${slotId}` : playerId);
  }
  get readiness() {
    if (this.state === "closed") return { waiting: false, unreadyPlayers: [], elapsedMs: 0 };
    return this.host.control((state) => ({
      waiting: state.play.value === "loading",
      unreadyPlayers: [...state.players.keys()].filter((playerId) => !state.readyPlayers.has(playerId)),
      elapsedMs: state.play.context.configurationStartedAt === null ? 0 : performance.now() - state.play.context.configurationStartedAt,
    }));
  }
  get paused() {
    return this.state !== "closed" && this.host.control((state) => state.play.value !== "driving");
  }
  get canResume() {
    return this.state !== "closed" && this.host.control(
      (state) => state.play.value !== "loading" || areAuthoritativeDrivingPlayersReady(state),
    );
  }

  setPaused(paused: boolean) {
    this.host.control((state) => setAuthoritativeDrivingPaused(state, paused));
    this.lastClock = performance.now();
  }

  reconfigure(
    config: AuthoritativeDrivingConfig,
    disposeSimulationWorld: () => void = () => undefined,
  ) {
    const event = this.host.control((state) => reconfigureAuthoritativeDriving(state, config, performance.now()));
    const disposePreviousWorld = this.disposeSimulationWorld;
    this.disposeSimulationWorld = disposeSimulationWorld;
    disposePreviousWorld();
    this.host.publishHostEvent(event);
    this.lastClock = performance.now();
  }

  update(now: number) {
    if (this.state === "closed") return null;
    const elapsed = Math.min(0.1, Math.max(0, (now - this.lastClock) / 1000));
    this.lastClock = now;
    this.host.advance(elapsed);
    return this.local.sample(now);
  }

  sendInput(input: AuthoritativeDrivingInput) {
    if (this.state === "connected") this.local.sendInput(input);
  }

  onEvent(handler: (event: AuthoritativeDrivingEvent) => void) {
    this.local.onEvent(handler);
  }

  onSlots(handler: (slots: readonly HostedDrivingSlot[]) => void) {
    this.slotHandlers.add(handler);
    handler([...this.slots.values()]);
  }

  async createInvite(name = ""): Promise<HostedDrivingSlot> {
    const iceServers = await getIceServers();
    if (this.state === "closed") throw new Error("The multiplayer session is closed.");
    const activeSlots = [...this.slots.values()].filter((slot) => this.isSlotActive(slot)).length;
    if (activeSlots + this.gatheringPeers.size >= 7) throw new Error("The eight-player limit is reached.");
    const id = this.nextSlot++;
    const peer = new WebRTCPeerConnection({
      peerId: `direct-client-${id}`,
      role: "host",
      iceServers,
    });
    let lifecycle = inviteSlotMachine.initialState;
    const transition = (event: Parameters<typeof inviteSlotMachine.transition>[1]) => {
      const [next] = inviteSlotMachine.transition(lifecycle, event);
      if (next === lifecycle) return;
      lifecycle = next;
      if (this.slots.has(id)) this.emitSlots();
    };
    this.gatheringPeers.add(peer);
    try {
      this.host.attach(peer);
      peer.onReliable(() => this.pumpTrafficClock());
      peer.onRealtime(() => this.pumpTrafficClock());
      peer.onStatus((status) => {
        if (status.connection === "connected") transition({ type: "connect" });
        else if (status.connection === "failed") transition({ type: "fail" });
      });
      peer.onClose(() => transition({ type: "close" }));
      const offer = await peer.createOffer();
      if (!offer.sdp) throw new Error("WebRTC produced an empty offer SDP.");
      if (lifecycle.value !== "creating") {
        throw new Error("The multiplayer invite closed while gathering.");
      }
      const invite = createDirectInvite({
        sessionId: this.sessionId,
        peerSlot: id,
        offerSdp: offer.sdp,
        expiresAt: Math.floor(Date.now() / 1000) + 60 * 60,
      });
      const inviteUrl = createDirectUrl(this.inviteBaseUrl, encodeInviteFragment(invite, directCodec));
      transition({ type: "offer" });
      const slot = {
        id,
        name: name.trim().slice(0, 40),
        inviteUrl,
        get status(): HostedDrivingSlot["status"] {
          return lifecycle.value === "creating" ? "waiting" : lifecycle.value;
        },
        peer,
        inviteState: new DirectInviteSlot(invite),
        answer: () => transition({ type: "answer" }),
        fail: () => transition({ type: "fail" }),
        close: () => peer.close(),
      };
      this.gatheringPeers.delete(peer);
      this.slots.set(id, slot);
      this.emitSlots();
      return slot;
    } catch (error) {
      transition({ type: "fail" });
      peer.close();
      throw error;
    } finally {
      this.gatheringPeers.delete(peer);
    }
  }

  close() {
    const [next] = hostedSessionMachine.transition(this.lifecycle, { type: "close" });
    if (next === this.lifecycle) return;
    this.lifecycle = next;
    this.host.control((state) => {
      [state.play] = hostPlayMachine.transition(state.play, { type: "close" });
    });
    this.receiver.close();
    this.local.close();
    this.host.close();
    for (const peer of this.gatheringPeers) peer.close();
    for (const slot of this.slots.values()) slot.close();
    this.disposeSimulationWorld();
  }

  private isSlotActive(slot: HostedDrivingSlot) {
    return slot.status !== "closed" && slot.status !== "failed";
  }

  private pumpTrafficClock() {
    this.update(performance.now());
  }

  private emitSlots() {
    const slots = [...this.slots.values()];
    for (const handler of this.slotHandlers) handler(slots);
  }
}
