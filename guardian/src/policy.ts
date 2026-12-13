import { checkSignature, deserializeAddress } from "@meshsdk/core";
import { z } from "zod";

import type { Owner, OwnerPolicy, Store } from "./store.js";

// Owners change their policy with a CIP-8 signature (wallet.signData) over the
// exact JSON below. No accounts, no passwords: the key that owns the vaults is
// the only key that can relax the guardian's limits for them.

const lovelace = z.string().regex(/^\d{1,16}$/);

export const PolicySchema = z.object({
  dailyLimitLovelace: lovelace,
  newDestinationMaxLovelace: lovelace,
  allowlist: z.array(z.string().regex(/^addr(_test)?1[0-9a-z]{20,200}$/)).max(50),
  note: z.string().max(1000),
});

/** The message the owner signs. */
export const PolicyMessageSchema = z.object({
  action: z.literal("dos-llaves/set-policy"),
  owner: z.string().regex(/^[0-9a-f]{56}$/),
  policy: PolicySchema,
  /** ISO time; must be recent and newer than the last accepted one. */
  signedAt: z.string().datetime(),
});

export type PolicyMessage = z.infer<typeof PolicyMessageSchema>;

export const PolicyRequestSchema = z.object({
  /** The signed message, hex of its UTF-8 bytes (what CIP-30 signData takes). */
  payload: z.string().regex(/^[0-9a-f]+$/).max(8000),
  signature: z.object({ signature: z.string().regex(/^[0-9a-f]+$/), key: z.string().regex(/^[0-9a-f]+$/) }),
  address: z.string().max(200),
});

const MAX_AGE_MS = 5 * 60_000;

/**
 * Verify a CIP-8 signed JSON message: it parses with `schema`, the signing
 * address belongs to `message.owner`, the signature verifies, and `signedAt`
 * is within five minutes of now. Shared by policy updates and Telegram linking.
 */
export async function verifySignedMessage<T extends { owner: string; signedAt: string }>(
  req: z.infer<typeof PolicyRequestSchema>,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  now: Date,
): Promise<{ ok: true; message: T; signedAt: Date } | { ok: false; error: string }> {
  let message: T;
  try {
    message = schema.parse(JSON.parse(Buffer.from(req.payload, "hex").toString("utf-8")));
  } catch {
    return { ok: false, error: "The signed message is not valid for this action." };
  }
  let pkh: string | undefined;
  try {
    pkh = deserializeAddress(req.address).pubKeyHash;
  } catch {
    return { ok: false, error: "Invalid address." };
  }
  if (pkh !== message.owner) return { ok: false, error: "The address does not belong to the owner." };
  if (!(await checkSignature(req.payload, req.signature, req.address))) {
    return { ok: false, error: "Signature does not verify." };
  }
  const signedAt = new Date(message.signedAt);
  if (Math.abs(now.getTime() - signedAt.getTime()) > MAX_AGE_MS) {
    return { ok: false, error: "The signed message is too old (or from the future)." };
  }
  return { ok: true, message, signedAt };
}

export async function setPolicy(
  req: z.infer<typeof PolicyRequestSchema>,
  store: Store,
  now = new Date(),
): Promise<{ ok: true; owner: Owner } | { ok: false; error: string }> {
  const verified = await verifySignedMessage(req, PolicyMessageSchema, now);
  if (!verified.ok) return verified;
  const { message, signedAt } = verified;
  const current = await store.getOwner(message.owner);
  if (current && signedAt <= current.policySignedAt) {
    return { ok: false, error: "Replay: a newer policy is already in place." };
  }
  // A freshly signed policy also lifts a freeze set from Telegram: only the
  // wallet key can undo what the panic button did.
  const owner: Owner = { pkh: message.owner, policy: message.policy as OwnerPolicy, policySignedAt: signedAt, frozenAt: null };
  await store.saveOwner(owner);
  return { ok: true, owner };
}
