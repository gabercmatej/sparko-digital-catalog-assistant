/**
 * C4 (S7 Lead 1): list_ops receipts, idempotent replay per (turnId, op index), byte-for-byte undo — property tests
 * over seeded random op sequences (no external property-test library: a fixed-seed PRNG keeps every run identical).
 */
import { describe, expect, it } from "vitest";
import { applyListOps, digest, LIST_OPS, MAX_PACKS, type ListOp } from "@/lib/assistant/v2/core/listOps";
import { emptyStateV3, isValidState, MAX_OP_LOG, readStateV3, type StateV3 } from "@/lib/assistant/v2/core/stateV3";
import { createListOpsTool, type CoreStateHandle } from "@/lib/assistant/v2/core/listOps";
import { getCatalogRepository } from "@/lib/catalog/repository";
import type { ToolContext } from "@/lib/assistant/v2/contracts";

const PIDS = ["p-a", "p-b", "p-c", "p-d", "p-e"];
const known = (pid: string) => PIDS.includes(pid);

function prng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 0x100000000;
  };
}

function randomOp(r: () => number): ListOp {
  const pick = <T,>(a: readonly T[]) => a[Math.floor(r() * a.length)];
  const pidOrEmpty = () => (r() < 0.15 ? "" : r() < 0.05 ? "p-unknown" : pick(PIDS));
  return { op: pick(LIST_OPS), product_id: pidOrEmpty(), replaces_product_id: pidOrEmpty(), packs: r() < 0.05 ? MAX_PACKS + 1 : Math.floor(r() * 4) };
}

function randomTurns(seed: number, turns: number): ListOp[][] {
  const r = prng(seed);
  return Array.from({ length: turns }, () => Array.from({ length: 1 + Math.floor(r() * 4) }, () => randomOp(r)));
}

describe("C4 list_ops receipts", () => {
  it("returns exactly one receipt per op, with before/after digests of the basket", () => {
    const ops: ListOp[] = [
      { op: "add", product_id: "p-a", replaces_product_id: "", packs: 2 },
      { op: "add", product_id: "p-x", replaces_product_id: "", packs: 1 },
      { op: "mark_have", product_id: "", replaces_product_id: "", packs: 0 },
      { op: "remove", product_id: "p-b", replaces_product_id: "", packs: 0 },
    ];
    const { state, receipts } = applyListOps(emptyStateV3(), "t1", 0, ops, known);
    expect(receipts.map((r) => [r.op, r.applied, r.reason ?? null])).toEqual([
      ["add", true, null],
      ["add", false, "unknown_product"],
      ["mark_have", true, null],
      ["remove", false, "not_in_list"],
    ]);
    expect(receipts.map((r) => r.opId)).toEqual(["t1:0", "t1:1", "t1:2", "t1:3"]);
    expect(receipts[0].before).toEqual(digest(null));
    expect(receipts[0].after.packCount).toBe(2);
    expect(receipts[2].after.lineCount).toBe(0); // the last line is now "have at home"
    expect(state.basket?.lines).toEqual([{ n: 1, productId: "p-a", packs: 2, status: "have_at_home" }]);
    expect(state.lastReceipts).toHaveLength(4);
  });

  it("a refused op changes nothing (after == before)", () => {
    for (let seed = 1; seed <= 200; seed++) {
      let s = emptyStateV3();
      randomTurns(seed, 6).forEach((ops, t) => {
        const res = applyListOps(s, `t${t}`, 0, ops, known);
        for (const r of res.receipts) if (!r.applied) expect(r.after).toEqual(r.before);
        s = res.state;
      });
    }
  });

  it("receipt chain: each receipt's before equals the previous applied receipt's after", () => {
    for (let seed = 1; seed <= 200; seed++) {
      let s = emptyStateV3();
      let last = digest(null);
      randomTurns(seed, 8).forEach((ops, t) => {
        const res = applyListOps(s, `t${t}`, 0, ops, known);
        for (const r of res.receipts) {
          expect(r.before).toEqual(last);
          last = r.after;
        }
        s = res.state;
        expect(digest(s.basket)).toEqual(last);
      });
    }
  });
});

describe("C4 idempotent replay", () => {
  it("re-running the same turn (same turnId, same op indexes) applies nothing twice and returns the stored receipts", () => {
    for (let seed = 1; seed <= 300; seed++) {
      let s = emptyStateV3();
      for (const [t, ops] of randomTurns(seed, 6).entries()) {
        const first = applyListOps(s, `t${t}`, 0, ops, known);
        const again = applyListOps(first.state, `t${t}`, 0, ops, known);
        expect(again.receipts).toEqual(first.receipts);
        expect(JSON.stringify(again.state.basket)).toBe(JSON.stringify(first.state.basket));
        expect(again.state.pendingUndo).toEqual(first.state.pendingUndo);
        s = again.state;
      }
    }
  });

  it("replay of a prefix then the rest gives the same state as one call", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const ops = randomTurns(seed, 1)[0].concat(randomTurns(seed + 1000, 1)[0]);
      const whole = applyListOps(emptyStateV3(), "t", 0, ops, known);
      const k = Math.floor(ops.length / 2);
      const a = applyListOps(emptyStateV3(), "t", 0, ops.slice(0, k), known);
      const b = applyListOps(a.state, "t", 0, ops, known); // retry from index 0: the first k replay
      expect(b.receipts).toEqual(whole.receipts);
      expect(JSON.stringify(b.state.basket)).toBe(JSON.stringify(whole.state.basket));
    }
  });

  it("the op log stays bounded", () => {
    let s = emptyStateV3();
    for (let t = 0; t < 100; t++) s = applyListOps(s, `t${t}`, 0, [{ op: "add", product_id: "p-a", replaces_product_id: "", packs: 1 }], known).state;
    expect(s.opLog.length).toBe(MAX_OP_LOG);
    expect(isValidState(s)).toBe(true);
  });
});

describe("C4 undo", () => {
  it("undo restores the basket as it was before the last changing turn, byte for byte", () => {
    let checked = 0;
    for (let seed = 1; seed <= 300; seed++) {
      let s = emptyStateV3();
      for (const [t, ops] of randomTurns(seed, 6).entries()) {
        const before = JSON.stringify(s.basket);
        const res = applyListOps(s, `t${t}`, 0, ops.filter((o) => o.op !== "undo"), known);
        const changed = res.receipts.some((r) => r.applied);
        const undone = applyListOps(res.state, `u${t}`, 0, [{ op: "undo", product_id: "", replaces_product_id: "", packs: 0 }], known);
        if (changed) {
          expect(undone.receipts[0].applied).toBe(true);
          expect(JSON.stringify(undone.state.basket)).toBe(before);
          checked++;
        }
        s = res.state;
      }
    }
    expect(checked).toBeGreaterThan(500);
  });

  it("undo twice refuses the second time (one level)", () => {
    const a = applyListOps(emptyStateV3(), "t1", 0, [{ op: "add", product_id: "p-a", replaces_product_id: "", packs: 1 }], known);
    const u1 = applyListOps(a.state, "t2", 0, [{ op: "undo", product_id: "", replaces_product_id: "", packs: 0 }], known);
    const u2 = applyListOps(u1.state, "t3", 0, [{ op: "undo", product_id: "", replaces_product_id: "", packs: 0 }], known);
    expect(u1.receipts[0].applied).toBe(true);
    expect(u2.receipts[0]).toMatchObject({ applied: false, reason: "nothing_to_undo" });
    expect(u1.state.basket).toBeNull();
  });

  it("every produced state validates and survives a store round trip", () => {
    for (let seed = 1; seed <= 100; seed++) {
      let s: StateV3 = emptyStateV3();
      for (const [t, ops] of randomTurns(seed, 6).entries()) s = applyListOps(s, `t${t}`, 0, ops, known).state;
      expect(isValidState(s)).toBe(true);
      const back = readStateV3(JSON.parse(JSON.stringify(s)));
      expect(back.reset).toBe(false);
      expect(back.state).toEqual(s);
    }
  });
});

describe("list_ops tool", () => {
  it("resolves products from the catalog and refuses ids that have no offer", async () => {
    let state = emptyStateV3();
    let next = 0;
    const handle: CoreStateHandle = { get: () => state, set: (s) => void (state = s), nextOpIndex: (n) => ((next += n), next - n) };
    const tool = createListOpsTool(handle, getCatalogRepository());
    const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t1", asOf: "2026-10-28", spPlus: true, savedProductIds: [] };
    const r = await tool.run(
      { ops: [{ op: "add", product_id: "sveze-mleko-spar-3-5-pet-1l-4426", replaces_product_id: "", packs: 2 }, { op: "add", product_id: "ne-obstaja", replaces_product_id: "", packs: 1 }] },
      ctx,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.receipts.map((x) => x.applied)).toEqual([true, false]);
    expect(r.data.list).toEqual([{ product_id: "sveze-mleko-spar-3-5-pet-1l-4426", name: expect.any(String), packs: 2, status: "to_buy" }]);
    expect(r.facts).toEqual([{ kind: "quantity", productId: "sveze-mleko-spar-3-5-pet-1l-4426", amount: 2, unit: "pack", label: "packs" }]);
    expect(next).toBe(2);
  });
});
