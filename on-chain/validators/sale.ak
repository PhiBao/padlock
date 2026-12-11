use aiken/collection/list
use aiken/interval.{Finite, Interval, IntervalBound, PositiveInfinity}
use cardano/address.{Credential, Script, VerificationKey}
use cardano/address as address_mod
use cardano/assets.{AssetName, PolicyId}
use cardano/assets as assets_mod
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  placeholder,
}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use helpers.{
  mock_output_reference, mock_settings_input, test_settings_policy,
  test_settings_token_name,
}
use protocol_settings

/// Padlock sale validator: a capped fixed-price allowlist sale whose buys
/// atomically create library linear-vesting positions.
///
/// The sale UTxO holds the minted supply and accumulated ADA. A `Buy` spend
/// requires an allowlisted signer, happens no later than `deadline`, keeps the
/// sale alive with `sold` advanced (cap enforced) and the price added, and
/// creates exactly one vesting lock for the buyer with the amounts, parties
/// and schedule fixed here — the builder cannot substitute terms. A `Settle`
/// spend (seller signature, at/after the deadline, no continuation) sends the
/// ADA proceeds to the treasury (minus the launch fee) and the unsold tokens
/// back to the seller. Buyers never need refunds: payment and allocation are
/// created in the same transaction, or the transaction fails.

pub type SaleDatum {
  sold: Int,
  allowed: List<ByteArray>,
}

pub type SaleRedeemer {
  Buy(Int)
  Settle
}

fn now(tx: Transaction) -> Int {
  expect Finite(n) = tx.validity_range.lower_bound.bound_type
  n
}

fn own_input(tx: Transaction, own_ref: OutputReference) -> Input {
  expect Some(input) =
    list.find(tx.inputs, fn(i) { i.output_reference == own_ref })
  input
}

fn token_qty(output: Output, policy: PolicyId, name: AssetName) -> Int {
  assets.quantity_of(output.value, policy, name)
}

fn sale_datum_of(output: Output) -> SaleDatum {
  expect InlineDatum(raw) = output.datum
  expect datum: SaleDatum = raw
  datum
}

fn output_to(outputs: List<Output>, cred: Credential) -> Output {
  expect Some(output) =
    list.find(outputs, fn(o) { o.address.payment_credential == cred })
  output
}

/// Total lovelace paid to a credential across all outputs (builders may split
/// or merge outputs to the same address; sums are the honest invariant).
fn lovelace_to(outputs: List<Output>, cred: Credential) -> Int {
  list.foldl(outputs, 0, fn(o, total) {
    if o.address.payment_credential == cred {
      total + assets.lovelace_of(o.value)
    } else {
      total
    }
  })
}

/// Total quantity of an asset paid to a credential across all outputs.
fn tokens_to(
  outputs: List<Output>,
  cred: Credential,
  policy: PolicyId,
  name: AssetName,
) -> Int {
  list.foldl(outputs, 0, fn(o, total) {
    if o.address.payment_credential == cred {
      total + assets.quantity_of(o.value, policy, name)
    } else {
      total
    }
  })
}

validator sale(
  token_policy: PolicyId,
  token_name: AssetName,
  price_lovelace: Int,
  cap: Int,
  deadline: Int,
  seller_pkh: ByteArray,
  treasury_hash: ByteArray,
  vesting_hash: ByteArray,
  vesting_start: Int,
  vesting_end: Int,
  vesting_recovery: Int,
  fee_bps: Int,
  fee_pkh: ByteArray,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  spend(
    datum: Option<Data>,
    redeemer: Data,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(raw_datum) = datum
    expect sale_datum: SaleDatum = raw_datum
    expect rdmr: SaleRedeemer = redeemer
    let input = own_input(tx, own_ref)
    let input_lovelace = assets.lovelace_of(input.output.value)
    let input_tokens = token_qty(input.output, token_policy, token_name)
    when rdmr is {
      Buy(amount) -> {
        expect amount >= 1
        // Protocol pause gate: while the DAO-governed Settings instance is
        // paused, no buys land. Settle is never gated (see below).
        let settings =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        expect !settings.pause_protocol
        expect amount <= input_tokens
        expect sale_datum.sold + amount <= cap
        expect now(tx) <= deadline
        // An allowlisted signer is the buyer; a script credential can never
        // appear in extra_signatories, so this is always a key identity.
        expect Some(buyer) =
          list.find(tx.extra_signatories, fn(s) {
            list.any(sale_datum.allowed, fn(a) { a == s })
          })
        // Continuation: same script, sold advanced, tokens reduced, price in.
        let cont = output_to(tx.outputs, input.output.address.payment_credential)
        let cont_datum = sale_datum_of(cont)
        expect cont_datum.sold == sale_datum.sold + amount
        expect cont_datum.allowed == sale_datum.allowed
        expect token_qty(cont, token_policy, token_name) ==
          input_tokens - amount
        expect assets.lovelace_of(cont.value) >=
          input_lovelace + amount * price_lovelace
        // The buyer's vesting lock: exact parties, asset, amount, schedule.
        expect vesting_start < vesting_end && vesting_end < vesting_recovery
        let vesting_out = output_to(tx.outputs, Script(vesting_hash))
        expect InlineDatum(raw_vesting) = vesting_out.datum
        expect vesting_datum: VestingDatum = raw_vesting
        expect vesting_datum ==
          VestingDatum {
            beneficiary: VerificationKey(buyer),
            locker: Script(treasury_hash),
            vesting: [
              VestedAsset {
                policy: token_policy,
                name: token_name,
                total: amount,
              },
            ],
            start_time: vesting_start,
            end_time: vesting_end,
            recovery_time: vesting_recovery,
          }
        expect token_qty(vesting_out, token_policy, token_name) == amount
        True
      }
      Settle -> {
        expect list.any(tx.extra_signatories, fn(s) { s == seller_pkh })
        expect now(tx) >= deadline
        // No continuation: nothing may remain at the sale script.
        expect list.all(tx.outputs, fn(o) {
          o.address.payment_credential != input.output.address.payment_credential
        })
        let fee = input_lovelace * fee_bps / 10_000
        expect lovelace_to(tx.outputs, Script(treasury_hash)) >=
          input_lovelace - fee
        expect if fee_bps > 0 {
          lovelace_to(tx.outputs, VerificationKey(fee_pkh)) >= fee
        } else {
          True
        }
        expect if input_tokens > 0 {
          // >=, not ==: the seller's change output returns to the same
          // address and may carry the seller's own tokens from payer inputs.
          // Extra tokens here can only be the seller's own — never buyers'.
          tokens_to(
            tx.outputs,
            VerificationKey(seller_pkh),
            token_policy,
            token_name,
          ) >= input_tokens
        } else {
          True
        }
        True
      }
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------

const t_policy = #"3333333333333333333333333333333333333333333333333333333333"
const t_name = "PAD"
const t_seller = #"5555555555555555555555555555555555555555555555555555555555"
const t_buyer = #"4444444444444444444444444444444444444444444444444444444444"
const t_other = #"6666666666666666666666666666666666666666666666666666666666"
const t_treasury = #"7777777777777777777777777777777777777777777777777777777777"
const t_vesting = #"8888888888888888888888888888888888888888888888888888888888"
const t_fee = #"9999999999999999999999999999999999999999999999999999999999"
const t_sale = #"2222222222222222222222222222222222222222222222222222222222"
const t_price = 150_000
const t_deadline = 2_000_000
const t_vstart = 3_000_000
const t_vend = 4_000_000
const t_vrecovery = 5_000_000

fn at_time(ms: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(ms), is_inclusive: True },
    upper_bound: IntervalBound {
      bound_type: PositiveInfinity,
      is_inclusive: True,
    },
  }
}

fn sale_input(sold: Int, tokens: Int, lovelace: Int) -> Input {
  Input {
    output_reference: mock_output_reference(0),
    output: Output {
      address: address_mod.from_script(t_sale),
      value: assets_mod.from_lovelace(lovelace)
        |> assets_mod.add(t_policy, t_name, tokens),
      datum: InlineDatum(
        SaleDatum { sold, allowed: [t_buyer] },
      ),
      reference_script: None,
    },
  }
}

fn cont_output(sold: Int, tokens: Int, lovelace: Int) -> Output {
  Output {
    address: address_mod.from_script(t_sale),
    value: assets_mod.from_lovelace(lovelace)
      |> assets_mod.add(t_policy, t_name, tokens),
    datum: InlineDatum(SaleDatum { sold, allowed: [t_buyer] }),
    reference_script: None,
  }
}

fn vesting_output(amount: Int) -> Output {
  Output {
    address: address_mod.from_script(t_vesting),
    value: assets_mod.from_lovelace(2_000_000)
      |> assets_mod.add(t_policy, t_name, amount),
    datum: InlineDatum(
      VestingDatum {
        beneficiary: VerificationKey(t_buyer),
        locker: Script(t_treasury),
        vesting: [
          VestedAsset { policy: t_policy, name: t_name, total: amount },
        ],
        start_time: t_vstart,
        end_time: t_vend,
        recovery_time: t_vrecovery,
      },
    ),
    reference_script: None,
  }
}

fn test_datum(sold: Int) -> Option<Data> {
  let d: Data = SaleDatum { sold, allowed: [t_buyer] }
  Some(d)
}

fn run_buy(tx: Transaction) -> Bool {
  sale.spend(
    t_policy,
    t_name,
    t_price,
    1_000,
    t_deadline,
    t_seller,
    t_treasury,
    t_vesting,
    t_vstart,
    t_vend,
    t_vrecovery,
    200,
    t_fee,
    test_settings_policy,
    test_settings_token_name,
    test_datum(0),
    Buy(100),
    mock_output_reference(0),
    tx,
  )
}

fn buy_tx(signers: List<ByteArray>, sold_after: Int, price_paid: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [sale_input(0, 1_000, 10_000_000)],
    reference_inputs: [mock_settings_input(False)],
    outputs: [
      cont_output(sold_after, 900, 10_000_000 + price_paid),
      vesting_output(100),
    ],
    extra_signatories: signers,
    validity_range: at_time(1_000_000),
  }
}

test success_buy_creates_vesting() {
  run_buy(buy_tx([t_buyer], 100, 100 * t_price))
}

test fail_buy_by_non_allowlisted() fail {
  run_buy(buy_tx([t_other], 100, 100 * t_price))
}

test fail_buy_when_paused() fail {
  let tx =
    Transaction {
      ..buy_tx([t_buyer], 100, 100 * t_price),
      reference_inputs: [mock_settings_input(True)],
    }
  run_buy(tx)
}

test fail_buy_underpaid() fail {
  run_buy(buy_tx([t_buyer], 100, 0))
}

test fail_buy_over_cap() fail {
  // cap is 1000 and only 1000 minted; a buy of 100 after 950 sold exceeds cap.
  let tx =
    Transaction {
      ..buy_tx([t_buyer], 100, 100 * t_price),
      inputs: [sale_input(950, 100, 10_000_000)],
      outputs: [
        cont_output(1_050, 0, 10_000_000 + 100 * t_price),
        vesting_output(100),
      ],
    }
  sale.spend(
    t_policy,
    t_name,
    t_price,
    1_000,
    t_deadline,
    t_seller,
    t_treasury,
    t_vesting,
    t_vstart,
    t_vend,
    t_vrecovery,
    200,
    t_fee,
    test_settings_policy,
    test_settings_token_name,
    test_datum(950),
    Buy(100),
    mock_output_reference(0),
    tx,
  )
}

fn run_settle(tx: Transaction) -> Bool {
  sale.spend(
    t_policy,
    t_name,
    t_price,
    1_000,
    t_deadline,
    t_seller,
    t_treasury,
    t_vesting,
    t_vstart,
    t_vend,
    t_vrecovery,
    200,
    t_fee,
    test_settings_policy,
    test_settings_token_name,
    test_datum(100),
    Settle,
    mock_output_reference(0),
    tx,
  )
}

fn settle_tx(signers: List<ByteArray>, at: Int) -> Transaction {
  // Input: 10 ADA + 15 ADA proceeds = 25 ADA, 900 tokens unsold. Fee 2% = 0.5 ADA.
  Transaction {
    ..placeholder,
    inputs: [sale_input(100, 900, 25_000_000)],
    outputs: [
      Output {
        address: address_mod.from_script(t_treasury),
        value: assets_mod.from_lovelace(24_500_000),
        datum: NoDatum,
        reference_script: None,
      },
      Output {
        address: address_mod.from_verification_key(t_fee),
        value: assets_mod.from_lovelace(500_000),
        datum: NoDatum,
        reference_script: None,
      },
      Output {
        address: address_mod.from_verification_key(t_seller),
        value: assets_mod.from_lovelace(2_000_000)
          |> assets_mod.add(t_policy, t_name, 900),
        datum: NoDatum,
        reference_script: None,
      },
    ],
    extra_signatories: signers,
    validity_range: at_time(at),
  }
}

test success_settle_after_deadline() {
  run_settle(settle_tx([t_seller], t_deadline + 1))
}

test fail_settle_before_deadline() fail {
  run_settle(settle_tx([t_seller], t_deadline - 1))
}


test success_settle_with_seller_change_tokens() {
  // Regression: seller's change output carries their own tokens (same
  // credential) — settle must still pass via the >= sum check.
  let tx =
    Transaction {
      ..settle_tx([t_seller], t_deadline + 1),
      outputs: [
        Output {
          address: address_mod.from_script(t_treasury),
          value: assets_mod.from_lovelace(24_500_000),
          datum: NoDatum,
          reference_script: None,
        },
        Output {
          address: address_mod.from_verification_key(t_fee),
          value: assets_mod.from_lovelace(500_000),
          datum: NoDatum,
          reference_script: None,
        },
        Output {
          address: address_mod.from_verification_key(t_seller),
          value: assets_mod.from_lovelace(2_000_000)
            |> assets_mod.add(t_policy, t_name, 900),
          datum: NoDatum,
          reference_script: None,
        },
        // Change back to the seller carrying 5_000 of their own tokens.
        Output {
          address: address_mod.from_verification_key(t_seller),
          value: assets_mod.from_lovelace(100_000_000)
            |> assets_mod.add(t_policy, t_name, 5_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
    }
  run_settle(tx)
}

test fail_settle_by_non_seller() fail {
  run_settle(settle_tx([t_buyer], t_deadline + 1))
}
