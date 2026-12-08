import { describe, expect, it } from "vitest";
import {
  describeReadinessWait,
  getPausePanel,
  hostPlayMachine,
  inviteSlotMachine,
  joinedSessionMachine,
  presentationMachine,
} from "./session-machines";

describe("Drive multiplayer state machines", () => {
  it("progresses an invite from offer gathering through connection", () => {
    const [waiting] = inviteSlotMachine.transition(inviteSlotMachine.initialState, { type: "offer" });
    expect(waiting.value).toBe("waiting");
    expect(inviteSlotMachine.transition(waiting, { type: "connect" })[0]).toBe(waiting);
    const [connecting] = inviteSlotMachine.transition(waiting, { type: "answer" });
    expect(connecting.value).toBe("connecting");
    const [connected] = inviteSlotMachine.transition(connecting, { type: "connect" });
    expect(connected.value).toBe("connected");
    const [failed] = inviteSlotMachine.transition(connecting, { type: "fail" });
    const [closed] = inviteSlotMachine.transition(connected, { type: "close" });
    expect(failed.value).toBe("failed");
    expect(closed.value).toBe("closed");
    for (const terminal of [failed, closed]) {
      for (const event of ["offer", "answer", "connect", "fail", "close"] as const) {
        expect(inviteSlotMachine.transition(terminal, { type: event })[0]).toBe(terminal);
      }
    }
  });

  it("keeps reconfiguration pending until every current player is ready", () => {
    const [paused] = hostPlayMachine.transition(hostPlayMachine.initialState, { type: "pause" });
    const [loading] = hostPlayMachine.transition(paused, { type: "configure", now: 500 });
    expect(loading).toMatchObject({
      value: "loading",
      context: { epoch: 1, configurationStartedAt: 500 },
    });
    expect(hostPlayMachine.transition(loading, { type: "configure", now: 600 })[0]).toBe(loading);
    expect(hostPlayMachine.transition(loading, { type: "pause" })[0]).toBe(loading);
    expect(hostPlayMachine.transition(loading, { type: "resume", allReady: false })[0]).toBe(loading);
    expect(hostPlayMachine.transition(loading, { type: "resume", allReady: true })[0]).toMatchObject({
      value: "driving",
      context: { epoch: 1, configurationStartedAt: null },
    });
    expect(describeReadinessWait({ unreadyPlayers: ["guest"], elapsedMs: 14_999 }))
      .toBe("Waiting for 1 player to load the selected map…");
    expect(describeReadinessWait({ unreadyPlayers: ["guest"], elapsedMs: 15_000 }))
      .toContain("Still waiting for 1 player after 15s.");
    const [closed] = hostPlayMachine.transition(loading, { type: "close" });
    expect(hostPlayMachine.transition(closed, { type: "resume", allReady: true })[0]).toBe(closed);
  });

  it("keeps the guest menu independent of host pause and prioritizes terminal state", () => {
    const [negotiating] = joinedSessionMachine.transition(joinedSessionMachine.initialState, { type: "response" });
    const [handshaking] = joinedSessionMachine.transition(negotiating, { type: "channelsOpen" });
    const [connected] = joinedSessionMachine.transition(handshaking, { type: "welcome" });
    expect([negotiating.value, handshaking.value, connected.value]).toEqual(["negotiating", "handshaking", "connected"]);
    const [menu] = presentationMachine.transition(presentationMachine.initialState, { type: "toggleMenu" });
    expect(getPausePanel(connected.value, true, false, menu.value)).toBe("menu");
    expect(getPausePanel(connected.value, true, true, menu.value)).toBe("paused");
    const [loaded] = presentationMachine.transition(menu, { type: "loaded", epoch: 2 });
    expect(loaded).toMatchObject({ value: "menu", context: { epoch: 2 } });
    expect(getPausePanel(connected.value, true, false, loaded.value)).toBe("menu");
    const [closed] = joinedSessionMachine.transition(connected, { type: "close" });
    expect(getPausePanel(closed.value, true, true, loaded.value)).toBe("closed");
    expect(joinedSessionMachine.transition(closed, { type: "channelsOpen" })[0]).toBe(closed);
    expect(joinedSessionMachine.transition(closed, { type: "welcome" })[0]).toBe(closed);
  });

  it("preserves the host freeze until the next epoch and makes destroy terminal", () => {
    const snapshot = { players: [], configurationEpoch: 0 };
    const [frozen] = presentationMachine.transition(presentationMachine.initialState, { type: "freeze", snapshot });
    expect(frozen.context.frozen).toBe(snapshot);
    expect(presentationMachine.transition(frozen, {
      type: "freeze", snapshot: { ...snapshot, paused: true },
    })[0]).toBe(frozen);
    const [loaded] = presentationMachine.transition(frozen, { type: "loaded", epoch: 1 });
    expect(loaded.context).toEqual({ epoch: 1, frozen: null });
    const [destroyed] = presentationMachine.transition(loaded, { type: "destroy" });
    for (const type of ["destroy", "toggleMenu", "thaw"] as const) {
      expect(presentationMachine.transition(destroyed, { type })[0]).toBe(destroyed);
    }
  });
});
