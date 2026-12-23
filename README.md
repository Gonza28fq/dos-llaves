# Dos Llaves — a two-key smart vault for businesses on Cardano

**Dos Llaves** ("two keys") is a business smart account: funds sit in a Plutus V3
vault that only opens when **two keys turn** — the owner's wallet and an
independent **guardian** service that reviews every withdrawal before
co-signing. The guardian's key, and an emergency **pause switch**, live in a
[contracts-library](https://github.com/input-output-hk/contracts-library)
**Settings** instance, so they can be rotated or frozen on-chain without
redeploying the vault. If the guardian ever disappears, the owner can still
**escape** alone after a time lock — the guardian protects, it never holds funds
hostage.

Category: *Business smart accounts — Smart wallet + Settings*.

**Live demo (preprod):** https://guardian-production-5b1baeea.up.railway.app —
connect any CIP-30 wallet set to **preprod** (Lace, Eternl, …) with test ADA from
the [faucet](https://docs.cardano.org/cardano-testnets/tools/faucet). Telegram
alerts: [@DosLlavesVeedorBot](https://t.me/DosLlavesVeedorBot).

## The problem and who pays

A small company's treasury on Cardano today is one seed phrase away from being
drained: a phished employee, a malicious dApp signature or a stolen laptop is
enough. Multisig helps, but the second signer is usually another human who
rubber-stamps. Dos Llaves makes the second key a **policy engine with an audit
trail**:

- **Who pays:** SMEs, DAOs, and payroll/treasury desks holding ADA and tokens.
- **Revenue model:** the guardian is sold as a service — a monthly fee per
  protected vault, plus a premium tier with the AI risk reviewer, Telegram
  alerts and exportable, tamper-evident audit logs for accountants.
- **The gap:** wallets give you keys, not controls. There's no off-the-shelf
  "second key" that enforces spending limits, destination allow-lists and
  time locks, explains every decision, and can be frozen from your phone.

## How a withdrawal works

```
 owner (any CIP-30 wallet)                guardian service                    Cardano (preprod)
 ─────────────────────────               ────────────────                    ─────────────────
 1. build tx, sign (key 1) ───────────▶ 2. structural checks (tx decoded
                                           from CBOR, vault read from chain)
                                        3. owner's signed policy (CIP-8):
                                           daily limit, allowed destinations,
                                           not frozen
                                        4. AI risk review (Claude, read-only
                                           tools, fail-closed)
                                        5. decision → sign (key 2) ──────────▶ 6. vault.ak checks:
                                        every step hash-chained                    owner + guardian sign,
                                        into the audit trail (Postgres)            guardian = Settings.guardian,
                                                                                   not paused, after unlock_at
 escape hatch: after escape_at, the owner withdraws alone (no Settings, no guardian).
```

The on-chain rules are in [`spec/vault.md`](spec/vault.md); the validator is
[`on-chain/validators/vault.ak`](on-chain/validators/vault.ak).

## Deployed on preprod

| Item | Value |
|---|---|
| Vault address (`vault.spend`, parameterised by the Settings policy) | `addr_test1wp6eetekcgxh3t2hc6cxqp9x7jud6tm4emg3j2gxyrk87gc9wltep` |
| Vault blueprint hash (unparameterised) | `23d70021af193e108908b98803e0036b5bfc8b948910a405b3cb20d6` |
| Settings policy ID (contracts-library) | `0c6bb40412b2667d367b2555a080b15b0d3f8f953f9d8dcd3c400fe8` |
| Settings address | `addr_test1wqxxhdqyz2exvlfk0vj4tgyqk9ds60u0j5lemrwd83qql6qxq63n0` |
| Settings launch tx | [`bdfcad5d…a494035c1`](https://preprod.cardanoscan.io/transaction/bdfcad5de9acc38d45c6015965afa8f0deefd3b5e2b0079209b8de4a494035c1) |
| Guardian / Settings admin key hash | `fee7c6bbfbd50c3daff8d9ffa2f1ff8f83d7e2c52fa95e0f13018dd9` |

The deployment record is [`off-chain/settings.json`](off-chain/settings.json)
(public data only). It was launched with `applyDelay = 0` so a guardian rotation
or pause takes effect immediately in the demo; in production this would be
hours, giving owners time to escape before a new guardian key becomes active.

## Quick start

Requirements: [just](https://github.com/casey/just), Node 20+, Aiken 1.1.24.

```bash
just build    # on-chain → blueprint → off-chain → guardian → frontend
just test     # Aiken tests, off-chain, guardian and frontend tests
just test-integration   # end-to-end on a Yaci DevKit devnet (Linux/macOS; runs in CI)
```

### Run the dApp against preprod

```bash
cp guardian/.env.example guardian/.env.local   # DEMETER_API_KEY, GUARDIAN_MNEMONIC, …
cp frontend/.env.example frontend/.env.local   # VITE_DEMETER_API_KEY (optional)
just guardian      # terminal 1 — the co-signing service on :8787
just frontend      # terminal 2 — http://localhost:5173
```

The provider key is a [Demeter](https://demeter.run) Blockfrost-compatible key
for preprod (`DEMETER_API_KEY`); the frontend falls back to Koios when it's
empty. With `GUARDIAN_AI=simulated` (default) nothing calls a paid API.

Off-chain CLI (admin side):

```bash
just -f off-chain/Justfile settings-init <guardian-pkh>   # launch Settings
just -f off-chain/Justfile pause | unpause                # emergency switch
```

### Deployment

The live demo is a single container ([`Dockerfile`](Dockerfile)) on Railway with
a managed Postgres: the guardian serves the built dApp, its API under
`/guardian` and a Koios proxy under `/koios` from one origin
([`guardian/src/web.ts`](guardian/src/web.ts)), so there is no CORS and no
provider key in the browser. Secrets live in the platform's variables. Claude
reviews are capped per day (`GUARDIAN_AI_DAILY`); past the cap the rule-based
reviewer answers, and the trace says so.

## Components

| Path | What it is |
|---|---|
| `on-chain/` | Aiken validator `vault` — `WithGuardian` and `Escape` paths; 17 tests incl. property tests (aiken-lang/fuzz) |
| `off-chain/` | MeshJS 2 library + CLI: `VaultContract` (deposit / withdraw / escape) and Settings administration via `@contracts-library/meshjs` |
| `guardian/` | Node service that reviews and co-signs withdrawals; Postgres audit trail; AI reviewer; Telegram bot |
| `frontend/` | React + Vite dApp: multi-wallet CIP-30 (Lace, Eternl, Nami, Typhon, …), ES/EN, deposit / withdraw / escape, policy editor, audit viewer |
| `devnet/` | Yaci DevKit local chain; the end-to-end test (`off-chain/src/contract.integration.test.ts`) launches Settings, deposits, proves the owner alone can't withdraw, that pause blocks the guardian path, and that escape always works |
| `spec/` | Protocol specification and invariants |

## Security model

On-chain (enforced by the validator):

- A guardian withdrawal needs **both** signatures, and the guardian key is read
  from the Settings **reference input** — a forged Settings UTxO without the
  policy's NFT is rejected.
- `paused = true` blocks every guardian withdrawal at once.
- `Escape` needs only the owner, but only after `escape_at`, and never touches
  Settings — so a compromised or paused guardian can delay, never confiscate.

Off-chain (the guardian, fail-closed — any error means *no signature*):

- The transaction is decoded from CBOR and the vault datum read **from the
  chain**, never trusted from the browser.
- The owner's policy (daily limit, destination allow-list) is a **CIP-8 signed
  message** with a 5-minute freshness window; the guardian can't change it.
- Every review step is written to an **append-only, hash-chained** trail
  (Postgres triggers reject `UPDATE`/`DELETE`; each row commits to the previous
  hash), so tampering is detectable.

Threats considered: stolen owner key (guardian limits + Telegram freeze),
stolen guardian key (useless alone; rotate in Settings), guardian down (escape
hatch), malicious frontend (guardian re-derives everything from chain),
prompt injection via the withdrawal reason (see below).

## The AI risk reviewer

`GUARDIAN_AI=claude` adds a second opinion after the deterministic checks — it
can only make a decision stricter, never approve what the rules rejected.

- Model `claude-opus-5-5`, effort `high`, JSON-schema structured verdict.
- **Read-only, review-scoped tools** (`guardian/src/agent-tools.ts`):
  `owner_history`, `destination_profile`, `owner_policy`. They only see this
  owner and this destination.
- The owner's free-text reason and all tool results are treated as untrusted
  data in the system prompt.
- Fail-closed: refusal, timeout, more than 6 turns or an invalid verdict ⇒ reject.
- **Full trace:** the exact context sent, each model turn (tokens, stop reason),
  each tool call and result, plus prompt version and SHA-256, are stored in
  `ai_steps` and shown in the dApp's audit view (`GET /agent` shows the agent card).

## Telegram channel

Optional (`TELEGRAM_BOT_TOKEN`). Owners link a chat by signing a one-time
6-digit code with their wallet (CIP-8), then get an alert for every decision and
policy change. The channel is **asymmetric on purpose**: `/freeze` from the chat
stops all withdrawals instantly, but unfreezing requires re-signing the policy
with the wallet — a stolen phone can only make the vault safer.

## Database

`guardian/db/schema.sql` — 8 tables: `owners` (signed policy, freeze state),
`reviews`, `review_events` (the hash-chained trace), `chain_calls` (every
blockchain query the guardian made), `ai_calls`, `ai_steps`, `telegram_links`,
`notifications`. Without `DATABASE_URL` the guardian keeps the same trail in
memory. CI runs the Postgres tests against a service container.

## Notes on the scaffold

This project started from `cardano-init --contracts-library --devnet yaci`.
Two deliberate deviations from the generated `AGENTS.md` conventions:

- Top-level `just frontend` and `just guardian` run long-lived processes, because
  the hackathon asks for a one-command frontend.
- `guardian/` and `frontend/` import the `off-chain/` library instead of
  re-implementing transaction building, so there's one source of truth for the
  vault datum and redeemers.

contracts-library is pre-release and unaudited; so is this project. Testnet only.

## Team

- **Gonzalo** ([@Gonza28fq](https://github.com/Gonza28fq)) — design, smart contract, off-chain, guardian and frontend.
