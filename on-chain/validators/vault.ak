use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/fuzz
use aiken/interval
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use helpers.{
  escape_at, guardian, mock_output_reference, owner, settings_policy,
  settings_token_name, stranger, unlock_at, with_settings, withdraw_tx,
}
use protocol_settings

// Dos Llaves vault: withdrawals need the owner AND the guardian (read from the
// contracts-library Settings), or the owner alone after `escape_at`.
// See ../../spec/vault.md for the full specification and invariants.

/// The state of one vault (inline datum of the vault UTxO).
pub type VaultDatum {
  owner: VerificationKeyHash,
  /// POSIX ms. Nobody can withdraw before this moment.
  unlock_at: Int,
  /// POSIX ms. From this moment the owner can withdraw without the guardian.
  escape_at: Int,
}

pub type VaultAction {
  /// Normal path: owner + guardian signatures, protocol not paused.
  WithGuardian
  /// Escape hatch: owner alone, after `escape_at`. Never reads Settings.
  Escape
}

validator vault(settings_policy: PolicyId, settings_token_name: AssetName) {
  spend(
    datum: Option<VaultDatum>,
    action: VaultAction,
    _own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(state) = datum
    let signed_by = fn(key) { list.has(tx.extra_signatories, key) }
    // "Entirely after": the transaction cannot be valid at or before `t`.
    let after = fn(t) { interval.is_entirely_after(tx.validity_range, t) }

    when action is {
      WithGuardian -> {
        let params =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        and {
          !params.paused,
          signed_by(state.owner),
          signed_by(params.guardian),
          after(state.unlock_at),
        }
      }
      Escape ->
        and {
          signed_by(state.owner),
          after(state.unlock_at),
          after(state.escape_at),
        }
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------

fn datum() -> Option<VaultDatum> {
  Some(VaultDatum { owner, unlock_at, escape_at })
}

fn run(action: VaultAction, tx: Transaction) -> Bool {
  vault.spend(
    settings_policy,
    settings_token_name,
    datum(),
    action,
    mock_output_reference(0),
    tx,
  )
}

// ---- WithGuardian

test guardian_path_succeeds() {
  run(
    WithGuardian,
    withdraw_tx([owner, guardian], unlock_at + 1) |> with_settings(guardian, False),
  )
}

test guardian_path_fails_without_guardian_signature() fail {
  run(
    WithGuardian,
    withdraw_tx([owner], unlock_at + 1) |> with_settings(guardian, False),
  )
}

test guardian_path_fails_without_owner_signature() fail {
  // Invariant 1: the guardian cannot withdraw alone.
  run(
    WithGuardian,
    withdraw_tx([guardian], unlock_at + 1) |> with_settings(guardian, False),
  )
}

test guardian_path_fails_with_a_different_guardian() fail {
  // Invariant 4: only the guardian named in Settings counts.
  run(
    WithGuardian,
    withdraw_tx([owner, stranger], unlock_at + 1)
      |> with_settings(guardian, False),
  )
}

test guardian_path_fails_before_unlock() fail {
  run(
    WithGuardian,
    withdraw_tx([owner, guardian], unlock_at - 1)
      |> with_settings(guardian, False),
  )
}

test guardian_path_fails_when_paused() fail {
  // Invariant 5: pausing disables the guardian path.
  run(
    WithGuardian,
    withdraw_tx([owner, guardian], unlock_at + 1) |> with_settings(guardian, True),
  )
}

test guardian_path_fails_without_settings_reference() fail {
  run(WithGuardian, withdraw_tx([owner, guardian], unlock_at + 1))
}

test guardian_path_fails_without_lower_bound() fail {
  let tx =
    withdraw_tx([owner, guardian], unlock_at + 1)
      |> with_settings(guardian, False)
  run(WithGuardian, Transaction { ..tx, validity_range: interval.everything })
}

test rotated_guardian_takes_over() {
  // After a Settings rotation, the new guardian's signature is the one needed.
  run(
    WithGuardian,
    withdraw_tx([owner, stranger], unlock_at + 1)
      |> with_settings(stranger, False),
  )
}

// ---- Escape

test escape_succeeds_after_escape_at() {
  run(Escape, withdraw_tx([owner], escape_at + 1))
}

test escape_works_while_paused() {
  // Invariant 2: governance cannot lock funds — Escape ignores Settings.
  run(Escape, withdraw_tx([owner], escape_at + 1) |> with_settings(guardian, True))
}

test escape_fails_before_escape_at() fail {
  run(Escape, withdraw_tx([owner], escape_at - 1))
}

test escape_fails_without_owner_signature() fail {
  run(Escape, withdraw_tx([guardian], escape_at + 1))
}

test escape_never_before_unlock_even_if_datum_says_so() fail {
  // A datum with escape_at < unlock_at still cannot open before unlock_at.
  vault.spend(
    settings_policy,
    settings_token_name,
    Some(VaultDatum { owner, unlock_at, escape_at: 0 }),
    Escape,
    mock_output_reference(0),
    withdraw_tx([owner], unlock_at - 1),
  )
}

test missing_datum_fails() fail {
  vault.spend(
    settings_policy,
    settings_token_name,
    None,
    Escape,
    mock_output_reference(0),
    withdraw_tx([owner], escape_at + 1),
  )
}

// ---- Properties

test prop_no_withdrawal_before_unlock(offset via fuzz.int_between(0, 999_999)) fail {
  // Whatever the signers and path, nothing opens before unlock_at.
  let t = unlock_at - offset
  run(Escape, withdraw_tx([owner, guardian], t)) || run(
    WithGuardian,
    withdraw_tx([owner, guardian], t) |> with_settings(guardian, False),
  )
}

test prop_guardian_alone_never_withdraws(delay via fuzz.int_between(1, 10_000_000)) fail {
  // Invariant 1, at any time after unlock: without the owner nothing passes.
  let t = unlock_at + delay
  run(WithGuardian, withdraw_tx([guardian], t) |> with_settings(guardian, False)) || run(
    Escape,
    withdraw_tx([guardian], t),
  )
}
