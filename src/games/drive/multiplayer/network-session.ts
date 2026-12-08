import { GameNetCodec } from "../../../net/protocol/codec";
import { ClientRuntime, type ClientRuntimeError, type ClientRuntimeState } from "../../../net/runtime/client";
import type { PeerConnection } from "../../../net/transport/peer";
import { DrivingSnapshotBuffer, type DrivingInterpolationOptions } from "./interpolation";
import {
  CONFIGURABLE_DRIVING_RULESET_ID,
  configurableDrivingPayloadCodec,
} from "./configurable-protocol";
import { PRODUCTION_DRIVING_GAME_ID } from "./protocol";
import type {
  AuthoritativeDrivingEvent,
  AuthoritativeDrivingInput,
  AuthoritativeDrivingSnapshot,
} from "./simulation";

export type NetworkDrivingSessionOptions = {
  peer: PeerConnection;
  interpolation?: DrivingInterpolationOptions;
};

export class NetworkDrivingSession {
  private readonly runtime: ClientRuntime<
    AuthoritativeDrivingInput,
    AuthoritativeDrivingSnapshot,
    AuthoritativeDrivingEvent
  >;
  private readonly snapshots: DrivingSnapshotBuffer;
  private readonly eventHandlers = new Set<(event: AuthoritativeDrivingEvent) => void>();
  private readonly stateHandlers = new Set<(state: ClientRuntimeState) => void>();
  private readonly errorHandlers = new Set<(error: ClientRuntimeError) => void>();
  private snapshotEpoch: number | undefined;
  private latestSnapshotTick = -1;
  private pauseBoundaryTick = -1;
  private lastPaused: boolean | undefined;
  private lastSnapshotArrival: number | undefined;
  private snapshotJitterMs = 0;
  private roundTripMs: number | null = null;
  private nextPingId = 1;
  private lastPingAt = -Infinity;
  private readonly pendingPings = new Map<number, number>();

  constructor(options: NetworkDrivingSessionOptions) {
    this.snapshots = new DrivingSnapshotBuffer(options.interpolation);
    this.runtime = new ClientRuntime({
      peer: options.peer,
      codec: new GameNetCodec(configurableDrivingPayloadCodec),
      gameId: PRODUCTION_DRIVING_GAME_ID,
      rulesetId: CONFIGURABLE_DRIVING_RULESET_ID,
    });
    this.runtime.onSnapshot((message) => {
      const { configurationEpoch: epoch, paused } = message.snapshot;
      if (epoch !== undefined && epoch < (this.snapshotEpoch ?? -1)) return;
      if (epoch !== undefined && epoch !== this.snapshotEpoch) this.beginEpoch(epoch);
      if (message.tick < this.pauseBoundaryTick) return;
      if (paused !== undefined && this.lastPaused !== undefined && paused !== this.lastPaused) {
        if (message.tick < this.latestSnapshotTick) return;
        this.snapshots.clear();
        this.pauseBoundaryTick = message.tick;
      }
      if (paused !== undefined) this.lastPaused = paused;
      this.latestSnapshotTick = Math.max(this.latestSnapshotTick, message.tick);
      const arrivedAt = performance.now();
      if (this.lastSnapshotArrival !== undefined) {
        const deviation = Math.abs(arrivedAt - this.lastSnapshotArrival - 50);
        this.snapshotJitterMs += (deviation - this.snapshotJitterMs) * 0.15;
      }
      this.lastSnapshotArrival = arrivedAt;
      this.snapshots.push(message.tick, message.snapshot);
    });
    this.runtime.onPong((requestId) => {
      const sentAt = this.pendingPings.get(requestId);
      if (sentAt === undefined) return;
      this.pendingPings.delete(requestId);
      const measured = performance.now() - sentAt;
      this.roundTripMs = this.roundTripMs === null
        ? measured
        : this.roundTripMs + (measured - this.roundTripMs) * 0.2;
    });
    this.runtime.onEvent((message) => {
      if (message.event.type === "configuration") {
        const { configurationEpoch } = message.event;
        if (configurationEpoch < (this.snapshotEpoch ?? -1)) return;
        if (configurationEpoch !== this.snapshotEpoch) this.beginEpoch(configurationEpoch);
      }
      for (const handler of this.eventHandlers) handler(message.event);
    });
    this.runtime.onState((state) => {
      if (state === "closed") {
        this.snapshots.clear();
        this.pendingPings.clear();
      }
      for (const handler of this.stateHandlers) handler(state);
    });
    this.runtime.onError((error) => {
      for (const handler of this.errorHandlers) handler(error);
    });
  }

  private beginEpoch(epoch: number) {
    this.snapshotEpoch = epoch;
    this.latestSnapshotTick = -1;
    this.pauseBoundaryTick = -1;
    this.lastPaused = undefined;
    this.snapshots.clear();
  }

  get state() {
    return this.runtime.state;
  }

  get playerId() {
    return this.runtime.playerId;
  }

  start() {
    this.runtime.start();
  }

  sendInput(input: AuthoritativeDrivingInput) {
    return this.runtime.sendInput(input);
  }

  sample(now = performance.now()) {
    if (this.runtime.state !== "connected") return null;
    if (now - this.lastPingAt >= 1_000) {
      const requestId = this.nextPingId++;
      this.lastPingAt = now;
      this.pendingPings.set(requestId, performance.now());
      this.runtime.ping(requestId);
      for (const [id, sentAt] of this.pendingPings) {
        if (performance.now() - sentAt > 10_000) this.pendingPings.delete(id);
      }
    }
    return this.snapshots.sample(now);
  }

  get diagnostics() {
    return {
      roundTripMs: this.roundTripMs,
      snapshotJitterMs: this.snapshotJitterMs,
      ...this.snapshots.diagnostics,
    };
  }

  close() {
    this.runtime.close();
  }

  onState(handler: (state: ClientRuntimeState) => void) {
    this.stateHandlers.add(handler);
    handler(this.runtime.state);
  }

  onEvent(handler: (event: AuthoritativeDrivingEvent) => void) {
    this.eventHandlers.add(handler);
  }

  onError(handler: (error: ClientRuntimeError) => void) {
    this.errorHandlers.add(handler);
  }
}
