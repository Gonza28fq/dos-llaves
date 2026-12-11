import { MeshWallet, deserializeAddress } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { setPolicy } from "../src/policy.js";
import { DEFAULT_POLICY, MemoryStore } from "../src/store.js";

// The owner changes the guardian's limits with a CIP-8 signature from their
// wallet — the same key that owns the vaults. These tests sign for real.

async function wallet() {
  const words = MeshWallet.brew() as string[];
  const w = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
  await w.init();
  const address = await w.getChangeAddress();
  return { w, address, pkh: deserializeAddress(address).pubKeyHash };
}

const hex = (s: string) => Buffer.from(s, "utf-8").toString("hex");

async function signedRequest(signer: Awaited<ReturnType<typeof wallet>>, owner: string, signedAt: Date, policy = DEFAULT_POLICY) {
  const payload = hex(JSON.stringify({ action: "dos-llaves/set-policy", owner, policy, signedAt: signedAt.toISOString() }));
  const signature = await signer.w.signData(payload, signer.address);
  return { payload, signature, address: signer.address };
}

describe("owner policy (CIP-8)", () => {
  it("accepts a policy signed by the owner's key", async () => {
    const alice = await wallet();
    const store = new MemoryStore();
    const policy = { ...DEFAULT_POLICY, dailyLimitLovelace: "200000000", note: "I only pay rent." };
    const r = await setPolicy(await signedRequest(alice, alice.pkh, new Date(), policy), store);
    expect(r.ok).toBe(true);
    expect((await store.getOwner(alice.pkh))?.policy.note).toBe("I only pay rent.");
  }, 30_000);

  it("refuses a policy for someone else's vaults", async () => {
    const alice = await wallet();
    const mallory = await wallet();
    const r = await setPolicy(await signedRequest(mallory, alice.pkh, new Date()), new MemoryStore());
    expect(r).toMatchObject({ ok: false });
  }, 30_000);

  it("refuses a replayed (older) signed policy", async () => {
    const alice = await wallet();
    const store = new MemoryStore();
    const t = Date.now();
    const old = await signedRequest(alice, alice.pkh, new Date(t - 60_000));
    const fresh = await signedRequest(alice, alice.pkh, new Date(t));
    expect((await setPolicy(fresh, store)).ok).toBe(true);
    expect(await setPolicy(old, store)).toMatchObject({ ok: false, error: expect.stringMatching(/Replay/) });
  }, 30_000);

  it("refuses a tampered payload", async () => {
    const alice = await wallet();
    const req = await signedRequest(alice, alice.pkh, new Date());
    const tampered = { ...req, payload: req.payload.replace(hex('"note":""'), hex('"note":"x"')) };
    expect(await setPolicy(tampered, new MemoryStore())).toMatchObject({ ok: false });
  }, 30_000);
});
