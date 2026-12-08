import { safeIceServerUrl, summarizeIceCandidates } from "./ice-gathering";
import type {
  PeerCloseHandler,
  PeerConnection,
  PeerDataHandler,
  PeerErrorHandler,
} from "./peer";

export type WebRTCPeerRole = "host" | "client";
export type WebRTCChannelState = RTCDataChannelState | "missing";

type IceGatheringCompletion = "complete" | "null-candidate";
type IceGatheringOutcome = IceGatheringCompletion | "timeout-snapshot" | "timeout-empty" | "closed" | "description-error";

export type IceGatheringDiagnostics = {
  elapsedMs: number;
  role: WebRTCPeerRole;
  state: RTCIceGatheringState;
  reason: IceGatheringOutcome;
  candidates: ReturnType<typeof summarizeIceCandidates>;
  serverErrors: ReadonlyArray<{ code: number; url: string }>;
};

export type WebRTCPeerStatus = {
  gatheringDiagnostics?: IceGatheringDiagnostics;
  connection: RTCPeerConnectionState;
  iceConnection: RTCIceConnectionState;
  iceGathering: RTCIceGatheringState;
  reliable: WebRTCChannelState;
  realtime: WebRTCChannelState;
};

export type WebRTCPeerConnectionOptions = {
  peerId: string;
  role: WebRTCPeerRole;
  iceServers?: RTCIceServer[];
  iceGatheringTimeoutMs?: number;
};

const DEFAULT_ICE_GATHERING_TIMEOUT_MS = 15_000;

type ChannelKind = "reliable" | "realtime";
type StatusHandler = (status: WebRTCPeerStatus) => void;

export class WebRTCPeerConnection implements PeerConnection {
  readonly peerId: string;

  private readonly role: WebRTCPeerRole;
  private gatheringDiagnostics?: IceGatheringDiagnostics;
  private cancelGathering?: () => void;
  private readonly connection: RTCPeerConnection;
  private readonly gatheringTimeoutMs: number;
  private readonly reliableHandlers = new Set<PeerDataHandler>();
  private readonly realtimeHandlers = new Set<PeerDataHandler>();
  private readonly closeHandlers = new Set<PeerCloseHandler>();
  private readonly errorHandlers = new Set<PeerErrorHandler>();
  private readonly statusHandlers = new Set<StatusHandler>();
  private reliableChannel: RTCDataChannel | null = null;
  private realtimeChannel: RTCDataChannel | null = null;
  private closed = false;
  private closeEmitted = false;
  private hadOpenChannel = false;

  constructor(options: WebRTCPeerConnectionOptions) {
    this.peerId = options.peerId;
    this.role = options.role;
    this.gatheringTimeoutMs = options.iceGatheringTimeoutMs
      ?? DEFAULT_ICE_GATHERING_TIMEOUT_MS;
    this.connection = new RTCPeerConnection({ iceServers: options.iceServers ?? [] });
    this.listenToConnection();

    if (options.role === "host") {
      this.attachChannel(
        this.connection.createDataChannel("reliable", { ordered: true }),
        "reliable",
      );
      this.attachChannel(
        this.connection.createDataChannel("realtime", { ordered: false, maxRetransmits: 0 }),
        "realtime",
      );
    }
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    this.assertActive();
    if (!this.reliableChannel || !this.realtimeChannel) {
      throw new Error("Only a host peer can create an offer.");
    }
    const offer = await this.connection.createOffer();
    return this.gatherLocalDescription(offer);
  }

  async acceptOffer(offer: RTCSessionDescriptionInit): Promise<RTCSessionDescriptionInit> {
    this.assertActive();
    if (this.reliableChannel || this.realtimeChannel) {
      throw new Error("A host peer cannot accept another host's offer.");
    }
    await this.connection.setRemoteDescription(offer);
    const answer = await this.connection.createAnswer();
    return this.gatherLocalDescription(answer);
  }

  async acceptAnswer(answer: RTCSessionDescriptionInit): Promise<void> {
    this.assertActive();
    if (this.connection.signalingState !== "have-local-offer") {
      throw new Error("Create an offer before accepting an answer.");
    }
    await this.connection.setRemoteDescription(answer);
  }

  sendReliable(data: Uint8Array): void {
    this.send(this.reliableChannel, data, "reliable");
  }

  sendRealtime(data: Uint8Array): void {
    this.send(this.realtimeChannel, data, "realtime");
  }

  onReliable(handler: PeerDataHandler): void {
    this.reliableHandlers.add(handler);
  }

  onRealtime(handler: PeerDataHandler): void {
    this.realtimeHandlers.add(handler);
  }

  onClose(handler: PeerCloseHandler): void {
    this.closeHandlers.add(handler);
    if (this.closeEmitted) handler();
  }

  onError(handler: PeerErrorHandler): void {
    this.errorHandlers.add(handler);
  }

  onStatus(handler: StatusHandler): void {
    this.statusHandlers.add(handler);
    handler(this.status);
  }

  get status(): WebRTCPeerStatus {
    return {
      gatheringDiagnostics: this.gatheringDiagnostics,
      connection: this.connection.connectionState,
      iceConnection: this.connection.iceConnectionState,
      iceGathering: this.connection.iceGatheringState,
      reliable: this.reliableChannel?.readyState ?? "missing",
      realtime: this.realtimeChannel?.readyState ?? "missing",
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelGathering?.();
    this.reliableChannel?.close();
    this.realtimeChannel?.close();
    this.connection.close();
    this.emitStatus();
    this.emitClose();
  }

  private listenToConnection() {
    this.connection.addEventListener("datachannel", (event) => {
      if (event.channel.label === "reliable" || event.channel.label === "realtime") {
        this.attachChannel(event.channel, event.channel.label);
        return;
      }
      event.channel.close();
      this.emitError(new Error(`Rejected unknown DataChannel: ${event.channel.label}.`));
    });
    this.connection.addEventListener("connectionstatechange", () => {
      this.emitStatus();
      if (this.connection.connectionState === "failed") {
        this.emitError(new Error("WebRTC peer connection failed."));
        this.emitClose();
      } else if (this.connection.connectionState === "closed") {
        this.emitClose();
      }
    });
    this.connection.addEventListener("iceconnectionstatechange", () => this.emitStatus());
    this.connection.addEventListener("icegatheringstatechange", () => this.emitStatus());
  }

  private attachChannel(channel: RTCDataChannel, kind: ChannelKind) {
    const current = kind === "reliable" ? this.reliableChannel : this.realtimeChannel;
    if (current) {
      channel.close();
      this.emitError(new Error(`Rejected duplicate ${kind} DataChannel.`));
      return;
    }
    if (!this.hasExpectedConfiguration(channel, kind)) {
      channel.close();
      this.emitError(new Error(`${kind} DataChannel has invalid delivery settings.`));
      return;
    }
    if (kind === "reliable") this.reliableChannel = channel;
    else this.realtimeChannel = channel;
    channel.binaryType = "arraybuffer";
    channel.addEventListener("open", () => {
      this.hadOpenChannel = true;
      this.emitStatus();
    });
    channel.addEventListener("close", () => {
      this.emitStatus();
      if (
        this.hadOpenChannel
        && this.reliableChannel?.readyState === "closed"
        && this.realtimeChannel?.readyState === "closed"
      ) this.emitClose();
    });
    channel.addEventListener("error", () => {
      this.emitError(new Error(`${kind} DataChannel failed.`));
      this.emitStatus();
    });
    channel.addEventListener("message", (event) => this.receive(kind, event.data));
    this.emitStatus();
  }

  private hasExpectedConfiguration(channel: RTCDataChannel, kind: ChannelKind) {
    if (kind === "reliable") {
      return channel.ordered
        && channel.maxRetransmits === null
        && channel.maxPacketLifeTime === null;
    }
    return !channel.ordered && channel.maxRetransmits === 0;
  }

  private receive(kind: ChannelKind, value: unknown) {
    if (!(value instanceof ArrayBuffer)) {
      this.emitError(new Error(`${kind} DataChannel received a non-binary payload.`));
      return;
    }
    const bytes = new Uint8Array(value);
    const handlers = kind === "reliable" ? this.reliableHandlers : this.realtimeHandlers;
    for (const handler of handlers) handler(bytes);
  }

  private send(channel: RTCDataChannel | null, data: Uint8Array, kind: ChannelKind) {
    this.assertActive();
    if (!channel || channel.readyState !== "open") {
      throw new Error(`${kind} DataChannel is not open.`);
    }
    const bytes = new Uint8Array(data.byteLength);
    bytes.set(data);
    channel.send(bytes);
  }

  private assertActive() {
    if (this.closed) throw new Error("Peer connection is closed.");
  }

  private gatherLocalDescription(description: RTCSessionDescriptionInit): Promise<RTCSessionDescriptionInit> {
    this.assertActive();
    if (this.cancelGathering) throw new Error("ICE gathering is already in progress.");
    const connection = this.connection;
    const startedAt = performance.now();
    const serverErrors: Array<{ code: number; url: string }> = [];

    return new Promise((resolve, reject) => {
      let settled = false;
      let descriptionApplied = false;
      let completion: IceGatheringCompletion | undefined;

      const finish = (trigger: IceGatheringCompletion | "deadline" | "closed" | "description-error", cause?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        connection.removeEventListener("icegatheringstatechange", onStateChange);
        connection.removeEventListener("icecandidate", onCandidate);
        connection.removeEventListener("icecandidateerror", onCandidateError);
        this.cancelGathering = undefined;

        const state = connection.iceGatheringState;
        const local = connection.localDescription;
        const sdp = local?.type === description.type ? local.sdp : "";
        const candidates = summarizeIceCandidates(sdp);
        let reason: IceGatheringOutcome;
        if (trigger !== "deadline") reason = trigger;
        else if (state === "complete") reason = "complete";
        else reason = candidates.total > 0 ? "timeout-snapshot" : "timeout-empty";

        this.gatheringDiagnostics = {
          elapsedMs: Math.round(performance.now() - startedAt),
          role: this.role,
          state,
          reason,
          candidates,
          serverErrors,
        };
        if (reason === "closed") reject(new Error("Peer connection is closed."));
        else if (reason === "description-error") reject(cause);
        else if (candidates.total > 0) resolve({ type: description.type, sdp });
        else {
          const details = serverErrors.length
            ? ` ICE server errors: ${serverErrors.map(({ code, url }) => `${code} (${url})`).join(", ")}.`
            : "";
          reject(new Error(
            `ICE gathering produced no usable candidates (state: ${state}, result: ${reason}).${details} Check your network connection or try another network, then retry.`,
          ));
        }
        this.emitStatus();
      };

      const checkCompletion = () => {
        if (connection.iceGatheringState === "complete") completion = "complete";
        if (descriptionApplied && completion) finish(completion);
      };
      const onStateChange = () => checkCompletion();
      const onCandidate = (event: RTCPeerConnectionIceEvent) => {
        if (event.candidate !== null) return;
        completion ??= "null-candidate";
        checkCompletion();
      };
      const onCandidateError = (event: RTCPeerConnectionIceErrorEvent) => {
        const url = safeIceServerUrl(event.url);
        const code = event.errorCode;
        if (!serverErrors.some((error) => error.code === code && error.url === url)) {
          serverErrors.push({ code, url });
        }
      };

      this.cancelGathering = () => finish("closed");
      connection.addEventListener("icegatheringstatechange", onStateChange);
      connection.addEventListener("icecandidate", onCandidate);
      connection.addEventListener("icecandidateerror", onCandidateError);
      const timeout = setTimeout(() => finish("deadline"), this.gatheringTimeoutMs);

      try {
        void connection.setLocalDescription(description).then(() => {
          descriptionApplied = true;
          checkCompletion();
        }, (error: unknown) => finish("description-error", error));
      } catch (error) {
        finish("description-error", error);
      }
    });
  }

  private emitStatus() {
    const status = this.status;
    for (const handler of this.statusHandlers) handler(status);
  }

  private emitError(error: Error) {
    for (const handler of this.errorHandlers) handler(error);
  }

  private emitClose() {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    for (const handler of this.closeHandlers) handler();
  }
}
