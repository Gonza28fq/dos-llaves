// Client for the guardian service (proxied at /guardian by the dev server).

export type GuardianConfig = {
  network: string;
  vaultAddress: string;
  settings: { policyId: string; tokenName: string; address: string };
  guardian: string;
  paused: boolean;
  reviewer: string;
};

export type ReviewOutcome = {
  reviewId: string;
  approved: boolean;
  submitted: boolean;
  txHash?: string;
  failedStep?: string;
  summary: string;
};

export type Review = {
  id: string;
  status: string;
  lovelace?: string;
  destination?: string;
  reason?: string;
  txHash?: string;
  risk?: string;
  summary?: string;
  createdAt: string;
};

export type TraceEvent = {
  seq: number;
  step: string;
  outcome: "pass" | "fail" | "info";
  detail: Record<string, unknown>;
  durationMs?: number;
  at: string;
  hash: string;
};

export type ReviewDetail = {
  review: Review;
  trace: TraceEvent[];
  integrity: { ok: true } | { ok: false; firstBadEvent: number };
  chainCalls: { method: string; args: unknown[]; ok: boolean; error?: string; durationMs: number; at: string }[];
  aiCalls: {
    reviewer: string; model?: string; approve: boolean; risk: string; rationale: string; signals: string[];
    inputTokens?: number; outputTokens?: number; promptVersion?: string; promptSha256?: string;
    turns?: number; toolCalls?: number; durationMs: number;
  }[];
  aiSteps: AiStep[];
};

export type AiStep = {
  seq: number;
  kind: "context" | "turn" | "tool_call" | "tool_result";
  name?: string;
  data: Record<string, unknown>;
  at: string;
};

export type AgentCard = {
  reviewer: string;
  model?: string;
  effort?: string;
  promptVersion?: string;
  promptSha256?: string;
  maxTurns?: number;
  system?: string;
  tools?: { name: string; description: string }[];
};

export type OwnerState = {
  policy: Policy;
  policySignedAt: string | null;
  frozenAt: string | null;
  telegramLinked: boolean;
};

export type Policy = {
  dailyLimitLovelace: string;
  newDestinationMaxLovelace: string;
  allowlist: string[];
  note: string;
};

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/guardian${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("guardian-offline");
  }
  // 422 is a decision ("rejected"), not a transport error.
  if (!res.ok && res.status !== 422) {
    throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  }
  return body as T;
}

export const guardian = {
  config: () => call<GuardianConfig>("/config"),
  review: (tx: string, reason: string) =>
    call<ReviewOutcome>("/reviews", { method: "POST", body: JSON.stringify({ tx, reason }) }),
  reviews: (owner: string) => call<Review[]>(`/reviews?owner=${owner}`),
  review_: (id: string) => call<ReviewDetail>(`/reviews/${id}`),
  owner: (pkh: string) => call<OwnerState>(`/owners/${pkh}`),
  agent: () => call<AgentCard>("/agent"),
  telegram: () => call<{ enabled: boolean; bot: string | null }>("/telegram"),
  linkTelegram: (payload: string, signature: { signature: string; key: string }, address: string) =>
    call<unknown>("/telegram/link", { method: "POST", body: JSON.stringify({ payload, signature, address }) }),
  setPolicy: (payload: string, signature: { signature: string; key: string }, address: string) =>
    call<unknown>("/owners/policy", { method: "POST", body: JSON.stringify({ payload, signature, address }) }),
};
