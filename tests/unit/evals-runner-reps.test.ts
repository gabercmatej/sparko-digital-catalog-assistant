import { afterEach, describe, expect, it } from "vitest";
import { evalConversationId, resetV2SessionStore } from "../../evals/run";
import { defaultSessionStore } from "../../src/lib/assistant/v2/sessionStore";

// E5: reps of a --repeat run must not share V2 session state.
describe("rep isolation (E5)", () => {
  afterEach(() => {
    resetV2SessionStore();
  });

  it("gives every rep its own conversation id", () => {
    expect(evalConversationId("e-mleko-compare~para", 1)).toBe("eval-e-mleko-compare~para-r1");
    expect(evalConversationId("e-mleko-compare~para", 2)).toBe("eval-e-mleko-compare~para-r2");
    expect(evalConversationId("x", 2)).not.toBe(evalConversationId("x", 3));
  });

  it("keeps the rep suffix when the case id is long (max 80 chars)", () => {
    const id = "c".repeat(120);
    const a = evalConversationId(id, 2);
    const b = evalConversationId(id, 12);
    expect(a.length).toBeLessThanOrEqual(80);
    expect(b.length).toBeLessThanOrEqual(80);
    expect(a.endsWith("-r2")).toBe(true);
    expect(b.endsWith("-r12")).toBe(true);
  });

  it("drops the process-global session store so the next rep starts empty", async () => {
    const store = defaultSessionStore();
    const conv = evalConversationId("case-a", 1);
    expect(await store.put("eval-user", conv, { v: 1 } as never, null)).toBe("ok");
    expect(await store.get("eval-user", conv)).toBeTruthy();
    expect((globalThis as { __sparkoV2SessionStore?: unknown }).__sparkoV2SessionStore).toBe(store);
    expect(resetV2SessionStore()).toBe(true);
    expect((globalThis as { __sparkoV2SessionStore?: unknown }).__sparkoV2SessionStore).toBeUndefined();
    const fresh = defaultSessionStore();
    expect(fresh).not.toBe(store);
    expect(await fresh.get("eval-user", conv)).toBeFalsy();
    expect(resetV2SessionStore()).toBe(true);
    expect(resetV2SessionStore()).toBe(false);
  });
});
