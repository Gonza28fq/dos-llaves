import { randomUUID } from "node:crypto";

import { makeToolbox } from "./agent-tools.js";
import { type AiInput, reviewFailClosed, type Reviewer } from "./ai.js";
import { type CheckResult, type Context, policyChecks, structuralChecks, type TxView } from "./checks.js";
import { DEFAULT_POLICY, type Outcome, type Store } from "./store.js";

// The guardian's decision procedure for one withdrawal request:
//
//   decode → structural checks → owner policy → AI second opinion → sign → submit
//
// Every step is appended to the hash-chained trace as it happens, and every
// chain request made on behalf of the review is logged (see ./chain.ts).
// Anything unexpected ends the review WITHOUT a signature.

export type ReviewRequest = {
  /** The withdrawal transaction, already signed by the owner (CBOR hex). */
  tx: string;
  /** Why the owner is withdrawing; shown to the AI reviewer as untrusted data. */
  reason: string;
};

export type ReviewOutcome = {
  reviewId: string;
  approved: boolean;
  txHash?: string;
  submitted: boolean;
  /** The failed step, when refused. */
  failedStep?: string;
  summary: string;
};

/** What a review needs from the outside world. Injected so tests can fake it. */
export type ReviewDeps = {
  store: Store;
  reviewer: Reviewer | null;
  /** Fresh guardian context (Settings read from chain), logged under the review. */
  context: (reviewId: string) => Promise<Context>;
  /** Decode the request against the chain, logged under the review. */
  decode: (reviewId: string, txCbor: string) => Promise<TxView>;
  /** Add the guardian's signature and submit; returns the tx hash. */
  signAndSubmit: (reviewId: string, txCbor: string) => Promise<string>;
  /** On-chain footprint of an address, for the agent's destination_profile tool. */
  addressActivity?: (reviewId: string, address: string) => Promise<{ utxos: number; lovelace: bigint }>;
  now?: () => Date;
};

export async function reviewWithdrawal(
  req: ReviewRequest,
  deps: ReviewDeps,
): Promise<ReviewOutcome> {
  const { store } = deps;
  const now = deps.now ?? (() => new Date());
  const reviewId = randomUUID();
  await store.createReview({ id: reviewId, status: "received", reason: req.reason, createdAt: now() });

  const log = async (step: string, outcome: Outcome, detail: Record<string, unknown> = {}, startedAt?: number) => {
    await store.appendEvent({
      reviewId,
      step,
      outcome,
      detail,
      durationMs: startedAt === undefined ? undefined : Date.now() - startedAt,
      at: now(),
    });
  };

  const refuse = async (step: string, summary: string, decidedBy: "checks" | "policy" | "ai", risk: "medium" | "high" = "high") => {
    await store.updateReview(reviewId, { status: "rejected", summary, decidedBy, risk });
    await log("decision", "fail", { approved: false, failedStep: step, summary });
    return { reviewId, approved: false, submitted: false, failedStep: step, summary };
  };

  await log("received", "info", { txBytes: req.tx.length / 2, reasonChars: req.reason.length });

  // 1. Decode, resolving inputs against the chain.
  let tx: TxView;
  let ctx: Context;
  let t = Date.now();
  try {
    ctx = await deps.context(reviewId);
    tx = await deps.decode(reviewId, req.tx);
  } catch (err) {
    await log("decode", "fail", { error: err instanceof Error ? err.message : String(err) }, t);
    return refuse("decode", "The transaction could not be decoded or its inputs resolved.", "checks");
  }
  await log("decode", "pass", { txHash: tx.txHash, inputs: tx.inputs.length, outputs: tx.outputs.length }, t);
  await store.updateReview(reviewId, { txHash: tx.txHash });

  // 2. Structural checks.
  const record = async (results: CheckResult[]) => {
    for (const r of results) await log(r.step, r.ok ? "pass" : "fail", r.detail);
    return results.find((r) => !r.ok);
  };
  const structural = structuralChecks(tx, ctx);
  const failed = await record(structural.results);
  const w = structural.withdrawal;
  if (failed || !w) {
    return refuse(failed?.step ?? "structure", `Refused: check "${failed?.step}" failed.`, "checks");
  }
  await store.updateReview(reviewId, {
    ownerPkh: w.owner,
    vaultRef: w.vaultRef,
    destination: w.destination ?? undefined,
    lovelace: w.lovelaceOut,
  });

  // 3. The owner's policy.
  const owner = await store.getOwner(w.owner);
  const policy = owner?.policy ?? DEFAULT_POLICY;
  await log("policy", "info", { source: owner && owner.policySignedAt.getTime() > 0 ? "owner" : "default" });
  // Frozen from the owner's Telegram (/freeze): nothing leaves until they
  // re-sign their policy with their wallet.
  await log("not_frozen", owner?.frozenAt ? "fail" : "pass", owner?.frozenAt ? { frozenAt: owner.frozenAt.toISOString() } : {});
  if (owner?.frozenAt) {
    return refuse("not_frozen", "Refused: the owner froze withdrawals from Telegram.", "policy", "high");
  }
  const spent = await store.approvedSince(w.owner, new Date(now().getTime() - 86_400_000));
  const policyFailed = await record(policyChecks(w, policy, spent));
  if (policyFailed) {
    return refuse(policyFailed.step, `Refused by the owner's policy: ${policyFailed.step}.`, "policy", "medium");
  }

  // 4. AI second opinion on the stated reason.
  let risk: "low" | "medium" | "high" = "low";
  if (deps.reviewer) {
    const history = (await store.listReviews(w.owner, 10))
      .filter((r) => r.id !== reviewId)
      .map((r) => ({ status: r.status, lovelace: r.lovelace?.toString(), at: r.createdAt.toISOString() }));
    const input: AiInput = {
      reason: req.reason,
      ownerNote: policy.note,
      lovelace: w.lovelaceOut,
      destination: w.destination,
      allowlisted: w.destination === null || policy.allowlist.includes(w.destination),
      history,
    };
    // The agent's run is recorded step by step: in ai_steps (queryable) and in
    // the hash-chained trace (tamper-evident), as ai_context, ai_turn,
    // ai_tool_call and ai_tool_result events.
    const tools = deps.addressActivity
      ? makeToolbox({
          store,
          reviewId,
          withdrawal: w,
          policy,
          spentLast24h: spent,
          addressActivity: (address) => deps.addressActivity!(reviewId, address),
        })
      : undefined;
    const onStep = async (kind: "context" | "turn" | "tool_call" | "tool_result", name: string | undefined, data: Record<string, unknown>) => {
      await store.addAiStep({ reviewId, kind, name, data, at: now() });
      const failed = kind === "tool_result" && data.ok === false;
      await log(`ai_${kind}`, failed ? "fail" : "info", name ? { name, ...data } : data);
    };
    t = Date.now();
    const verdict = await reviewFailClosed(deps.reviewer, input, { tools, onStep });
    const durationMs = Date.now() - t;
    await store.addAiCall({
      reviewId,
      reviewer: deps.reviewer.name,
      model: verdict.model,
      approve: verdict.approve,
      risk: verdict.risk,
      rationale: verdict.rationale,
      signals: verdict.signals,
      inputTokens: verdict.usage?.inputTokens,
      outputTokens: verdict.usage?.outputTokens,
      cacheReadTokens: verdict.usage?.cacheReadTokens,
      promptVersion: verdict.promptVersion,
      promptSha256: verdict.promptSha256,
      turns: verdict.turns,
      toolCalls: verdict.toolCalls,
      durationMs,
      at: now(),
    });
    await log("ai_review", verdict.approve ? "pass" : "fail", {
      reviewer: deps.reviewer.name,
      risk: verdict.risk,
      rationale: verdict.rationale,
      signals: verdict.signals,
      ...(verdict.error ? { error: verdict.error } : {}),
    }, t);
    if (!verdict.approve) return refuse("ai_review", verdict.rationale, "ai", verdict.risk === "low" ? "medium" : verdict.risk);
    risk = verdict.risk;
  }

  // 5. Sign and submit.
  await store.updateReview(reviewId, { status: "approved", risk, decidedBy: deps.reviewer ? "ai" : "policy" });
  await log("decision", "pass", { approved: true, risk });
  t = Date.now();
  try {
    const txHash = await deps.signAndSubmit(reviewId, req.tx);
    await log("submit", "pass", { txHash }, t);
    const summary = "Approved, co-signed and submitted.";
    await store.updateReview(reviewId, { status: "submitted", summary });
    return { reviewId, approved: true, submitted: true, txHash, summary };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await log("submit", "fail", { error }, t);
    const summary = "Approved, but signing or submission failed.";
    await store.updateReview(reviewId, { status: "failed", summary });
    return { reviewId, approved: true, submitted: false, txHash: tx.txHash, summary };
  }
}
