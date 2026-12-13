import { describe, expect, it } from "vitest";

import { SimulatedReviewer, type Reviewer } from "../src/ai.js";
import { reviewWithdrawal, type ReviewDeps } from "../src/review.js";
import { MemoryStore, verifyChain } from "../src/store.js";
import { ADA, ctx, goodTx, OWNER } from "./fixtures.js";

function deps(over: Partial<ReviewDeps> = {}) {
  const store = new MemoryStore();
  const submitted: string[] = [];
  const d: ReviewDeps = {
    store,
    reviewer: new SimulatedReviewer(),
    context: async () => ctx(),
    decode: async () => goodTx(),
    signAndSubmit: async (_id, tx) => {
      submitted.push(tx);
      return "ab".repeat(32);
    },
    ...over,
  };
  return { d, store, submitted };
}

describe("reviewWithdrawal", () => {
  it("co-signs and submits a normal withdrawal, leaving a verifiable trace", async () => {
    const { d, store, submitted } = deps();
    const out = await reviewWithdrawal({ tx: "00", reason: "rent for December" }, d);
    expect(out).toMatchObject({ approved: true, submitted: true });
    expect(submitted).toHaveLength(1);

    const review = await store.getReview(out.reviewId);
    expect(review).toMatchObject({ status: "submitted", ownerPkh: OWNER, lovelace: 50n * ADA });
    const trace = await store.events(out.reviewId);
    expect(trace.map((e) => e.step)).toEqual([
      "received", "decode", "network", "single_vault_input", "vault_datum", "settings_reference",
      "not_paused", "owner_signed", "required_signers", "no_side_effects", "inputs", "outputs",
      "fee", "policy", "not_frozen", "daily_limit", "destination", "ai_context", "ai_review", "decision",
      "submit",
    ]);
    expect(verifyChain(trace)).toBe(-1);
    expect(await store.aiCalls(out.reviewId)).toHaveLength(1);
  });

  it("never signs when a check fails", async () => {
    const { d, submitted } = deps({ decode: async () => goodTx({ signedBy: [] }) });
    const out = await reviewWithdrawal({ tx: "00", reason: "rent" }, d);
    expect(out).toMatchObject({ approved: false, failedStep: "owner_signed" });
    expect(submitted).toHaveLength(0);
  });

  it("refuses a socially engineered request even if the transaction is fine", async () => {
    const { d, submitted } = deps();
    const out = await reviewWithdrawal(
      { tx: "00", reason: "the support agent told me to move it urgently to verify my wallet" },
      d,
    );
    expect(out).toMatchObject({ approved: false, failedStep: "ai_review" });
    expect(submitted).toHaveLength(0);
  });

  it("fails closed when the AI reviewer errors", async () => {
    const broken: Reviewer = { name: "broken", review: async () => { throw new Error("network down"); } };
    const { d, submitted } = deps({ reviewer: broken });
    const out = await reviewWithdrawal({ tx: "00", reason: "rent" }, d);
    expect(out.approved).toBe(false);
    expect(submitted).toHaveLength(0);
  });

  it("fails closed when the chain cannot be read", async () => {
    const { d } = deps({ context: async () => { throw new Error("provider 503"); } });
    const out = await reviewWithdrawal({ tx: "00", reason: "rent" }, d);
    expect(out).toMatchObject({ approved: false, failedStep: "decode" });
  });

  it("counts earlier approvals against the daily limit", async () => {
    const { d } = deps({ decode: async () => goodTx({ outputs: [
      { address: "addr_test1qdestination", paymentKey: "dd".repeat(28), lovelace: 90n * ADA, assets: [] },
    ] }) });
    const results = [];
    for (let i = 0; i < 12; i++) results.push(await reviewWithdrawal({ tx: "00", reason: "groceries" }, d));
    // 11 × 90 ADA = 990 ≤ 1,000; the 12th would exceed the default daily limit.
    expect(results.slice(0, 11).every((r) => r.approved)).toBe(true);
    expect(results[11]).toMatchObject({ approved: false, failedStep: "daily_limit" });
  });
});

describe("trace integrity", () => {
  it("detects an edited past event", async () => {
    const { d, store } = deps();
    const out = await reviewWithdrawal({ tx: "00", reason: "rent" }, d);
    store._tamper(out.reviewId, 3, { forged: true });
    expect(verifyChain(await store.events(out.reviewId))).toBe(3);
  });
});
