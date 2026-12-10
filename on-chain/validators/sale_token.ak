use aiken/collection/dict
use aiken/collection/list
use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction, placeholder}
use helpers.{mock_input, mock_output_reference, test_policy_id, test_token_name}

/// One-shot minting policy for a Padlock launch token.
///
/// Parameterised by the token name, the total supply fixed at launch, and a
/// specific UTxO that must be spent in the minting transaction. Spending that
/// UTxO can only happen once, so the full supply is minted exactly once —
/// the sale can never mint more, and nobody can mint a second supply.
validator sale_token(
  token_name: ByteArray,
  utxo_ref: OutputReference,
  total: Int,
) {
  mint(_rdmr: Data, policy_id: PolicyId, tx: Transaction) {
    let Transaction { inputs, mint, .. } = tx
    expect [Pair(asset_name, amount)] =
      mint
        |> assets.tokens(policy_id)
        |> dict.to_pairs()
    expect Some(_input) =
      list.find(inputs, fn(input) { input.output_reference == utxo_ref })
    amount == total && asset_name == token_name
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------

fn mint_tx(amount: Int, with_seed: Bool) -> Transaction {
  let seed = mock_output_reference(0)
  let inputs = if with_seed {
    [mock_input(seed)]
  } else {
    [mock_input(mock_output_reference(1))]
  }
  Transaction {
    ..placeholder,
    inputs,
    mint: assets.from_asset(test_policy_id, test_token_name, amount),
  }
}

fn run_mint(amount: Int, with_seed: Bool) -> Bool {
  sale_token.mint(
    test_token_name,
    mock_output_reference(0),
    1_000,
    "",
    test_policy_id,
    mint_tx(amount, with_seed),
  )
}

test success_mint_exact_supply() {
  run_mint(1_000, True)
}

test fail_mint_wrong_amount() fail {
  run_mint(999, True)
}

test fail_mint_without_seed_utxo() fail {
  run_mint(1_000, False)
}
