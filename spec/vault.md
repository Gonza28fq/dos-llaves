# Vault — specification

Dos Llaves ("two keys") is a savings vault where withdrawals need **two signatures**: the
owner's and a **guardian**'s (an off-chain service that reviews each withdrawal and refuses
suspicious ones). If the guardian is unavailable, the owner can always leave alone through an
**escape** path after a delay. The guardian is configured through a contracts-library
**Settings** instance, so it can be rotated or paused without redeploying the vault.

## Actors

| Actor | Holds | Can |
|---|---|---|
| Owner | their payment key (CIP-30 wallet) | deposit; withdraw with the guardian; escape alone after `escape_at` |
| Guardian | the guardian payment key | co-sign withdrawals it approves; it can never withdraw alone |
| Protocol admin | the Settings auth key | propose/apply a new guardian or pause the guardian path (time-locked by the Settings `applyDelay`) |

## Assets and state

- **Vault UTxO**: any value locked at the `vault` script address, with inline datum
  `VaultDatum { owner: VerificationKeyHash, unlock_at: POSIX ms, escape_at: POSIX ms }`.
  One UTxO = one vault. The frontend sets `escape_at = unlock_at + escape delay`.
- **Settings UTxO** (contracts-library, read as a **reference input**): holds the settings NFT
  and `SettingsDatum.current = ProtocolSettings { params: GuardianParams { guardian, paused } }`.

## Validator `vault.spend`

Parameters (fixed at deployment, never taken from a datum or redeemer):
`settings_policy: PolicyId`, `settings_token_name: AssetName`.

Redeemer `VaultAction`:

| Redeemer | Requires |
|---|---|
| `WithGuardian` | Settings reference input present · `paused == False` · signed by `owner` · signed by `settings.guardian` · validity range entirely after `unlock_at` |
| `Escape` | signed by `owner` · validity range entirely after `unlock_at` **and** `escape_at` · **does not read Settings** |

Anything else (other script purposes) fails.

## Transactions

1. **Deposit** — pay to the vault address with an inline `VaultDatum` (no script runs).
2. **Withdraw with guardian** — spend the vault with `WithGuardian`, Settings as reference
   input, both key hashes as required signers, `invalidBefore` after `unlock_at`. The owner
   signs in their wallet, the guardian service reviews the transaction and adds its signature.
3. **Escape** — spend the vault with `Escape`, owner as the only required signer,
   `invalidBefore` after `escape_at`.
4. **Rotate guardian / pause** — Settings `propose` then `apply` (contracts-library), time-locked.

## Invariants (security properties)

1. **The guardian cannot steal.** Every spending path requires the owner's signature.
2. **Governance cannot lock funds.** `Escape` does not read Settings: pausing, rotating to an
   unresponsive guardian, or a malicious admin can delay the owner by at most `escape_at`.
3. **Nobody withdraws before `unlock_at`**, on either path.
4. **The guardian is not forgeable.** It comes from the Settings UTxO identified by the NFT in
   the validator parameters; a datum or redeemer cannot name a different guardian.
5. **A compromised guardian can be neutralised** by pausing (`paused = True`) or rotating it;
   during that time owners still have `Escape`.

## Off-chain guardian policy (not enforced on-chain)

The guardian only signs after deterministic checks on the decoded transaction (exact
signers, the requested vault is spent, no minting/certificates/withdrawals, outputs go only to
the requested destination or back to the owner, daily limit) and, optionally, an AI review of
the owner's stated reason against their written policy. Any error means no signature.
