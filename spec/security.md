# Padlock security review (T15)

Scope: sale + mint validators, library vesting/DAO/settings/smart-wallet
composition, offchain builders, frontend wallet/key handling, deploy script.
Method: adversarial read of money paths (AGENTS.md §16 lens). Findings carry
dispositions; accepted risks are disclosed in the README.

## Sale validator (`on-chain/validators/sale.ak`)

- **Allowlist + cap + deadline enforced onchain** on every Buy (signer ∈
  datum allowlist; `sold + amount ≤ cap`; lower bound ≤ deadline). ✓
- **Atomicity**: payment (continuation lovelace ≥ input + amount×price),
  allocation (exactly `amount` tokens in a vesting output whose datum equals
  the expected terms byte-for-byte), and cap accounting are one transaction.
  There is no refund path to abuse because a failed buy takes no payment. ✓
- **Decoy outputs**: the continuation/vesting lookups take the first matching
  output. Ledger value conservation bounds any decoy scheme: tokens paid to
  decoys come out of the same input pool the checked outputs are measured
  against, so decoys cannot create unaccounted allocation — at worst they
  split state. Accepted residual risk (documented): a hostile buyer building
  hand-crafted transactions can fragment the sale UTxO; funds are not lost.
- **Settle**: seller-only, post-deadline, no continuation allowed, proceeds
  and fee and unsold tokens verified by summed outputs to each credential.
  The seller cannot redirect proceeds (treasury credential is a parameter)
  and cannot retain sold allocations. ✓
- **Pause gate**: Buy reads the protocol Settings UTxO as a reference input
  and requires `!pause_protocol`; a missing/malformed reference fails the
  spend. Settle is deliberately never gated (exit must always work). ✓
- **No oracle**: fixed price; no price-feed dependence or manipulation
  surface. ✓

## Library composition (beta, pre-audit — disclosed)

- Vesting datum terms are validated builder-side (`lockParts` rejects
  malformed schedules/bundles); the ledger-side vesting validator re-checks
  schedule sanity and remainders on Claim/Cancel. A malformed lock can
  strand funds but never over-release (library spec §7).
- DAO: thresholds/timings read from the DAO Settings UTxO onchain; effect
  scripts must prove `am_i_the_winner` (proposal validator enforces the
  tally/winner; effect verifies its own name). One withdrawal per script per
  transaction limits composition ambiguity.
- Protocol settings applier is the poll-effect script: changes apply only
  inside a closing poll naming that effect. **Accepted trust**: DAO settings
  applier is a single team key (bootstrap; hash cycle prevents a script
  applier there) — disclosed in README trust model.
- Treasury: M-of-N floor from its Settings instance + lovelace-limit spender
  (bound compiled into the spender script). Admin (permission updates/close)
  is a compile-time team key in the MVP — disclosed; spending is policy-bound
  regardless of admin.

## Offchain / frontend

- Provider keys are supplied at runtime, held in browser localStorage, and
  never bundled or committed. `.env.example` files carry names only.
  `off-chain/.env.local` (mnemonics, Koios key) is gitignored (0600) and the
  deploy script logs addresses only.
- All money actions validate terms client-side before wallet signature and
  surface builder errors verbatim; wrong-network wallets are rejected
  (testnet address prefix check).
- TxBuilder local evaluation catches script failures pre-signature where the
  provider supports it; node rejection surfaces via the submit error path
  with the raw node response logged in dev tooling.

## Abuse cases checked

- Non-allowlisted buy → validator rejects (unit test).
- Underpayment → continuation lovelace check rejects (unit test).
- Over-cap buy → rejects (unit test).
- Buy while paused → rejects (unit test).
- Settle before deadline / by non-seller → rejects (unit tests).
- Treasury overspend above limit → spender script rejects (devnet e2e).
- Settings apply before delay → library validator rejects (template suite).
- Double-claim of vesting → UTxO consumed once (ledger).

## Finding from preprod settle (fixed)

Settle originally required seller-token sum `==` unsold amount. On preprod
the seller's change output returned their own holdings of the same token to
the seller address, inflating the sum and rejecting every settle (devnet
missed it: fresh wallets hold no tokens). Fixed to `>=` in the validator
(safe: excess can only be the seller's own payer-input tokens) with a
regression unit test. Already-deployed sales keep the old script; they
settle correctly when the payer change carries none of the sale token
(the rehearsal sale's seller PAD was sunk to the voter wallet for this).

## Known weaknesses (named openly)

1. Pre-audit beta library contracts (v0.x) — script hashes may change;
   production use requires the library's audit.
2. DAO-settings single-key applier (bootstrap trust).
3. Continuation-lookup first-match semantics (fragmentation, not theft).
4. Treasury admin is a team key in the MVP; DAO-effect admin is the
   production hardening path (mechanism proven for settings, same pattern).
