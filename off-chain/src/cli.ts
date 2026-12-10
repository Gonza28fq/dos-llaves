import { hasBundledBlueprint, paymentKeyHash, type SettingsRef } from "./contract.js";
import {
  createVaultFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  type VaultEnv,
  waitForTx,
  waitUntil,
} from "./node.js";
import { type GuardianValue, launchSettings } from "./settings.js";

// Command line for the protocol admin and for owners who don't use the
// frontend. Submits to the local devnet when INDEXER_URL is set in ../.env,
// else to Demeter (DEMETER_API_KEY). Needs MNEMONIC (.env.local) either way.
//
//   status                              blueprint, env, vault address, settings
//   whoami                              this wallet's address and key hash
//   settings-init <guardianPkh> [delay] launch Settings (admin = this wallet)
//   pause | unpause                     propose + apply the paused flag
//   set-guardian <pkh>                  propose + apply a new guardian
//   deposit <ada> <unlockMin> <escapeMin>  lock ADA in a vault you own
//   vaults                              list your vaults
//   escape <txHash#index> [address]     withdraw alone after escape_at

const MS_PER_MIN = 60_000;

function requireEnv(): VaultEnv {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Run `just build` at the project root first.");
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(`Missing configuration: ${env.missing.join(", ")}. See .env.example.`);
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). ` +
        "Launch one first: just settings-init <guardianPkh>",
    );
  }
  return createVaultFromEnv({ env, deployment });
}

function printRef(ref: SettingsRef, vaultAddress: string): void {
  console.log(`  vault address:     ${vaultAddress}`);
  console.log(`  settings policy:   ${ref.policyId}`);
  console.log(`  settings address:  ${ref.address}`);
}

async function status(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled. Run `just build` at the project root.");
    return;
  }
  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }
  if (loadDeployment() === null) {
    console.log("Environment ready. No Settings yet: just settings-init <guardianPkh>");
    return;
  }
  const { contract, settings } = await connect();
  console.log(`Network: ${env.env.network}${env.env.provider.kind === "yaci" ? " (devnet)" : ""}`);
  printRef(settings.ref, contract.address);
  const s = await settings.read();
  console.log(`  guardian:          ${s.guardian}`);
  console.log(`  paused:            ${s.paused}`);
  if (s.pending) {
    const at = new Date(s.pending.applyAfter).toISOString();
    console.log(`  pending:           guardian=${s.pending.guardian} paused=${s.pending.paused} (after ${at})`);
  }
}

async function whoami(): Promise<void> {
  const { wallet } = await createWalletFromEnv(requireEnv());
  const address = await wallet.getChangeAddress();
  console.log(`address:  ${address}`);
  console.log(`key hash: ${paymentKeyHash(address)}`);
}

async function settingsInit(guardian: string, applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log("Funded the wallet from the devnet faucet.");
  }
  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    guardian,
    applyDelay,
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  saveDeployment(deployment);
  console.log(`Settings launched (guardian ${guardian}, not paused).`);
  console.log(`  tx: ${built.txHash}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}; vaults are bound to it.`);
}

async function change(target: Partial<GuardianValue>): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const state = await settings.read();
  const wanted: GuardianValue = {
    guardian: target.guardian ?? state.guardian,
    paused: target.paused ?? state.paused,
  };
  const same = (v: GuardianValue) => v.guardian === wanted.guardian && v.paused === wanted.paused;

  // The settings validator rejects a proposal that doesn't change the value.
  if (same(state) && state.pending === null) {
    console.log("Already set; nothing to do.");
    return;
  }

  let applyAfter: number;
  if (state.pending && same(state.pending)) {
    applyAfter = state.pending.applyAfter;
    console.log("Already proposed; applying it.");
  } else {
    const proposal = await settings.propose(wanted);
    await proposal.built.sign();
    await proposal.built.submit();
    console.log(`Proposed guardian=${wanted.guardian} paused=${wanted.paused}`);
    console.log(`  tx: ${proposal.built.txHash}`);
    await waitForTx(provider, proposal.built.txHash, address);
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply…`);
  await waitUntil(provider, applyAfter);
  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  await waitForTx(provider, apply.txHash, address);
  console.log("Applied.");
  console.log(`  tx: ${apply.txHash}`);
}

async function deposit(ada: string, unlockMin: number, escapeMin: number): Promise<void> {
  const { contract, wallet, provider } = await connect();
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log("Funded the wallet from the devnet faucet.");
  }
  const now = Date.now();
  const unlockAt = now + unlockMin * MS_PER_MIN;
  const built = await contract.deposit({
    owner: paymentKeyHash(address),
    unlockAt,
    escapeAt: unlockAt + escapeMin * MS_PER_MIN,
    lovelace: BigInt(Math.round(Number(ada) * 1_000_000)),
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  console.log(`Vault created with ${ada} ADA.`);
  console.log(`  ref: ${built.txHash}#0`);
}

async function vaults(): Promise<void> {
  const { contract, wallet } = await connect();
  const owner = paymentKeyHash(await wallet.getChangeAddress());
  const list = await contract.listVaults(owner);
  if (list.length === 0) console.log("No vaults.");
  for (const v of list) {
    const ada = Number(v.lovelace) / 1_000_000;
    console.log(
      `${v.utxo.input.txHash}#${v.utxo.input.outputIndex}  ${ada} ADA  ` +
        `unlock ${new Date(v.datum.unlockAt).toISOString()}  ` +
        `escape ${new Date(v.datum.escapeAt).toISOString()}`,
    );
  }
}

async function escape(ref: string, destination?: string): Promise<void> {
  const { contract, wallet, provider } = await connect();
  const [txHash, index] = ref.split("#");
  const vault = await contract.getVault(txHash ?? "", Number(index ?? "0"));
  if (vault === undefined) throw new Error(`No vault at ${ref}`);
  const address = await wallet.getChangeAddress();
  const built = await contract.withdraw(vault, destination ?? address, "escape");
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash);
  console.log("Escaped: vault withdrawn without the guardian.");
  console.log(`  tx: ${built.txHash}`);
}

function minutes(value: string | undefined, name: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be minutes >= 0`);
  return n;
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      return status();
    case "whoami":
      return whoami();
    case "settings-init": {
      const delay = Number(args[1] ?? "0");
      if (!args[0] || !Number.isSafeInteger(delay) || delay < 0) {
        throw new Error("usage: settings-init <guardianPkh> [applyDelayMs]");
      }
      return settingsInit(args[0], delay);
    }
    case "pause":
      return change({ paused: true });
    case "unpause":
      return change({ paused: false });
    case "set-guardian":
      if (!args[0]) throw new Error("usage: set-guardian <pkh>");
      return change({ guardian: args[0] });
    case "deposit":
      if (!args[0]) throw new Error("usage: deposit <ada> <unlockMin> <escapeMin>");
      return deposit(args[0], minutes(args[1], "unlockMin"), minutes(args[2], "escapeMin"));
    case "vaults":
      return vaults();
    case "escape":
      if (!args[0]) throw new Error("usage: escape <txHash#index> [address]");
      return escape(args[0], args[1]);
    default:
      throw new Error(`Unknown command "${command}".`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
