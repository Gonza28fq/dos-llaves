import type { Context, TxView } from "../src/checks.js";

export const OWNER = "aa".repeat(28);
export const GUARDIAN = "bb".repeat(28);
export const MALLORY = "cc".repeat(28);
export const VAULT_ADDR = "addr_test1wvault";
export const DEST = "addr_test1qdestination";
export const OWNER_ADDR = "addr_test1qowner";
export const SETTINGS_UNIT = "11".repeat(28) + "73657474696e6773";

export const ADA = 1_000_000n;

export function ctx(over: Partial<Context> = {}): Context {
  return {
    networkId: 0,
    vaultAddress: VAULT_ADDR,
    settingsUnit: SETTINGS_UNIT,
    guardianPkh: GUARDIAN,
    paused: false,
    decodeVault: (cbor) => {
      if (cbor !== "vault-datum") throw new Error("Not a VaultDatum");
      return { owner: OWNER, unlockAt: 0, escapeAt: 1 };
    },
    maxFeeLovelace: 3n * ADA,
    ...over,
  };
}

/** A well-formed guardian-path withdrawal of 50 ADA to DEST. */
export function goodTx(over: Partial<TxView> = {}): TxView {
  return {
    txHash: "ab".repeat(32),
    networkId: 0,
    inputs: [
      { ref: "v#0", address: VAULT_ADDR, paymentKey: null, lovelace: 50n * ADA, datumCbor: "vault-datum" },
      { ref: "w#1", address: OWNER_ADDR, paymentKey: OWNER, lovelace: 10n * ADA },
    ],
    referenceInputs: [{ ref: "s#0", address: "addr_test1wsettings", units: [SETTINGS_UNIT] }],
    outputs: [
      { address: DEST, paymentKey: "dd".repeat(28), lovelace: 50n * ADA, assets: [] },
      { address: OWNER_ADDR, paymentKey: OWNER, lovelace: 9_800_000n, assets: [] },
    ],
    requiredSigners: [OWNER, GUARDIAN],
    signedBy: [OWNER],
    fee: 200_000n,
    hasMint: false,
    hasCertificates: false,
    hasWithdrawals: false,
    hasGovernance: false,
    ...over,
  };
}
