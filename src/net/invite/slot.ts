import { createFSM } from "xstate/fsm";
import { verifyDirectResponse } from "./proof";
import type { DirectInvite, DirectResponse } from "./types";

export type ConsumeDirectResponseResult =
  | { ok: true; answerSdp: string }
  | { ok: false; reason: "consumed" | "expired" | "invalid-response" };

const responseMachine = createFSM({
  initial: "open",
  states: {
    open: { on: { verify: { target: "verifying" } } },
    verifying: { on: { reject: { target: "open" }, accept: { target: "consumed" } } },
    consumed: {},
  },
});

export class DirectInviteSlot {
  private state = responseMachine.initialState;

  constructor(
    readonly invite: DirectInvite,
    private readonly nowSeconds: () => number = () => Date.now() / 1000,
  ) {}

  get consumed() {
    return this.state.value === "consumed";
  }

  async consume(response: DirectResponse): Promise<ConsumeDirectResponseResult> {
    if (this.state.value !== "open") return { ok: false, reason: "consumed" };
    if (this.invite.expiresAt !== undefined && this.nowSeconds() >= this.invite.expiresAt) {
      return { ok: false, reason: "expired" };
    }
    [this.state] = responseMachine.transition(this.state, { type: "verify" });
    try {
      if (!await verifyDirectResponse(this.invite, response)) {
        [this.state] = responseMachine.transition(this.state, { type: "reject" });
        return { ok: false, reason: "invalid-response" };
      }
      [this.state] = responseMachine.transition(this.state, { type: "accept" });
      return { ok: true, answerSdp: response.answerSdp };
    } catch {
      [this.state] = responseMachine.transition(this.state, { type: "reject" });
      return { ok: false, reason: "invalid-response" };
    }
  }
}
