import { afterEach, describe, expect, it } from "vitest";
import { withDeadline } from "./abort-deadline";

const native = AbortSignal.any;

describe("request deadline signal", () => {
  afterEach(() => { AbortSignal.any = native; });

  for (const [name, setup] of [["with AbortSignal.any", () => {}], ["without AbortSignal.any (Safari < 17.4)", () => {
    (AbortSignal as { any?: unknown }).any = undefined;
  }]] as const) {
    describe(name, () => {
      it("forwards the caller's cancellation and its reason", () => {
        setup();
        const caller = new AbortController();
        const signal = withDeadline(caller.signal, 60_000);
        expect(signal.aborted).toBe(false);
        caller.abort(new DOMException("left", "AbortError"));
        expect(signal.aborted).toBe(true);
        expect((signal.reason as DOMException).message).toBe("left");
      });

      it("times out on its own and starts aborted for an aborted caller", async () => {
        setup();
        const signal = withDeadline(new AbortController().signal, 5);
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        expect((signal.reason as DOMException).name).toBe("TimeoutError");
        expect(withDeadline(AbortSignal.abort("gone"), 60_000).reason).toBe("gone");
      });
    });
  }
});
