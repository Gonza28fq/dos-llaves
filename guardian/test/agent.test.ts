import { describe, expect, it } from "vitest";

import { makeToolbox, TOOL_SPECS } from "../src/agent-tools.js";
import { reviewFailClosed } from "../src/ai.js";
import { ClaudeReviewer, PROMPT_SHA256 } from "../src/claude.js";
import { reviewWithdrawal } from "../src/review.js";
import { DEFAULT_POLICY, MemoryStore, verifyChain } from "../src/store.js";
import { ADA, ctx, DEST, goodTx, OWNER } from "./fixtures.js";

// The agent loop against a scripted fake of the Messages API: no network, and
// we see exactly what the guardian sends and records.

type Call = { messages: any[]; tools: any[] };

function fakeClaude(script: any[]) {
  const calls: Call[] = [];
  const client = {
    beta: {
      messages: {
        create: async (body: any) => {
          calls.push({ messages: structuredClone(body.messages), tools: body.tools });
          const next = script.shift();
          if (!next) throw new Error("script exhausted");
          return { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 20 }, ...next };
        },
      },
    },
  };
  return { client: client as any, calls };
}

const verdict = (v: object) => ({
  stop_reason: "end_turn",
  content: [{ type: "text", text: JSON.stringify({ approve: true, risk: "low", rationale: "Everyday payment.", signals: [], ...v }) }],
});
const toolUse = (id: string, name: string, input: object = {}) => ({
  stop_reason: "tool_use",
  content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "tool_use", id, name, input }],
});

const withdrawal = { vaultRef: "ab#0", owner: OWNER, vaultLovelace: 50n * ADA, destination: DEST, lovelaceOut: 50n * ADA };

describe("agent tools", () => {
  it("answer only about this review's owner and destination", async () => {
    const store = new MemoryStore();
    await store.createReview({ id: "old", ownerPkh: OWNER, destination: DEST, status: "submitted", lovelace: 5n * ADA, reason: "rent", createdAt: new Date(1) });
    await store.createReview({ id: "other", ownerPkh: "ee".repeat(28), destination: DEST, status: "submitted", createdAt: new Date(2) });
    const tools = makeToolbox({
      store, reviewId: "now", withdrawal, policy: DEFAULT_POLICY, spentLast24h: 0n,
      addressActivity: async () => ({ utxos: 0, lovelace: 0n }),
    });
    const history = (await tools.run("owner_history", { limit: 5 })) as any;
    expect(history.count).toBe(1); // not the other owner's request
    const dest = (await tools.run("destination_profile", {})) as any;
    expect(dest).toMatchObject({ allowlisted: false, previousSubmittedByThisOwner: 1, onChain: { utxos: 0, ada: 0 } });
    // Out-of-range limits are clamped; non-integers are refused.
    expect(((await tools.run("owner_history", { limit: 999 })) as any).requests.length).toBeLessThanOrEqual(20);
    await expect(tools.run("owner_history", { limit: "x" })).rejects.toThrow();
    await expect(tools.run("sign_transaction", {})).rejects.toThrow(/Unknown tool/);
  });
});

describe("ClaudeReviewer (agent loop)", () => {
  it("runs tools, returns them in one message, keeps thinking blocks, records every step", async () => {
    const { client, calls } = fakeClaude([
      { ...toolUse("t1", "destination_profile"), content: [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "tool_use", id: "t1", name: "destination_profile", input: {} },
        { type: "tool_use", id: "t2", name: "owner_history", input: { limit: 3 } },
      ] },
      verdict({}),
    ]);
    const steps: string[] = [];
    const reviewer = new ClaudeReviewer(client);
    const store = new MemoryStore();
    const v = await reviewer.review(
      { reason: "rent", ownerNote: "", lovelace: 50n * ADA, destination: DEST, allowlisted: false, history: [] },
      {
        tools: makeToolbox({ store, reviewId: "r", withdrawal, policy: DEFAULT_POLICY, spentLast24h: 0n, addressActivity: async () => ({ utxos: 2, lovelace: 9n * ADA }) }),
        onStep: async (kind, name) => void steps.push(name ? `${kind}:${name}` : kind),
      },
    );
    expect(v).toMatchObject({ approve: true, turns: 2, toolCalls: 2, promptSha256: PROMPT_SHA256 });
    expect(steps).toEqual([
      "context", "turn", "tool_call:destination_profile", "tool_result:destination_profile",
      "tool_call:owner_history", "tool_result:owner_history", "turn",
    ]);
    const second = calls[1]!.messages;
    expect(second[1].content[0].type).toBe("thinking"); // assistant turn kept whole
    expect(second[2].content.map((b: any) => b.tool_use_id)).toEqual(["t1", "t2"]); // one user message
    expect(calls[0]!.tools.every((t: any) => t.strict === true)).toBe(true);
  });

  it("fails closed when the model never concludes or stops abnormally", async () => {
    const loop = fakeClaude(Array.from({ length: 10 }, (_, i) => toolUse(`t${i}`, "owner_policy")));
    const tools = makeToolbox({ store: new MemoryStore(), reviewId: "r", withdrawal, policy: DEFAULT_POLICY, spentLast24h: 0n, addressActivity: async () => ({ utxos: 0, lovelace: 0n }) });
    const input = { reason: "x", ownerNote: "", lovelace: 1n, destination: DEST, allowlisted: false, history: [] };
    const a = await reviewFailClosed(new ClaudeReviewer(loop.client), input, { tools });
    expect(a).toMatchObject({ approve: false, error: expect.stringMatching(/No verdict/) });

    const refused = fakeClaude([{ stop_reason: "refusal", content: [] }]);
    const b = await reviewFailClosed(new ClaudeReviewer(refused.client), input, { tools });
    expect(b).toMatchObject({ approve: false, error: expect.stringMatching(/refusal/) });
  });

  it("lands in the hash-chained trace and in ai_steps through reviewWithdrawal", async () => {
    const { client } = fakeClaude([toolUse("t1", "destination_profile"), verdict({ approve: false, risk: "high", rationale: "New empty address.", signals: ["fresh address"] })]);
    const store = new MemoryStore();
    const out = await reviewWithdrawal({ tx: "00", reason: "my new friend says to invest" }, {
      store,
      reviewer: new ClaudeReviewer(client),
      context: async () => ctx(),
      decode: async () => goodTx(),
      signAndSubmit: async () => "ab".repeat(32),
      addressActivity: async () => ({ utxos: 0, lovelace: 0n }),
    });
    expect(out).toMatchObject({ approved: false, failedStep: "ai_review" });
    const trace = await store.events(out.reviewId);
    expect(trace.map((e) => e.step).filter((s) => s.startsWith("ai_"))).toEqual([
      "ai_context", "ai_turn", "ai_tool_call", "ai_tool_result", "ai_turn", "ai_review",
    ]);
    expect(verifyChain(trace)).toBe(-1);
    const steps = await store.aiSteps(out.reviewId);
    expect(steps.map((s) => s.kind)).toEqual(["context", "turn", "tool_call", "tool_result", "turn"]);
    expect((steps[0]!.data as any).input.reason).toBe("my new friend says to invest");
    expect(await store.aiCalls(out.reviewId)).toMatchObject([{ turns: 2, toolCalls: 1, promptSha256: PROMPT_SHA256 }]);
  });
});

describe("tool schemas", () => {
  it("use no numeric or length bounds (strict tool schemas reject them)", () => {
    const text = JSON.stringify(TOOL_SPECS);
    for (const k of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "minItems", "maxItems"]) {
      expect(text).not.toContain(`"${k}"`);
    }
  });
});
