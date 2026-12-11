import { type BuiltTx, deserializeAddress, signedKeyHashes } from "@meshsdk/core";

import type { OutputView, TxView } from "./checks.js";

// Turns a transaction decoded by Mesh (`builder.fromCbor`, which resolves every
// input against the chain provider — never against data from the request) into
// the plain view the checks read.

function paymentKey(address: string): string | null {
  try {
    const { pubKeyHash } = deserializeAddress(address);
    return pubKeyHash || null;
  } catch {
    return null;
  }
}

/** True when a body field (array, map or record) holds anything. */
function nonEmpty(x: unknown): boolean {
  if (x === null || x === undefined) return false;
  if (Array.isArray(x)) return x.length > 0;
  if (x instanceof Map) return x.size > 0;
  if (typeof x === "object") return Object.keys(x).length > 0;
  return true;
}

function units(value: Record<string, bigint>): string[] {
  return Object.keys(value).filter((u) => u !== "lovelace" && value[u]! > 0n);
}

/**
 * @param built the transaction as `fromCbor` read it
 * @param requestCbor the bytes the owner sent, with their vkey witnesses
 */
export async function toView(built: BuiltTx, requestCbor: string): Promise<TxView> {
  const body = built.prototype.body;
  const outputs: OutputView[] = built.outputs.map((o) => ({
    address: o.address,
    paymentKey: paymentKey(o.address),
    lovelace: o.value.lovelace,
    assets: units(o.value),
  }));
  return {
    txHash: built.txHash,
    networkId: built.network.networkId,
    inputs: built.inputs.map((u) => ({
      ref: `${u.txHash}#${u.outputIndex}`,
      address: u.address,
      paymentKey: paymentKey(u.address),
      lovelace: u.value.lovelace,
      datumCbor: u.datum?.type === "inline" ? u.datum.data.content : undefined,
    })),
    referenceInputs: built.referenceInputs.map((u) => ({
      ref: `${u.txHash}#${u.outputIndex}`,
      address: u.address,
      units: units(u.value),
    })),
    outputs,
    requiredSigners: body.required_signers ?? [],
    signedBy: await signedKeyHashes(requestCbor),
    fee: built.fee,
    hasMint: nonEmpty(body.mint),
    hasCertificates: nonEmpty(body.certs),
    hasWithdrawals: nonEmpty(body.withdrawals),
    hasGovernance:
      nonEmpty(body.voting_procedures) ||
      nonEmpty(body.voting_proposals) ||
      (body.donation !== undefined && body.donation !== null && body.donation !== "0"),
  };
}
