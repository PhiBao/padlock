# Padlock sale — behaviour spec

Actors: seller (launch team), buyer (allowlisted), treasury (smart wallet,
script credential), fee recipient, beneficiary (buyer).

## Validators

- `sale_token` (mint policy): mints the fixed total supply exactly once,
  gated by spending a seed UTxO. Parameters: token name, seed output
  reference, total supply.
- `sale` (spend): parameters fix token policy/name, price (lovelace/token),
  cap, deadline (POSIX ms), seller key, treasury script hash, vesting script
  hash, vesting schedule (start/end/recovery, POSIX ms), fee bps, fee key.
  Datum: `{ sold, allowed }` where `allowed` is the buyer key-hash list.

## Actions

- **Buy(amount)**: signer must be allowlisted; validity lower bound (the
  validator's "now") must be ≤ deadline; `sold + amount ≤ cap`;
  continuation at the sale script with `sold` advanced, takens reduced by
  `amount`, lovelace increased by ≥ `amount × price`; exactly one vesting
  lock for the buyer: beneficiary = buyer key, locker = treasury script,
  one asset of `amount` tokens, schedule from parameters. Payment and
  allocation are atomic — there is no refund path because a failed buy
  creates no allocation and takes no payment.
- **Settle**: seller signature; lower bound ≥ deadline; no continuation
  output at the sale script; summed lovelace to the treasury ≥ proceeds −
  fee; summed lovelace to the fee key ≥ fee (`proceeds × fee_bps / 10000`);
  summed unsold tokens to the seller >= tokens remaining in the sale UTxO (the seller's change may carry additional own tokens; `>=` rather than `==` was a preprod-found fix — see spec/security.md).

## Invariants the builders enforce (ledger does not)

- Lock terms are validated offchain (library `lockParts` rejects malformed
  schedules/bundles). A malformed lock can strand funds but can never
  release more than the schedule allows (library spec).
- "Now" is the transaction validity lower bound, chosen by the builder;
  builders use chain time, never the local clock, for money actions.
- Settle is built only after the deadline has passed onchain; lower bounds
  in the future are refused by nodes at submission.

## Known trust assumptions

- The seller is trusted to settle honestly (proceeds go to the treasury by
  construction; unsold tokens return to the seller by construction).
- Parameters are immutable once the sale is created; changing terms means a
  new sale. Protocol-wide settings (DAO thresholds, fees for future sales)
  live in the contracts-library Settings instance governed by the DAO.
- Vesting locker = treasury script credential: recovery after
  `recovery_time` is exercised through the treasury's policy scripts.
