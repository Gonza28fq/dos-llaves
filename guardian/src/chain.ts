import { existsSync, readFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, type NetworkInput, TxBuilder } from "@meshsdk/core";
import {
  decodeVaultDatum,
  findSettingsUtxo,
  paymentKeyHash,
  vaultScript,
  type SettingsRef,
} from "dos-llaves-off-chain";
import { decodeSettings, settingsRefFor, type SettingsDeployment } from "dos-llaves-off-chain";
import { type ChainProvider, createProvider, resolveNetwork } from "dos-llaves-off-chain/node";

import type { Context, TxView } from "./checks.js";
import type { ChainCall, Store } from "./store.js";
import { toView } from "./view.js";

// Everything the guardian does on chain. Every provider request made while
// handling a review is recorded in the trace (chain_calls): which method, with
// which (public) arguments, whether it worked and how long it took.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
type Network = keyof typeof NETWORK_IDS;

export type GuardianConfig = {
  network: Network;
  networkId: 0 | 1;
  provider: { kind: "yaci"; url: string; adminUrl?: string } | { kind: "blockfrost"; url: string };
  mnemonic: string[];
  deployment: SettingsDeployment;
  databaseUrl?: string;
  ai: "off" | "simulated" | "claude";
  port: number;
  allowedOrigin: string;
  /** Optional: enables the Telegram channel (alerts + /freeze). */
  telegramToken?: string;
  telegramBot?: string;
  /** Interface to listen on: 127.0.0.1 locally, 0.0.0.0 in a container. */
  host: string;
  /** Built frontend to serve from the same origin (production); API then lives under /guardian. */
  staticDir?: string;
  /** Behind a reverse proxy (Railway): take the client IP from X-Forwarded-For. */
  trustProxy: boolean;
  /** GUARDIAN_AI=claude only: Claude reviews per UTC day before the rule-based reviewer takes over (0 = no cap). */
  aiDailyBudget: number;
};

export function loadConfig(): GuardianConfig {
  for (const path of ["../.env", ".env.local", ".env"]) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }
  const env = (k: string) => (process.env[k] ?? "").trim();
  const missing: string[] = [];

  const network = (env("CARDANO_NETWORK") || "preprod") as Network;
  if (!(network in NETWORK_IDS)) missing.push("CARDANO_NETWORK");
  const indexerUrl = env("INDEXER_URL");
  let provider: GuardianConfig["provider"];
  if (indexerUrl) {
    provider = { kind: "yaci", url: indexerUrl, adminUrl: env("YACI_ADMIN_URL") || undefined };
  } else {
    const key = env("DEMETER_API_KEY");
    if (!key) missing.push("DEMETER_API_KEY (or a devnet: INDEXER_URL)");
    provider = {
      kind: "blockfrost",
      url: `https://${key}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`,
    };
  }
  const mnemonic = env("GUARDIAN_MNEMONIC");
  if (!mnemonic) missing.push("GUARDIAN_MNEMONIC");
  const settingsFile = env("SETTINGS_FILE") || "../off-chain/settings.json";
  if (!existsSync(settingsFile)) missing.push(`SETTINGS_FILE (${settingsFile} not found; run settings-init)`);
  const ai = (env("GUARDIAN_AI") || "simulated") as GuardianConfig["ai"];
  if (!["off", "simulated", "claude"].includes(ai)) missing.push("GUARDIAN_AI (off|simulated|claude)");
  if (missing.length > 0) {
    throw new Error(`Missing configuration: ${missing.join(", ")}. See .env.example.`);
  }
  return {
    network,
    networkId: NETWORK_IDS[network],
    provider,
    mnemonic: mnemonic.split(/\s+/),
    deployment: JSON.parse(readFileSync(settingsFile, "utf-8")) as SettingsDeployment,
    databaseUrl: env("DATABASE_URL") || undefined,
    ai,
    port: Number(env("PORT") || "8787"),
    allowedOrigin: env("ALLOWED_ORIGIN") || "http://localhost:5173",
    telegramToken: env("TELEGRAM_BOT_TOKEN") || undefined,
    telegramBot: env("TELEGRAM_BOT_USERNAME").replace(/^@/, "") || undefined,
    host: env("HOST") || "127.0.0.1",
    staticDir: env("STATIC_DIR") || undefined,
    trustProxy: env("TRUST_PROXY") === "1",
    aiDailyBudget: Math.max(0, Number(env("GUARDIAN_AI_DAILY") || "0") || 0),
  };
}

/** Arguments are logged only if they are short public values (addresses, hashes). */
function loggable(args: unknown[]): unknown[] {
  return args.map((a) =>
    typeof a === "string" ? (a.length > 140 ? `${a.slice(0, 16)}…(${a.length / 2} bytes)` : a) : typeof a,
  );
}

/** A provider that records every call it serves into the review's trace. */
export function tracedProvider<P extends object>(
  provider: P,
  record: (c: ChainCall) => Promise<void>,
  reviewId?: string,
): P {
  return new Proxy(provider, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function" || typeof prop !== "string") return value;
      return async (...args: unknown[]) => {
        const at = new Date();
        const started = Date.now();
        try {
          const result = await value.apply(target, args);
          await record({ reviewId, method: prop, args: loggable(args), ok: true, durationMs: Date.now() - started, at });
          return result;
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          await record({ reviewId, method: prop, args: loggable(args), ok: false, error, durationMs: Date.now() - started, at });
          throw err;
        }
      };
    },
  });
}

export class GuardianChain {
  readonly settingsRef: SettingsRef;
  readonly vaultAddress: string;
  guardianPkh = "";
  private wallet!: MeshWallet;
  private network!: NetworkInput;
  private readonly base: ChainProvider;

  private constructor(private readonly config: GuardianConfig, private readonly store: Store) {
    this.base = createProvider(config.provider);
    this.settingsRef = settingsRefFor(config.deployment, config.networkId);
    this.vaultAddress = "";
  }

  static async start(config: GuardianConfig, store: Store): Promise<GuardianChain> {
    const chain = new GuardianChain(config, store);
    chain.network = await resolveNetwork(
      { network: config.network, networkId: config.networkId, provider: config.provider, mnemonic: [] },
      chain.base,
    );
    // The guardian's key never leaves this process; it is only used to sign.
    chain.wallet = new MeshWallet({
      networkId: config.networkId,
      key: { type: "mnemonic", words: config.mnemonic },
    });
    await chain.wallet.init();
    chain.guardianPkh = paymentKeyHash(await chain.wallet.getChangeAddress());
    const builder = new TxBuilder({ network: chain.network, provider: chain.base });
    (chain as { vaultAddress: string }).vaultAddress = builder.scriptAddress(vaultScript(chain.settingsRef));
    return chain;
  }

  private traced(reviewId: string) {
    return tracedProvider(this.base, (c) => this.store.addChainCall(c), reviewId);
  }

  private builder(reviewId: string) {
    return new TxBuilder({ network: this.network, provider: this.traced(reviewId) });
  }

  /** The current Settings value, read from chain for every review. */
  async readSettings(reviewId?: string) {
    const provider = reviewId ? this.traced(reviewId) : this.base;
    const utxo = await findSettingsUtxo(provider, this.settingsRef);
    if (!utxo?.output.plutusData) throw new Error("Settings UTxO not found");
    return decodeSettings(utxo.output.plutusData).state;
  }

  async context(reviewId: string): Promise<Context> {
    const settings = await this.readSettings(reviewId);
    if (settings.guardian !== this.guardianPkh) {
      // Rotated away: this key is no longer the guardian. Refuse everything.
      throw new Error("This service's key is not the guardian named in Settings");
    }
    return {
      networkId: this.config.networkId,
      vaultAddress: this.vaultAddress,
      settingsUnit: this.settingsRef.policyId + this.settingsRef.tokenName,
      guardianPkh: this.guardianPkh,
      paused: settings.paused,
      decodeVault: decodeVaultDatum,
      maxFeeLovelace: 3_000_000n,
    };
  }

  async decode(reviewId: string, txCbor: string): Promise<TxView> {
    const built = await this.builder(reviewId).fromCbor(txCbor);
    return toView(built, txCbor);
  }

  /** How many UTxOs an address holds and how much ADA (for the agent's tools). */
  async addressActivity(reviewId: string, address: string): Promise<{ utxos: number; lovelace: bigint }> {
    const utxos = await this.traced(reviewId).fetchAddressUTxOs(address);
    let lovelace = 0n;
    for (const u of utxos) {
      for (const a of u.output.amount) if (a.unit === "lovelace") lovelace += BigInt(a.quantity);
    }
    return { utxos: utxos.length, lovelace };
  }

  async signAndSubmit(reviewId: string, txCbor: string): Promise<string> {
    const built = await this.builder(reviewId).fromCbor(txCbor);
    await built.addWitnesses(txCbor); // keep the owner's signature
    await built.sign({ signers: this.wallet, partial: false });
    await built.submit();
    return built.txHash;
  }
}
