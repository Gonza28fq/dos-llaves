import { createHash } from "node:crypto";

// The audit trail. Two implementations share this interface: in memory (tests,
// and running without a database) and Postgres (./pg-store.ts, db/schema.sql).

export type Outcome = "pass" | "fail" | "info";
export type ReviewStatus = "received" | "rejected" | "approved" | "submitted" | "failed";
export type Risk = "low" | "medium" | "high";

export type OwnerPolicy = {
  /** Most the guardian co-signs for this owner in any 24 h. */
  dailyLimitLovelace: string;
  /** Most it co-signs to a destination that is not in the allowlist. */
  newDestinationMaxLovelace: string;
  /** Destinations the owner trusts (bech32 addresses). */
  allowlist: string[];
  /** Free text for the AI reviewer: what normal looks like for this owner. */
  note: string;
};

export const DEFAULT_POLICY: OwnerPolicy = {
  dailyLimitLovelace: "1000000000", // 1,000 ADA
  newDestinationMaxLovelace: "100000000", // 100 ADA
  allowlist: [],
  note: "",
};

export type Owner = { pkh: string; policy: OwnerPolicy; policySignedAt: Date };

export type Review = {
  id: string;
  ownerPkh?: string;
  vaultRef?: string;
  destination?: string;
  lovelace?: bigint;
  reason?: string;
  txHash?: string;
  status: ReviewStatus;
  risk?: Risk;
  decidedBy?: "checks" | "policy" | "ai";
  summary?: string;
  createdAt: Date;
};

export type TraceEvent = {
  reviewId: string;
  seq: number;
  step: string;
  outcome: Outcome;
  detail: Record<string, unknown>;
  durationMs?: number;
  at: Date;
  prevHash: string;
  hash: string;
};

export type ChainCall = {
  reviewId?: string;
  method: string;
  args: unknown[];
  ok: boolean;
  error?: string;
  durationMs: number;
  at: Date;
};

export type AiCall = {
  reviewId: string;
  reviewer: string;
  model?: string;
  approve: boolean;
  risk: Risk;
  rationale: string;
  signals: string[];
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  durationMs: number;
  at: Date;
};

export interface Store {
  getOwner(pkh: string): Promise<Owner | undefined>;
  saveOwner(owner: Owner): Promise<void>;
  createReview(review: Review): Promise<void>;
  updateReview(id: string, patch: Partial<Omit<Review, "id" | "createdAt">>): Promise<void>;
  getReview(id: string): Promise<Review | undefined>;
  listReviews(ownerPkh: string, limit?: number): Promise<Review[]>;
  /** Lovelace approved or submitted for `ownerPkh` since `since`. */
  approvedSince(ownerPkh: string, since: Date): Promise<bigint>;
  /** Append an event, chaining its hash to the previous one of the review. */
  appendEvent(e: Omit<TraceEvent, "seq" | "prevHash" | "hash">): Promise<TraceEvent>;
  events(reviewId: string): Promise<TraceEvent[]>;
  addChainCall(c: ChainCall): Promise<void>;
  chainCalls(reviewId: string): Promise<ChainCall[]>;
  addAiCall(c: AiCall): Promise<void>;
  aiCalls(reviewId: string): Promise<AiCall[]>;
}

export const GENESIS_HASH = "0".repeat(64);

/** Stable JSON: object keys sorted, bigints as strings. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (typeof v === "bigint") return v.toString();
    if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
      return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)));
    }
    return v;
  });
}

export function eventHash(prevHash: string, e: Pick<TraceEvent, "reviewId" | "seq" | "step" | "outcome" | "detail" | "at">): string {
  const body = canonical({
    reviewId: e.reviewId,
    seq: e.seq,
    step: e.step,
    outcome: e.outcome,
    detail: e.detail,
    at: e.at.toISOString(),
  });
  return createHash("sha256").update(prevHash).update(body).digest("hex");
}

/** Index of the first event whose hash does not verify, or -1 if the chain is intact. */
export function verifyChain(events: TraceEvent[]): number {
  let prev = GENESIS_HASH;
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.seq !== i || e.prevHash !== prev || eventHash(prev, e) !== e.hash) return i;
    prev = e.hash;
  }
  return -1;
}

export class MemoryStore implements Store {
  private owners = new Map<string, Owner>();
  private reviews = new Map<string, Review>();
  private trace = new Map<string, TraceEvent[]>();
  private chain: ChainCall[] = [];
  private ai: AiCall[] = [];

  async getOwner(pkh: string) {
    return this.owners.get(pkh);
  }
  async saveOwner(owner: Owner) {
    this.owners.set(owner.pkh, structuredClone(owner));
  }
  async createReview(review: Review) {
    this.reviews.set(review.id, { ...review });
  }
  async updateReview(id: string, patch: Partial<Review>) {
    const r = this.reviews.get(id);
    if (!r) throw new Error(`No review ${id}`);
    this.reviews.set(id, { ...r, ...patch });
  }
  async getReview(id: string) {
    const r = this.reviews.get(id);
    return r && { ...r };
  }
  async listReviews(ownerPkh: string, limit = 50) {
    return [...this.reviews.values()]
      .filter((r) => r.ownerPkh === ownerPkh)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
  }
  async approvedSince(ownerPkh: string, since: Date) {
    let sum = 0n;
    for (const r of this.reviews.values()) {
      if (
        r.ownerPkh === ownerPkh &&
        (r.status === "approved" || r.status === "submitted") &&
        r.createdAt > since
      ) {
        sum += r.lovelace ?? 0n;
      }
    }
    return sum;
  }
  async appendEvent(e: Omit<TraceEvent, "seq" | "prevHash" | "hash">) {
    const list = this.trace.get(e.reviewId) ?? [];
    const prevHash = list.at(-1)?.hash ?? GENESIS_HASH;
    const seq = list.length;
    const event: TraceEvent = { ...e, seq, prevHash, hash: eventHash(prevHash, { ...e, seq }) };
    list.push(event);
    this.trace.set(e.reviewId, list);
    return event;
  }
  async events(reviewId: string) {
    return (this.trace.get(reviewId) ?? []).map((e) => ({ ...e }));
  }
  async addChainCall(c: ChainCall) {
    this.chain.push(c);
  }
  async chainCalls(reviewId: string) {
    return this.chain.filter((c) => c.reviewId === reviewId);
  }
  async addAiCall(c: AiCall) {
    this.ai.push(c);
  }
  async aiCalls(reviewId: string) {
    return this.ai.filter((c) => c.reviewId === reviewId);
  }
  /** Test hook: tamper with a stored event, as an attacker with DB access would. */
  _tamper(reviewId: string, seq: number, detail: Record<string, unknown>) {
    const e = this.trace.get(reviewId)?.[seq];
    if (e) e.detail = detail;
  }
}
