# Padlock — pitch

**Launch your Cardano token, vest every allocation, and govern the
treasury — in one preprod flow, in minutes.**

## The problem

Cardano has no production launchpad. An independent ecosystem audit
(AlphaGrowth, Aug 2026, 274 projects inventoried) found zero launchpads:
new teams raise, distribute, and vest off-chain or on other chains, with
spreadsheets and trust. 22% of surveyed teams still run contracts from a
single key.

## The product

1. **Launch** — mint a fixed supply into a capped, fixed-price allowlist
   sale. Terms are compiled into the validator; nobody can move the price.
2. **Vest** — every buy atomically creates a linear-vesting lock for the
   buyer (library contract). Payment and allocation land together or not
   at all — no refunds, no IOUs.
3. **Govern** — proceeds settle to a DAO-governed smart-wallet treasury
   (M-of-N + a hard 2 ADA/tx spend limit). Holders stake, vote, and apply
   protocol changes only through a passed poll.

Live on Cardano preprod today (see README proof table): sale, vesting,
DAO lifecycle, poll-applied pause flip, treasury spend policy — every
step a verifiable transaction.

## How it makes money

- **2% launch fee on proceeds, enforced by the settle validator** — the
  fee output is checked onchain; a launch cannot bypass it.
- Worked example (rehearsal sale terms): 100,000 tokens × 0.15 ADA =
  15,000 ADA raise (≈ $4.5k at $0.30/ADA) → 300 ADA fee per launch.
- Mid-size launch (500k ADA raise): 10,000 ADA fee (≈ $3k). Ten such
  launches a month ≈ $30k/month gross, at near-zero marginal cost
  (static hosting, Apache-2.0 library, users pay Cardano fees).
- **Next revenue**: policy packs for the treasury (spending windows,
  recipient allowlists — library spender scripts), and a pro tier for
  multi-sale launchpads with custom vesting curves.

## Why now

contracts-library (vesting · DAO · Settings · smart wallet) just became
composable. Padlock is the first product to wire all four into one launch
flow — and the poll-effect-applied settings composition (protocol
parameters that *only* a passed DAO poll can change) has no equivalent
in the Cardano stack.

## Distribution & retention

- Every launch markets itself (sale page = Padlock page).
- Buyers return to claim vesting; holders stay to govern the treasury.
- Catalyst grantees are the day-one pipeline: funded teams that must
  distribute tokens with auditable vesting.

## Roadmap

Text proposals with effect payloads · DAO-effect treasury admin ·
independent audit of the sale validator · mainnet launch with fee
collection live.

## Ask

Support to take the MVP to production: audit funding, mainnet launch
assistance, and introductions to launch teams in the Catalyst pipeline.
