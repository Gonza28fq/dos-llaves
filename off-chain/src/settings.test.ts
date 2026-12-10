import { mConStr0, serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  decodeSettings,
  protocolSettingsData,
  type SettingsDeployment,
  settingsRefFor,
} from "./settings.js";

// Offline: Settings script derivation and datum encoding are pure.
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    outputIndex: 0,
  },
  authKeyHash: "00000000000000000000000000000000000000000000000000000000",
  applyDelay: 0,
};

const G1 = "bb000000000000000000000000000000000000000000000000000002";
const G2 = "cc000000000000000000000000000000000000000000000000000003";

const encode = (current: ReturnType<typeof protocolSettingsData>, next = null as never, nextApply = null as number | null) =>
  serializeData(settingsDatumToData({ current, next, nextApply }), "Mesh");

describe("Settings (guardian + pause)", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(settingsRefFor(DEPLOYMENT, 0).policyId);
  });

  it.each([true, false])("round-trips paused = %s and a guardian rotation", (paused) => {
    const cbor = serializeData(
      settingsDatumToData({
        current: protocolSettingsData({ guardian: G1, paused }),
        next: protocolSettingsData({ guardian: G2, paused: !paused }),
        nextApply: 1_700_000_000_000,
      }),
      "Mesh",
    );
    expect(decodeSettings(cbor).state).toEqual({
      guardian: G1,
      paused,
      pending: { guardian: G2, paused: !paused, applyAfter: 1_700_000_000_000 },
    });
  });

  it("decodes a datum with no pending proposal", () => {
    const cbor = encode(protocolSettingsData({ guardian: G1, paused: false }));
    expect(decodeSettings(cbor).state).toEqual({ guardian: G1, paused: false, pending: null });
  });

  it("rejects a value that is not a ProtocolSettings record", () => {
    expect(() => decodeSettings(encode(mConStr0([5]) as never))).toThrow(
      /not a ProtocolSettings record/,
    );
  });

  it("refuses a guardian that is not a key hash", () => {
    expect(() => protocolSettingsData({ guardian: "abcd", paused: false })).toThrow(/key hash/);
  });
});
