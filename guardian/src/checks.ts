import type { OwnerPolicy } from "./store.js";

// Deterministic checks the guardian runs on a withdrawal BEFORE it signs.
// They work on a plain view of the decoded transaction (see ./view.ts), so
// they can be tested without a chain. Every check produces a result that goes
// into the trace; one failure is enough to refuse the signature.

/** An output of the transaction, reduced to what the checks need. */
export type OutputView = {
  address: string;
  /** Payment key hash of the address, or null for a script address. */
  paymentKey: string | null;
  lovelace: bigint;
  /** Units of the non-ADA assets it holds. */
  assets: string[];
};

/** The decoded transaction, as the guardian sees it. */
export type TxView = {
  txHash: string;
  networkId: 0 | 1;
  /** Inputs spent, resolved against the chain (never taken from the request). */
  inputs: {
    ref: string;
    address: string;
    paymentKey: string | null;
    lovelace: bigint;
    datumCbor?: string;
  }[];
  referenceInputs: { ref: string; address: string; units: string[] }[];
  outputs: OutputView[];
  /** required_signers of the body. */
  requiredSigners: string[];
  /** Keys whose vkey witness in the request verifies against the body. */
  signedBy: string[];
  fee: bigint;
  hasMint: boolean;
  hasCertificates: boolean;
  hasWithdrawals: boolean;
  hasGovernance: boolean;
};

/** What the guardian knows independently of the request. */
export type Context = {
  networkId: 0 | 1;
  vaultAddress: string;
  settingsUnit: string;
  guardianPkh: string;
  paused: boolean;
  /** Decodes a vault datum; throws if it is not one. */
  decodeVault: (cbor: string) => { owner: string; unlockAt: number; escapeAt: number };
  maxFeeLovelace: bigint;
};

export type CheckResult = {
  step: string;
  ok: boolean;
  detail: Record<string, unknown>;
};

/** Facts the structural checks established, for the policy checks. */
export type Withdrawal = {
  vaultRef: string;
  owner: string;
  vaultLovelace: bigint;
  /** The one address outside the owner's keys receiving funds, if any. */
  destination: string | null;
  /** Lovelace leaving the owner's control. */
  lovelaceOut: bigint;
};

/**
 * Structural checks: is this exactly a guardian-path withdrawal of one vault,
 * signed by its owner, with no side effects? Returns the results in order and,
 * if all passed, the facts the policy checks need.
 */
export function structuralChecks(
  tx: TxView,
  ctx: Context,
): { results: CheckResult[]; withdrawal?: Withdrawal } {
  const results: CheckResult[] = [];
  const check = (step: string, ok: boolean, detail: Record<string, unknown> = {}) => {
    results.push({ step, ok, detail });
    return ok;
  };

  if (!check("network", tx.networkId === ctx.networkId, { tx: tx.networkId, expected: ctx.networkId })) {
    return { results };
  }

  // Exactly one input from the vault address; every other input is the owner's.
  const vaultInputs = tx.inputs.filter((i) => i.address === ctx.vaultAddress);
  if (!check("single_vault_input", vaultInputs.length === 1, { vaultInputs: vaultInputs.length })) {
    return { results };
  }
  const vaultInput = vaultInputs[0]!;
  let datum: { owner: string; unlockAt: number; escapeAt: number };
  try {
    datum = ctx.decodeVault(vaultInput.datumCbor ?? "");
  } catch {
    check("vault_datum", false, { ref: vaultInput.ref });
    return { results };
  }
  check("vault_datum", true, { ref: vaultInput.ref, owner: datum.owner, unlockAt: datum.unlockAt });
  const owner = datum.owner;

  check("settings_reference", tx.referenceInputs.some((r) => r.units.includes(ctx.settingsUnit)), {});
  check("not_paused", !ctx.paused, { paused: ctx.paused });

  // The owner's signature on THIS body is the request's authentication: nobody
  // else can ask the guardian to co-sign a withdrawal of this vault.
  check("owner_signed", tx.signedBy.includes(owner), { owner });

  // Exactly the owner and the guardian must sign — no third key smuggled in.
  const signers = [...new Set(tx.requiredSigners)].sort();
  const expected = [owner, ctx.guardianPkh].sort();
  check(
    "required_signers",
    signers.length === 2 && signers[0] === expected[0] && signers[1] === expected[1],
    { requiredSigners: signers },
  );

  check(
    "no_side_effects",
    !tx.hasMint && !tx.hasCertificates && !tx.hasWithdrawals && !tx.hasGovernance,
    { mint: tx.hasMint, certificates: tx.hasCertificates, withdrawals: tx.hasWithdrawals, governance: tx.hasGovernance },
  );

  // Other inputs (fees, collateral) must be the owner's own, so the guardian
  // never helps spend someone else's funds.
  const foreign = tx.inputs.filter((i) => i !== vaultInput && i.paymentKey !== owner);
  check("inputs", foreign.length === 0, { foreign: foreign.map((i) => i.ref) });

  // Outputs: to the owner's own key, or to ONE external destination. No
  // output back to the vault address or any other script.
  const external = tx.outputs.filter((o) => o.paymentKey !== owner);
  const destinations = [...new Set(external.map((o) => o.address))];
  const toScript = external.some((o) => o.paymentKey === null);
  const lovelaceOut = external.reduce((s, o) => s + o.lovelace, 0n);
  check("outputs", destinations.length <= 1 && !toScript, {
    destinations,
    lovelaceOut: lovelaceOut.toString(),
  });

  check("fee", tx.fee <= ctx.maxFeeLovelace, { fee: tx.fee.toString(), max: ctx.maxFeeLovelace.toString() });

  if (results.some((r) => !r.ok)) return { results };
  return {
    results,
    withdrawal: {
      vaultRef: vaultInput.ref,
      owner,
      vaultLovelace: vaultInput.lovelace,
      destination: destinations[0] ?? null,
      lovelaceOut,
    },
  };
}

/** Policy checks: the owner's own limits. */
export function policyChecks(
  w: Withdrawal,
  policy: OwnerPolicy,
  spentLast24h: bigint,
): CheckResult[] {
  const results: CheckResult[] = [];
  const daily = BigInt(policy.dailyLimitLovelace);
  results.push({
    step: "daily_limit",
    ok: spentLast24h + w.lovelaceOut <= daily,
    detail: {
      spentLast24h: spentLast24h.toString(),
      thisWithdrawal: w.lovelaceOut.toString(),
      limit: daily.toString(),
    },
  });
  if (w.destination !== null) {
    const known = policy.allowlist.includes(w.destination);
    const max = BigInt(policy.newDestinationMaxLovelace);
    results.push({
      step: "destination",
      ok: known || w.lovelaceOut <= max,
      detail: { destination: w.destination, allowlisted: known, newDestinationMax: max.toString() },
    });
  }
  return results;
}
