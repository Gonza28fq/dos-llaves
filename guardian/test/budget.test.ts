import { describe, expect, it } from "vitest";

import { type AiInput, type AiVerdict, BudgetedReviewer, type Reviewer } from "../src/ai.js";

const fake = (name: string): Reviewer & { calls: number } => ({
  name,
  calls: 0,
  async review(): Promise<AiVerdict> {
    this.calls += 1;
    return { approve: true, risk: "low", rationale: name, signals: [] };
  },
});

const input: AiInput = { reason: "rent", ownerNote: "", lovelace: 1n, destination: null, allowlisted: true, history: [] };

describe("BudgetedReviewer", () => {
  it("uses the primary up to the daily cap, then the fallback, and resets the next day", async () => {
    let now = new Date("2026-12-22T10:00:00Z");
    const primary = fake("claude");
    const fallback = fake("simulated");
    const r = new BudgetedReviewer(primary, fallback, 2, () => now);

    expect((await r.review(input)).rationale).toBe("claude");
    expect((await r.review(input)).rationale).toBe("claude");
    expect(r.remaining()).toBe(0);
    expect((await r.review(input)).rationale).toBe("simulated");
    expect(r.name).toBe("simulated");

    now = new Date("2026-12-23T00:00:01Z");
    expect(r.remaining()).toBe(2);
    expect((await r.review(input)).rationale).toBe("claude");
    expect(primary.calls).toBe(3);
    expect(fallback.calls).toBe(1);
  });
});
