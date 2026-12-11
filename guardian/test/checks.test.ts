import { describe, expect, it } from "vitest";

import { policyChecks, structuralChecks } from "../src/checks.js";
import { DEFAULT_POLICY } from "../src/store.js";
import { ADA, ctx, DEST, GUARDIAN, goodTx, MALLORY, OWNER, VAULT_ADDR } from "./fixtures.js";

const failedStep = (tx = goodTx(), c = ctx()) =>
  structuralChecks(tx, c).results.find((r) => !r.ok)?.step;

describe("structural checks", () => {
  it("accept a well-formed withdrawal", () => {
    const { results, withdrawal } = structuralChecks(goodTx(), ctx());
    expect(results.every((r) => r.ok)).toBe(true);
    expect(withdrawal).toMatchObject({ owner: OWNER, destination: DEST, lovelaceOut: 50n * ADA });
  });

  it("refuse a request not signed by the vault owner (forged request)", () => {
    expect(failedStep(goodTx({ signedBy: [MALLORY] }))).toBe("owner_signed");
  });

  it("refuse a third required signer smuggled in", () => {
    expect(failedStep(goodTx({ requiredSigners: [OWNER, GUARDIAN, MALLORY] }))).toBe("required_signers");
  });

  it("refuse spending two vaults in one transaction", () => {
    const tx = goodTx();
    tx.inputs.push({ ...tx.inputs[0]!, ref: "v#1" });
    expect(failedStep(tx)).toBe("single_vault_input");
  });

  it("refuse an input that is not a vault datum", () => {
    const tx = goodTx();
    tx.inputs[0] = { ...tx.inputs[0]!, datumCbor: "junk" };
    expect(failedStep(tx)).toBe("vault_datum");
  });

  it("refuse when someone else's UTxO pays the fee", () => {
    const tx = goodTx();
    tx.inputs.push({ ref: "m#0", address: "addr_test1qmallory", paymentKey: MALLORY, lovelace: 5n * ADA });
    expect(failedStep(tx)).toBe("inputs");
  });

  it.each([
    ["minting", { hasMint: true }],
    ["certificates (stake delegation)", { hasCertificates: true }],
    ["reward withdrawals", { hasWithdrawals: true }],
    ["governance actions", { hasGovernance: true }],
  ])("refuse side effects: %s", (_name, over) => {
    expect(failedStep(goodTx(over))).toBe("no_side_effects");
  });

  it("refuse funds split across two external destinations", () => {
    const tx = goodTx();
    tx.outputs.push({ address: "addr_test1qother", paymentKey: MALLORY, lovelace: ADA, assets: [] });
    expect(failedStep(tx)).toBe("outputs");
  });

  it("refuse sending funds back into a script", () => {
    const tx = goodTx();
    tx.outputs[0] = { address: VAULT_ADDR, paymentKey: null, lovelace: 50n * ADA, assets: [] };
    expect(failedStep(tx)).toBe("outputs");
  });

  it("refuse a fee far above normal", () => {
    expect(failedStep(goodTx({ fee: 10n * ADA }))).toBe("fee");
  });

  it("refuse while the protocol is paused", () => {
    expect(failedStep(goodTx(), ctx({ paused: true }))).toBe("not_paused");
  });

  it("refuse a transaction for another network", () => {
    expect(failedStep(goodTx({ networkId: 1 }))).toBe("network");
  });

  it("refuse without the Settings reference input", () => {
    expect(failedStep(goodTx({ referenceInputs: [] }))).toBe("settings_reference");
  });
});

describe("policy checks", () => {
  const w = { vaultRef: "v#0", owner: OWNER, vaultLovelace: 50n * ADA, destination: DEST, lovelaceOut: 50n * ADA };

  it("pass within limits", () => {
    expect(policyChecks(w, DEFAULT_POLICY, 0n).every((r) => r.ok)).toBe(true);
  });

  it("enforce the daily limit across withdrawals", () => {
    const r = policyChecks(w, DEFAULT_POLICY, 960n * ADA);
    expect(r.find((x) => !x.ok)?.step).toBe("daily_limit");
  });

  it("cap amounts to destinations not in the allowlist", () => {
    const big = { ...w, lovelaceOut: 500n * ADA };
    expect(policyChecks(big, DEFAULT_POLICY, 0n).find((x) => !x.ok)?.step).toBe("destination");
    const trusted = { ...DEFAULT_POLICY, allowlist: [DEST] };
    expect(policyChecks(big, trusted, 0n).every((x) => x.ok)).toBe(true);
  });
});
