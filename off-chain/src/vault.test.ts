import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  decodeVaultDatum,
  guardianFromSettingsUtxo,
  hasBundledBlueprint,
  vaultDatumData,
  vaultScript,
} from "./contract.js";
import { protocolSettingsData, settingsRefFor } from "./settings.js";
import { settingsDatumToData } from "@contracts-library/meshjs";

// Offline: datum encoding and script parameterisation are pure. The script
// tests run once the on-chain component has been built (blueprint bundled).
const OWNER = "aa000000000000000000000000000000000000000000000000000001";
const GUARDIAN = "bb000000000000000000000000000000000000000000000000000002";

const deployment = (outputIndex: number) => ({
  seedUtxo: { txHash: "00".repeat(32), outputIndex },
  authKeyHash: "00".repeat(28),
  applyDelay: 0,
});

describe("Vault datum", () => {
  it("round-trips through Plutus data", () => {
    const d = { owner: OWNER, unlockAt: 1_700_000_000_000, escapeAt: 1_700_086_400_000 };
    expect(decodeVaultDatum(serializeData(vaultDatumData(d), "Mesh"))).toEqual(d);
  });

  it("rejects data that is not a VaultDatum", () => {
    const junk = serializeData({ alternative: 0, fields: ["abcd", 1, 2] }, "Mesh");
    expect(() => decodeVaultDatum(junk)).toThrow(/Not a VaultDatum/);
  });

  it("reads the guardian out of a Settings UTxO", () => {
    const plutusData = serializeData(
      settingsDatumToData({
        current: protocolSettingsData({ guardian: GUARDIAN, paused: false }),
        next: null,
        nextApply: null,
      }),
      "Mesh",
    );
    const utxo = { input: { txHash: "", outputIndex: 0 }, output: { address: "", amount: [], plutusData } };
    expect(guardianFromSettingsUtxo(utxo)).toBe(GUARDIAN);
  });
});

(hasBundledBlueprint() ? describe : describe.skip)("Vault script", () => {
  it("is bound to its Settings instance", () => {
    const a = vaultScript(settingsRefFor(deployment(0), 0));
    const b = vaultScript(settingsRefFor(deployment(1), 0));
    expect(a.code).not.toBe(b.code);
    expect(vaultScript(settingsRefFor(deployment(0), 0)).code).toBe(a.code);
  });
});
