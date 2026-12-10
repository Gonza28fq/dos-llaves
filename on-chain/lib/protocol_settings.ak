use aiken/crypto.{VerificationKeyHash}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}

// This module only *reads* the Settings UTxO. The Settings validator itself is
// not compiled here and is not in blueprint/plutus.json: it ships precompiled in
// the `@contracts-library/meshjs` npm package, which the off-chain component
// uses to deploy and update it.

/// Protocol-wide parameters governed through Settings.
pub type GuardianParams {
  /// Payment key hash of the guardian that co-signs withdrawals.
  guardian: VerificationKeyHash,
  /// While True, the guardian path is disabled (owners can still escape).
  paused: Bool,
}

/// The value stored in the Settings UTxO (its datum's `current` field). The
/// library's `settings_typed` validator only accepts single-field records
/// (`Constr(0, [_])`), so the parameters are wrapped in one field.
pub type ProtocolSettings {
  params: GuardianParams,
}

/// Read the guardian parameters from the transaction's reference input that
/// holds the settings NFT. Fails if that reference input is missing or
/// malformed. `settings_policy` and `settings_token_name` must come from
/// validator parameters, never from a datum or redeemer.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> GuardianParams {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect ProtocolSettings { params }: ProtocolSettings = datum.current
  params
}
