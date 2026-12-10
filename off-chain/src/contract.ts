import {
  applyParamsToScript,
  type BuiltTx,
  deserializeAddress,
  deserializeDatum,
  guard,
  type IFetcher,
  type ISubmitter,
  mConStr0,
  mConStr1,
  type NetworkInput,
  output,
  referenceInput,
  spend,
  TxBuilder,
  type TxPart,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Framework-agnostic bindings for the Dos Llaves vault (see ../../spec/vault.md).
// No Node-only dependencies: safe to import from a browser frontend or from the
// guardian service. The blueprint is bundled at build time from
// ../blueprint/plutus.json (scripts/bundle-blueprint.mjs).
//
// One vault = one UTxO at the vault address with an inline VaultDatum. It is
// spent either
//   • WithGuardian: owner + guardian sign, Settings read as a reference input,
//     protocol not paused, after unlock_at; or
//   • Escape: owner alone, after escape_at; Settings is not read.

export const LANGUAGE_VERSION = "V3" as const;

export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** The settings NFT (policy id + hex token name) and the address holding it. */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

/** The decoded inline datum of a vault UTxO. Times are POSIX ms. */
export type VaultDatum = {
  owner: string;
  unlockAt: number;
  escapeAt: number;
};

/** A vault on chain: its UTxO and decoded datum. */
export type Vault = {
  utxo: UTxO;
  datum: VaultDatum;
  lovelace: bigint;
};

export type WithdrawPath = "guardian" | "escape";

/** Reads chain state and submits. Every Mesh provider is both. */
export type VaultProvider = IFetcher & ISubmitter;

export function findValidator(blueprint: Blueprint, suffix: string): string {
  const v = blueprint.validators.find(
    (x) => x.title === suffix || x.title.endsWith(`.${suffix}`),
  );
  if (!v) {
    const known = blueprint.validators.map((x) => x.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return v.compiledCode;
}

export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** Compiled code of the (unparameterised) vault validator. */
export function vaultValidatorCode(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint bundled. Build on-chain first (`just build` at the project root).",
    );
  }
  return findValidator(bundledBlueprint, "vault.spend");
}

/** The vault script bound to one Settings instance. */
export function vaultScript(settings: SettingsRef) {
  return {
    code: applyParamsToScript(vaultValidatorCode(), [settings.policyId, settings.tokenName]),
    version: LANGUAGE_VERSION,
  };
}

/** VaultDatum as Plutus data: Constr 0 [owner, unlock_at, escape_at]. */
export function vaultDatumData(d: VaultDatum) {
  return mConStr0([d.owner, d.unlockAt, d.escapeAt]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

/** Decode a vault's inline datum (CBOR hex). Throws if it is not a VaultDatum. */
export function decodeVaultDatum(cbor: string): VaultDatum {
  const json = deserializeDatum<PlutusJson>(cbor);
  const [owner, unlock, escape] = json.fields ?? [];
  if (
    Number(json.constructor) !== 0 ||
    typeof owner?.bytes !== "string" ||
    owner.bytes.length !== 56 ||
    unlock?.int === undefined ||
    escape?.int === undefined
  ) {
    throw new Error("Not a VaultDatum");
  }
  return { owner: owner.bytes, unlockAt: Number(unlock.int), escapeAt: Number(escape.int) };
}

/** The payment key hash of a base/enterprise address. */
export function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("Address has no payment key");
  return pubKeyHash;
}

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

function lovelaceOf(utxo: UTxO): bigint {
  const a = utxo.output.amount.find((x) => x.unit === "lovelace");
  return BigInt(a?.quantity ?? "0");
}

export type VaultContractInput = {
  provider: VaultProvider;
  /** "preview" | "preprod" | "mainnet" or a devnet's customNetwork(...). */
  network: NetworkInput;
  /** The wallet that pays fees and gets the change (the owner, in the frontend). */
  wallet: TxWallet;
  /** The Settings instance that names the guardian and can pause it. */
  settings: SettingsRef;
};

export class VaultContract {
  readonly settings: SettingsRef;
  readonly address: string;
  private readonly provider: VaultProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;
  private readonly script: ReturnType<typeof vaultScript>;

  constructor(input: VaultContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.script = vaultScript(input.settings);
    this.address = this.builder.scriptAddress(this.script);
  }

  /** Lock `lovelace` in a new vault owned by `owner` (a payment key hash). */
  deposit = async (params: VaultDatum & { lovelace: bigint }): Promise<BuiltTx> => {
    if (params.escapeAt < params.unlockAt) {
      throw new Error("escapeAt must not be before unlockAt");
    }
    return this.builder.build(
      [
        output({
          address: this.address,
          value: { lovelace: params.lovelace },
          datum: { type: "inline", data: vaultDatumData(params) },
          label: "vault",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /** Every vault at the script address, optionally only those of `owner`. */
  listVaults = async (owner?: string): Promise<Vault[]> => {
    const utxos = await this.provider.fetchAddressUTxOs(this.address);
    const vaults: Vault[] = [];
    for (const utxo of utxos) {
      if (!utxo.output.plutusData) continue;
      let datum: VaultDatum;
      try {
        datum = decodeVaultDatum(utxo.output.plutusData);
      } catch {
        continue; // not a vault (someone sent junk to the address)
      }
      if (owner === undefined || datum.owner === owner) {
        vaults.push({ utxo, datum, lovelace: lovelaceOf(utxo) });
      }
    }
    return vaults;
  };

  /** The vault at `txHash#outputIndex`, or undefined if spent / not a vault. */
  getVault = async (txHash: string, outputIndex: number): Promise<Vault | undefined> => {
    const all = await this.listVaults();
    return all.find(
      (v) => v.utxo.input.txHash === txHash && v.utxo.input.outputIndex === outputIndex,
    );
  };

  /**
   * Build a withdrawal of the whole vault to `destination`. Returns the built,
   * UNSIGNED transaction. On the guardian path it needs two signatures: the
   * owner's (`built.sign()` with the wallet) and the guardian's (the guardian
   * service adds it after reviewing the transaction). The escape path only
   * needs the owner's.
   */
  withdraw = async (
    vault: Vault,
    destination: string,
    path: WithdrawPath,
  ): Promise<BuiltTx> => {
    const deadline =
      path === "escape"
        ? Math.max(vault.datum.unlockAt, vault.datum.escapeAt)
        : vault.datum.unlockAt;
    if (deadline >= Date.now()) {
      throw new Error(
        `Vault not open on the ${path} path until ${new Date(deadline + 1).toISOString()}`,
      );
    }

    const parts: TxPart[] = [
      spend.plutus({
        utxo: vault.utxo,
        script: this.script,
        redeemer: { data: path === "guardian" ? mConStr0([]) : mConStr1([]) },
        label: "vault",
      }),
      output({
        address: destination,
        value: { lovelace: vault.lovelace },
        label: "destination",
      }),
      guard.pubKey({ keyHash: vault.datum.owner }),
      // The validator needs the range to start strictly after the deadline.
      validity({ from: deadline + 1 }),
    ];

    if (path === "guardian") {
      const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
      if (settingsUtxo === undefined) {
        throw new Error(`Settings UTxO not found at ${this.settings.address}`);
      }
      const guardian = guardianFromSettingsUtxo(settingsUtxo);
      parts.push(
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        guard.pubKey({ keyHash: guardian }),
      );
    }

    return this.builder.build(parts, { payer: this.wallet });
  };
}

/**
 * The guardian key hash in a Settings UTxO's datum: SettingsDatum.current =
 * ProtocolSettings { params: GuardianParams { guardian, paused } }.
 */
export function guardianFromSettingsUtxo(utxo: UTxO): string {
  const json = deserializeDatum<PlutusJson>(utxo.output.plutusData!);
  const guardian = json.fields?.[0]?.fields?.[0]?.fields?.[0]?.bytes;
  if (typeof guardian !== "string") throw new Error("Settings value has no guardian");
  return guardian;
}
