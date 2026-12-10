use aiken/interval
use cardano/address
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum}
use protocol_settings.{GuardianParams, ProtocolSettings}

// Test fixtures shared by the validator tests.

pub const owner = #"aa000000000000000000000000000000000000000000000000000001"

pub const guardian = #"bb000000000000000000000000000000000000000000000000000002"

pub const stranger = #"cc000000000000000000000000000000000000000000000000000003"

pub const settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

pub const settings_token_name = "settings"

pub const unlock_at = 1_000_000

pub const escape_at = 2_000_000

pub fn mock_output_reference(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

/// The Settings UTxO as a reference input, holding the settings NFT.
pub fn mock_settings_input(guardian_key: ByteArray, paused: Bool) -> Input {
  let current: Data =
    ProtocolSettings { params: GuardianParams { guardian: guardian_key, paused } }
  Input {
    output_reference: mock_output_reference(9),
    output: Output {
      address: address.from_script(settings_policy),
      value: from_lovelace(2_000_000)
        |> add(settings_policy, settings_token_name, 1),
      datum: InlineDatum(SettingsDatum { current, next: None, next_apply: None }),
      reference_script: None,
    },
  }
}

/// A withdrawal transaction: who signed it and from when it is valid.
pub fn withdraw_tx(signers: List<ByteArray>, valid_from: Int) -> Transaction {
  Transaction {
    ..placeholder,
    extra_signatories: signers,
    validity_range: interval.after(valid_from),
  }
}

/// Attach the Settings UTxO as a reference input.
pub fn with_settings(
  tx: Transaction,
  guardian_key: ByteArray,
  paused: Bool,
) -> Transaction {
  Transaction {
    ..tx,
    reference_inputs: [mock_settings_input(guardian_key, paused)],
  }
}
