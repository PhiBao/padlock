# Padlock

> **Launch your Cardano token, vest every allocation, and govern the
> treasury — in one preprod flow, in minutes.** ("The launchpad Cardano
> never had.")

**Live app:** run `just frontend` (below) — or open the hosted URL from the
deployment record once published.

## Try it in 60 seconds

1. `just frontend`, paste a free Koios (or Blockfrost) **preprod** key in the
   top bar, click **Refresh** — telemetry shows the live sale, treasury, and
   pause gate read from chain.
2. Connect a CIP-30 testnet wallet (Eternl/NAMI/etc. on Preprod). Your
   vesting positions and stake appear in sections 03–04.
3. Create your own launch in section 01 (you are allowlisted automatically),
   or buy in the rehearsal sale (section 02) if your wallet is the demo
   wallet.

## Proof (preprod — filled by the deploy script)

<!-- DEPLOYMENT_TABLE -->

## Team

- PhiBao (engineering)

## Product

Padlock is a launchpad for new Cardano token teams: a capped fixed-price
allowlist sale, linear vesting for every allocation, and a DAO-governed
treasury whose protocol parameters change only through timelocked Settings
applied by a passed poll.

**Problem.** Cardano has no production launchpad — new teams raise,
distribute, and vest off-chain or on other chains with spreadsheets and
trust. The AlphaGrowth ecosystem audit (Aug 2026) found **zero launchpads**
in its 274-project inventory, no campaign/attribution engine, and 22% of
surveyed teams still administering contracts with a single key.

**Who it is for.** A 2–4 person token team about to distribute a native
token, and the holders who receive it.

**Why now.** contracts-library (vesting, DAO, Settings, smart wallet)
composes for the first time; these are exactly the primitives a launch,
vesting program, and treasury need — no bespoke contracts per launch.

**Key insight.** Payment and allocation should be atomic: a buy either
creates the buyer's vesting lock in the same transaction or does not happen.
No refunds, no IOUs, no offchain allocation ledger to trust.

## User experience

- **First action:** fill the launch manifest (section 01) — supply, price,
  cap, deadline, vesting length, allowlist. Terms are immutable once created.
- **Activation moment:** the sale UTxO locks supply; the address is in your
  creation transaction.
- **Primary workflow:** launch → buy (atomic vesting lock) → claim as the
  schedule vests → stake claimed tokens → propose/vote → execute (the poll
  effect applies protocol changes in its closing transaction).
- **Differentiator:** sale proceeds settle to a policy-bound smart-wallet
  treasury (M-of-N + per-tx spend limit); the seller can never sweep them.

## Innovation

- **Atomic buy→vest**: one transaction moves ADA into the sale and creates
  the buyer's library vesting lock with terms pinned by validator parameters
  (parties, asset, amount, schedule) — builders cannot substitute terms.
- **DAO-applied protocol settings**: the pause flag gating every buy lives
  in a Settings instance whose applier is the DAO poll-effect script. It
  launches and changes only inside poll-closing transactions — governance
  cannot be bypassed for protocol parameters (proven by two-cycle devnet
  e2e and the preprod deployment below).
- **No backend, no oracle**: fixed-price sale needs no price feed; all state
  is read directly from preprod through the user's provider key.

## Hackathon relevance

- **Track:** Cardano DevX Hackathon main prizes (no partner-prize menu).
- **cardano-init**: first commit (`679c42a`) is the generated project
  (Aiken + MeshJS + Yaci DevKit + contracts-library beta wiring).
- **contracts-library usage** (each does a necessary job; see
  `spec/governance.md`):

  | Contract | Job in Padlock | Where |
  | --- | --- | --- |
  | Linear vesting | Every allocation lock/claim/recovery | `off-chain/src/sale.ts` (buy), frontend §03 |
  | Settings (DAO) | Thresholds/timings for governance | `off-chain/src/dao.ts` |
  | Settings (protocol) | Pause gate read by the sale validator; applier = poll effect | `on-chain/lib/protocol_settings.ak`, `on-chain/validators/sale.ak` |
  | DAO (stake/proposal/vote) | Pause-flip governance lifecycle | `off-chain/src/dao.ts` |
  | Smart wallet | Treasury custody + spend limit | `off-chain/src/treasury.ts` |

- **Judging criteria**: technical execution (typed builders, 24-test devnet
  suite incl. two full governance cycles), innovation (atomic buy→vest,
  poll-applied settings), completion (launch→buy→claim→govern→spend all
  live), security (`spec/security.md`), tools (above).

## Provenance

Built during the hackathon: sale + mint validators and tests, all offchain
builders (sale/dao/treasury), frontend console, deploy script, specs,
diagrams, pitch. Reused (identified): cardano-init template (gift-card
worked example retained as the Settings-pause reference — see
`spec/giftcard.md`), contracts-library beta (pre-audit, Apache-2.0 —
licence notices preserved), MeshJS/Yaci/Aiken toolchains. AI tools assisted
specification, implementation, and testing under founder review; discovery
and build packages live in `BUILD.md` / `TASKS.md` (repo root).

## Architecture

![Architecture](diagrams/architecture.png)

![Money flow](diagrams/flow.png)

![Trust model](diagrams/trust.png)

- **No backend** (per `AGENTS.md` §9): no requirement justifies a server —
  provider keys are runtime-supplied and client-side; signing stays in the
  user's wallet; state is read via Koios/Blockfrost.
- Components: `on-chain/` (Aiken: `sale_token` mint, `sale` spend),
  `off-chain/` (MeshJS builders + preprod deploy script), `frontend/`
  (Vite/React console), `devnet/` (Yaci e2e harness), `blueprint/` (CIP-57).
  See `ARCHITECTURE.md` and `spec/` for behaviour.

## Running

Prerequisites: `just`, Node ≥ 22, pnpm; `cardano-init doctor` installs the
rest (Aiken, Yaci DevKit).

```bash
just build     # on-chain + off-chain
just test      # unit + devnet end-to-end (needs Yaci DevKit; port 8080 free)
just frontend  # dev console on http://localhost:5173 (paste a preprod key)
```

Environment: copy `frontend/.env.example` / `off-chain/.env.example` names
into your local env files. Secrets (`MNEMONIC`, `VOTER_MNEMONIC`,
`KOIOS_API_KEY`) belong in gitignored `off-chain/.env.local` only.

Preprod deployment (maintainers): fund the deployer + voter wallets, set
`KOIOS_API_KEY`, then `just -f off-chain/Justfile deploy-preprod`. It writes
`frontend/public/deployment.json` (public addresses/hashes only).

## Demo

1. Start the frontend, paste a preprod Koios/Blockfrost key, Refresh.
2. Section 02 shows the rehearsal sale (sold/cap, deadline). The demo buyer
   wallet is allowlisted; other wallets create their own sale in section 01.
3. Section 03 lists your vesting locks; claim what has vested.
4. Section 04: stake PAD, propose a pause flip, accept → vote → tally →
   execute (closing tx applies the flip).
5. Section 05: treasury balance + policy; members can spend ≤ 2 ADA/tx.

## Verification

- **Real/live/onchain**: sale create/buy/settle, vesting lock/claim,
  DAO lifecycle, protocol-settings pause flip, treasury mint/deposit/spend
  — all executed on Yaci devnet in `just test` and on preprod by the deploy
  script (proof table above).
- **Fixtures (labelled)**: rehearsal sale allowlist = deployment wallet;
  genesis PAD allocation minted to deployer/voter wallets by the deploy
  script; testnet wallets are throwaway.
- **Mocked**: nothing. Empty states when `deployment.json` is absent are
  explicit, not simulated data.

## Security and reliability

Threats, dispositions, and accepted risks: `spec/security.md`. Headlines:
atomic buy→vest (no refund path), settle pays treasury by construction,
pause gate read on every buy (settle never gated), treasury spend bound
compiled into the spender script. Known limits: beta pre-audit library
contracts; DAO-settings applier is a team key (bootstrap, disclosed);
treasury admin is a team key in the MVP.

## Limitations and roadmap

- One-option pause-flip proposals (text proposals are roadmap).
- Auctions/price discovery, secondary trading, and payroll are explicit
  non-goals (they dilute the launch identity).
- Next: text proposals with effect payloads, DAO-effect treasury admin,
  mainnet launch checklist (audit of custom sale validator).

## License

Apache-2.0 (project generated by cardano-init; contracts-library notices
preserved in dependencies).
