import type { Withdrawal } from "./checks.js";
import type { OwnerPolicy, Review, Store } from "./store.js";

// The tools the AI reviewer may call while it decides one withdrawal.
//
// Security properties, by construction:
// - Read-only. No tool signs, submits, changes a policy or writes anything.
// - Scoped. Every tool answers about THIS review's owner and destination only;
//   none takes an owner or address as input, so text injected into the stated
//   reason cannot steer the model into reading another owner's data.
// - Bounded. Inputs are validated here (the model's input is data too) and
//   outputs are small, so a tool cannot flood the model's context.
// Every call and its result are recorded in ai_steps and in the review trace.

export type ToolSpec = {
  name: string;
  description: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: false;
  };
};

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: "owner_history",
    description:
      "The owner's previous withdrawal requests to this guardian, newest first: status, amount in ADA, destination, the reason they gave, who decided and when. Use it to compare this request with the owner's normal behaviour and to spot bursts of requests after refusals.",
    input_schema: {
      type: "object",
      // No minimum/maximum: strict tool schemas reject numeric bounds, so the range is enforced in run().
      properties: { limit: { type: "integer", description: "How many requests, from 1 to 20." } },
      required: ["limit"],
      additionalProperties: false,
    },
  },
  {
    name: "destination_profile",
    description:
      "Facts about this withdrawal's destination address: whether the owner allowlisted it, how many times this owner sent funds there before through the guardian, and its on-chain footprint right now (number of UTxOs and ADA held). A fresh, empty address that the owner never used is typical of scams.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: "owner_policy",
    description:
      "The owner's signed policy as it applies to this request: daily limit and how much of it is used in the last 24 h, the maximum to a new destination, how many trusted destinations they have, and their own note describing what normal looks like for them.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
];

export type ToolContext = {
  store: Store;
  reviewId: string;
  withdrawal: Withdrawal;
  policy: OwnerPolicy;
  spentLast24h: bigint;
  /** On-chain footprint of an address (through the traced provider). */
  addressActivity: (address: string) => Promise<{ utxos: number; lovelace: bigint }>;
};

export type Toolbox = {
  specs: ToolSpec[];
  run(name: string, input: unknown): Promise<unknown>;
};

const ada = (lovelace: bigint | undefined) =>
  lovelace === undefined ? null : Number(lovelace / 1000n) / 1000;

function short(address: string | undefined) {
  return address ? `${address.slice(0, 18)}…${address.slice(-6)}` : null;
}

export function makeToolbox(ctx: ToolContext): Toolbox {
  const { store, withdrawal: w, policy } = ctx;
  const others = async (limit: number): Promise<Review[]> =>
    (await store.listReviews(w.owner, limit + 1)).filter((r) => r.id !== ctx.reviewId).slice(0, limit);

  const tools: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = {
    async owner_history(input) {
      const asked = Number(input.limit);
      if (!Number.isInteger(asked)) throw new Error("limit must be an integer from 1 to 20");
      const limit = Math.min(20, Math.max(1, asked));
      const history = await others(limit);
      return {
        count: history.length,
        requests: history.map((r) => ({
          status: r.status,
          ada: ada(r.lovelace),
          destination: short(r.destination),
          sameDestinationAsNow: r.destination !== undefined && r.destination === w.destination,
          // Earlier reasons are as untrusted as the current one.
          reason: (r.reason ?? "").slice(0, 200),
          decidedBy: r.decidedBy ?? null,
          at: r.createdAt.toISOString(),
        })),
      };
    },

    async destination_profile() {
      if (w.destination === null) return { destination: null, note: "All funds go back to the owner's own keys." };
      const past = (await store.listReviews(w.owner, 200)).filter(
        (r) => r.id !== ctx.reviewId && r.destination === w.destination,
      );
      const onChain = await ctx.addressActivity(w.destination);
      return {
        destination: w.destination,
        allowlisted: policy.allowlist.includes(w.destination),
        previousSubmittedByThisOwner: past.filter((r) => r.status === "submitted").length,
        previousRefusedForThisOwner: past.filter((r) => r.status === "rejected").length,
        onChain: { utxos: onChain.utxos, ada: ada(onChain.lovelace) },
      };
    },

    async owner_policy() {
      return {
        dailyLimitAda: ada(BigInt(policy.dailyLimitLovelace)),
        usedLast24hAda: ada(ctx.spentLast24h),
        newDestinationMaxAda: ada(BigInt(policy.newDestinationMaxLovelace)),
        trustedDestinations: policy.allowlist.length,
        ownerNote: policy.note.slice(0, 1000),
      };
    },
  };

  return {
    specs: TOOL_SPECS,
    async run(name, input) {
      const tool = tools[name];
      if (!tool) throw new Error(`Unknown tool ${name}`);
      const args = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
      return tool(args);
    },
  };
}
