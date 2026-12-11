import { BlockfrostProvider, BrowserWallet, KoiosProvider } from "@meshsdk/core";
import { paymentKeyHash, type Vault, VaultContract } from "dos-llaves-off-chain";

import type { GuardianConfig } from "./guardian.js";

// The browser side of the chain: a provider (Demeter if a key is configured,
// else Koios preprod through the dev server proxy), the owner's CIP-30 wallet,
// and the vault contract bound to the Settings instance the guardian reports.

export const NETWORK = "preprod" as const;
export const EXPLORER = "https://preprod.cexplorer.io/tx/";

function provider() {
  const key = (import.meta.env.VITE_DEMETER_API_KEY ?? "").trim();
  if (key) {
    return new BlockfrostProvider(`https://${key}.cardano-preprod.blockfrost-m1.demeter.run/api/v0`);
  }
  return new KoiosProvider(`${window.location.origin}/koios/api/v1`);
}

export type Session = {
  wallet: BrowserWallet;
  walletName: string;
  address: string;
  pkh: string;
  contract: VaultContract;
  provider: ReturnType<typeof provider>;
};

/** CIP-30 wallets the browser has (Lace, Eternl, Vespr, Yoroi, Typhon, ...). */
export function installedWallets() {
  return BrowserWallet.getInstalledWallets();
}

export async function connect(walletId: string, config: GuardianConfig): Promise<Session> {
  const wallet = await BrowserWallet.enable(walletId);
  if ((await wallet.getNetworkId()) !== 0) {
    throw new Error("Switch your wallet to a test network (preprod).");
  }
  const address = await wallet.getChangeAddress();
  const p = provider();
  const contract = new VaultContract({ provider: p, network: NETWORK, wallet, settings: config.settings });
  if (contract.address !== config.vaultAddress) {
    // The page and the guardian must agree on the script; otherwise refuse.
    throw new Error("Vault address mismatch between the page and the guardian.");
  }
  return { wallet, walletName: walletId, address, pkh: paymentKeyHash(address), contract, provider: p };
}

export const ada = (lovelace: bigint | string) =>
  (Number(BigInt(lovelace)) / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 6 });

export const lovelace = (adaText: string) => BigInt(Math.round(Number(adaText) * 1_000_000));

/** Deposit into a new vault owned by the connected wallet; returns the tx hash. */
export async function deposit(s: Session, adaText: string, unlockAt: number, escapeDays: number) {
  const built = await s.contract.deposit({
    owner: s.pkh,
    unlockAt,
    escapeAt: unlockAt + escapeDays * 86_400_000,
    lovelace: lovelace(adaText),
  });
  await built.sign();
  await built.submit();
  return built.txHash;
}

/** Build the guardian-path withdrawal and sign it as owner; returns the partially signed tx. */
export async function ownerSignedWithdrawal(s: Session, vault: Vault, destination: string) {
  const built = await s.contract.withdraw(vault, destination, "guardian");
  await built.sign(); // the wallet asks the owner; the guardian's key is still missing
  return built.partialTx;
}

export async function escape(s: Session, vault: Vault) {
  const built = await s.contract.withdraw(vault, s.address, "escape");
  await built.sign();
  await built.submit();
  return built.txHash;
}
