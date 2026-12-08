import { createFSM, setup, types } from "xstate/fsm";
import type { AuthoritativeDrivingSnapshot } from "./simulation";

const close = { target: "closed" } as const;
const fail = { target: "failed" } as const;

export const hostedSessionMachine = createFSM({
  initial: "open",
  states: {
    open: { on: { close } },
    closed: {},
  },
});

export const inviteSlotMachine = createFSM({
  initial: "creating",
  states: {
    creating: { on: { offer: { target: "waiting" }, fail, close } },
    waiting: { on: { answer: { target: "connecting" }, fail, close } },
    connecting: { on: { connect: { target: "connected" }, fail, close } },
    connected: { on: { fail, close } },
    failed: {},
    closed: {},
  },
});

export const joinedSessionMachine = createFSM({
  initial: "gathering",
  states: {
    gathering: { on: { response: { target: "negotiating" }, close } },
    negotiating: { on: { channelsOpen: { target: "handshaking" }, close } },
    handshaking: { on: { welcome: { target: "connected" }, close } },
    connected: { on: { close } },
    closed: {},
  },
});

export const hostPlayMachine = setup({
  schemas: {
    context: types<{ epoch: number; configurationStartedAt: number | null }>(),
    events: {
      pause: types<Record<never, never>>(),
      resume: types<{ allReady: boolean }>(),
      configure: types<{ now: number }>(),
      close: types<Record<never, never>>(),
    },
  },
}).createFSM({
  initial: "driving",
  context: { epoch: 0, configurationStartedAt: null },
  states: {
    driving: {
      on: {
        pause: { target: "paused" },
        configure: ({ context, event }) => ({
          target: "loading",
          context: { epoch: context.epoch + 1, configurationStartedAt: event.now },
        }),
        close,
      },
    },
    paused: {
      on: {
        resume: { target: "driving" },
        configure: ({ context, event }) => ({
          target: "loading",
          context: { epoch: context.epoch + 1, configurationStartedAt: event.now },
        }),
        close,
      },
    },
    loading: {
      on: {
        resume: ({ event }) => event.allReady
          ? { target: "driving", context: { configurationStartedAt: null } }
          : undefined,
        close,
      },
    },
    closed: {},
  },
});

export const presentationMachine = setup({
  schemas: {
    context: types<{
      epoch: number | undefined;
      frozen: AuthoritativeDrivingSnapshot | null;
    }>(),
    events: {
      toggleMenu: types<Record<never, never>>(),
      dismissMenu: types<Record<never, never>>(),
      loaded: types<{ epoch: number }>(),
      freeze: types<{ snapshot: AuthoritativeDrivingSnapshot }>(),
      thaw: types<Record<never, never>>(),
      destroy: types<Record<never, never>>(),
    },
  },
}).createFSM({
  initial: "playing",
  context: { epoch: undefined, frozen: null },
  states: {
    playing: {
      on: {
        toggleMenu: { target: "menu", context: { frozen: null } },
        loaded: ({ event }) => ({ context: { epoch: event.epoch, frozen: null } }),
        freeze: ({ context, event }) => context.frozen
          ? undefined
          : { context: { frozen: event.snapshot } },
        thaw: { context: { frozen: null } },
        destroy: { target: "destroyed", context: { frozen: null } },
      },
    },
    menu: {
      on: {
        toggleMenu: { target: "playing" },
        dismissMenu: { target: "playing" },
        loaded: ({ event }) => ({ context: { epoch: event.epoch, frozen: null } }),
        destroy: { target: "destroyed", context: { frozen: null } },
      },
    },
    destroyed: {},
  },
});

export function getPausePanel(
  connection: string,
  hasLocalPlayer: boolean,
  paused: boolean,
  presentation: typeof presentationMachine.initialState.value,
) {
  if (presentation === "destroyed") return "hidden";
  if (connection === "closed") return "closed";
  if (connection !== "connected" || !hasLocalPlayer) return "connecting";
  if (paused) return "paused";
  return presentation === "menu" ? "menu" : "hidden";
}

export function describeReadinessWait(readiness: { unreadyPlayers: string[]; elapsedMs: number }) {
  const count = readiness.unreadyPlayers.length;
  const players = `${count} player${count === 1 ? "" : "s"}`;
  const seconds = Math.floor(readiness.elapsedMs / 1_000);
  return seconds >= 15
    ? `Still waiting for ${players} after ${seconds}s. They may need to leave and reopen the invite.`
    : `Waiting for ${players} to load the selected map…`;
}
