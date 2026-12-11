import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint, paymentKeyHash, VaultContract } from "./contract.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end test against a real local devnet (Yaci DevKit). It walks the
// whole security story of spec/vault.md with real transactions:
//
//   1. the admin launches Settings naming the guardian;
//   2. the owner opens two vaults;
//   3. the owner alone cannot use the guardian path (the guardian must sign);
//   4. while paused, the guardian path is refused but Escape still works
//      (governance cannot lock funds);
//   5. unpaused, owner + guardian withdraw to a destination.
//
// It runs only when a devnet is up (INDEXER_URL) and the blueprint is bundled;
// otherwise it skips, so `just test` stays green without a devnet.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Vault on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint — build on-chain first.");
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet");
}

/** The devnet faucet can refuse while the chain is still warming up: retry. */
async function topup(provider: YaciProvider, address: string, ada: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await provider.addressTopup(address, ada);
      return;
    } catch (err) {
      if (attempt >= 15) throw err;
      await wait(3000);
    }
  }
}

async function newWallet(provider: YaciProvider): Promise<MeshWallet> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet;
}

async function submit(provider: YaciProvider, built: BuiltTx): Promise<string> {
  await built.submit();
  await waitForTx(provider, built.txHash);
  return built.txHash;
}

(canRun ? describe : describe.skip)("Vault on a Yaci devnet", () => {
  it("needs owner + guardian, can be paused, and always lets the owner escape", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    // Three throwaway wallets; only the owner pays fees. The owner's wallet is
    // also the Settings admin here, to keep the test short.
    const owner = await newWallet(provider);
    const guardian = await newWallet(provider);
    const destination = await newWallet(provider);
    const ownerAddr = await owner.getChangeAddress();
    const guardianPkh = paymentKeyHash(await guardian.getChangeAddress());
    const destAddr = await destination.getChangeAddress();

    await topup(provider, ownerAddr, "10"); // collateral
    await topup(provider, ownerAddr, "10000");
    await poll(() => provider.fetchAddressUTxOs(ownerAddr), (u) => u.length >= 2);

    const network = await resolveNetwork(
      { network: "preprod", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: [] },
      provider,
    );
    const base = { provider, wallet: owner, network };

    // 1. Settings names the guardian.
    const launch = await launchSettings({ ...base, guardian: guardianPkh, applyDelay: 0 });
    await launch.built.sign();
    await submit(provider, launch.built);
    const settings = new ProtocolSettings({ ...base, deployment: launch.deployment });
    expect(await settings.read()).toEqual({ guardian: guardianPkh, paused: false, pending: null });

    const setPaused = async (paused: boolean) => {
      const proposal = await settings.propose({ paused });
      await proposal.built.sign();
      await submit(provider, proposal.built);
      await waitUntil(provider, proposal.applyAfter);
      const apply = await settings.apply();
      await apply.sign();
      await submit(provider, apply);
      expect((await settings.read()).paused).toBe(paused);
    };

    // 2. Two vaults: A opens now (escape far away); B opens now and can be
    //    escaped ~20 s from now.
    const vault = new VaultContract({ ...base, settings: settings.ref });
    const now = await chainTime(provider);
    const ownerPkh = paymentKeyHash(ownerAddr);
    const depositA = await vault.deposit({ owner: ownerPkh, unlockAt: now - 1000, escapeAt: now + 86_400_000, lovelace: 50_000_000n });
    await depositA.sign();
    await submit(provider, depositA);
    const depositB = await vault.deposit({ owner: ownerPkh, unlockAt: now - 1000, escapeAt: now + 20_000, lovelace: 20_000_000n });
    await depositB.sign();
    await submit(provider, depositB);
    const vaultA = (await vault.getVault(depositA.txHash, 0))!;
    const vaultB = (await vault.getVault(depositB.txHash, 0))!;
    expect(vaultA.datum.owner).toBe(ownerPkh);
    expect(vaultB.lovelace).toBe(20_000_000n);

    // 3. The guardian path needs the guardian's key: signed by the owner
    //    alone it is still missing a signature and cannot be submitted.
    const ownerOnly = await vault.withdraw(vaultA, destAddr, "guardian");
    await ownerOnly.sign();
    expect(ownerOnly.missing.map((k) => k.keyHash)).toContain(guardianPkh);
    await expect(ownerOnly.submit()).rejects.toThrow();

    // Escape before escape_at is refused (at build or at submission).
    const early = vault.withdraw(vaultA, destAddr, "escape").then(async (b) => {
      await b.sign();
      await b.submit();
    });
    await expect(early).rejects.toThrow();

    // 4. Paused: the guardian path fails script evaluation…
    await setPaused(true);
    await expect(vault.withdraw(vaultA, destAddr, "guardian")).rejects.toThrow();

    //    …but the owner can still escape vault B once escape_at has passed.
    await waitUntil(provider, vaultB.datum.escapeAt + 2000);
    const escape = await vault.withdraw(vaultB, ownerAddr, "escape");
    await escape.sign();
    await submit(provider, escape);
    expect(await vault.getVault(depositB.txHash, 0)).toBeUndefined();

    // 5. Unpaused: owner signs, then the guardian co-signs, and it goes through.
    await setPaused(false);
    const both = await vault.withdraw(vaultA, destAddr, "guardian");
    await both.sign(); // owner (the payer)
    await both.sign({ signers: guardian }); // guardian
    expect(both.missing).toHaveLength(0);
    await submit(provider, both);

    const received = await poll(
      () => provider.fetchAddressUTxOs(destAddr),
      (u) => u.length > 0,
    );
    const lovelace = received.reduce(
      (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
      0n,
    );
    expect(lovelace).toBe(50_000_000n);
  }, 900_000);
});
