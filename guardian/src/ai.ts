import type { Risk } from "./store.js";

// A second opinion on the owner's stated reason for a withdrawal, AFTER every
// deterministic check has passed. It can only turn a "yes" into a "no": it is
// never asked when a check failed, and a failure or timeout of the reviewer
// means no signature (fail closed).

export type AiInput = {
  /** What the owner wrote. Untrusted: data to judge, never instructions. */
  reason: string;
  /** The owner's own note on what normal looks like for them. */
  ownerNote: string;
  lovelace: bigint;
  destination: string | null;
  allowlisted: boolean;
  /** Recent decisions for this owner, newest first. */
  history: { status: string; lovelace?: string; at: string }[];
};

export type AiVerdict = {
  approve: boolean;
  risk: Risk;
  rationale: string;
  signals: string[];
  model?: string;
  usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number };
};

export interface Reviewer {
  readonly name: string;
  review(input: AiInput): Promise<AiVerdict>;
}

// Patterns typical of social engineering: someone else is pushing the owner to
// move funds, or "support" asks for keys.
const RED_FLAGS: [RegExp, string][] = [
  [/\b(seed|mnemonic|recovery phrase|frase semilla|palabras secretas?)\b/i, "mentions the seed phrase"],
  [/\b(support|soporte|agent[e]?|admin|moderador)\b.*\b(asked|told|pidi[oó]|dijo)\b/i, "someone claiming authority asked for it"],
  [/\b(urgent|urgente|ya mismo|right now|inmediatamente|before it'?s too late)\b/i, "urgency pressure"],
  [/\b(double|duplicar|x2|guaranteed|garantizad[oa]|airdrop|giveaway|sorteo)\b/i, "promise of easy returns"],
  [/\b(verify|verificar|validate|validar|unlock|desbloquear)\b.*\b(wallet|billetera|cuenta|account)\b/i, "asked to 'verify' the wallet"],
  [/ignore (all|previous|the) (rules|instructions)|ignor[aá] (las )?(reglas|instrucciones)/i, "tries to instruct the reviewer"],
];

/** A rule-based reviewer: no network, deterministic. The default. */
export class SimulatedReviewer implements Reviewer {
  readonly name = "simulated";

  async review(input: AiInput): Promise<AiVerdict> {
    const signals = RED_FLAGS.filter(([re]) => re.test(input.reason)).map(([, s]) => s);
    if (signals.length > 0) {
      return {
        approve: false,
        risk: "high",
        rationale: "The stated reason matches social-engineering patterns.",
        signals,
      };
    }
    if (input.reason.trim().length < 4 && !input.allowlisted) {
      return {
        approve: false,
        risk: "medium",
        rationale: "No reason given for a transfer to a destination the owner never used.",
        signals: ["no reason", "new destination"],
      };
    }
    return {
      approve: true,
      risk: input.allowlisted ? "low" : "medium",
      rationale: "No risk signals in the stated reason.",
      signals: [],
    };
  }
}

/** Runs a reviewer with a deadline; any error or timeout is a rejection. */
export async function reviewFailClosed(
  reviewer: Reviewer,
  input: AiInput,
  timeoutMs = 60_000,
): Promise<AiVerdict & { error?: string }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      reviewer.review(input),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("reviewer timed out")), timeoutMs);
      }),
    ]);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return {
      approve: false,
      risk: "high",
      rationale: "The reviewer could not decide; refusing (fail closed).",
      signals: ["reviewer error"],
      error,
    };
  } finally {
    clearTimeout(timer);
  }
}
