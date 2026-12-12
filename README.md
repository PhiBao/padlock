# Padlock

> **Launch your Cardano token, vest every allocation, and govern the
> treasury — in one preprod flow, in minutes.** ("The launchpad Cardano
> never had.")

**Live app:** run `just frontend` (below) — or open the hosted URL from the
deployment record once published.

## Try it in 60 seconds (stranger path — fresh wallet, no funds needed to look)

1. `just frontend` (or the hosted URL above) — you land on **Discover**: the
   live PAD sale as a featured card, with price, progress, and a buy box.
   A free-tier Koios key is baked into the hosted build, so stats are live
   on load (Network menu lets you swap in your own Koios/Blockfrost key).
2. Connect any CIP-30 testnet wallet (Eternl/NAMI/etc. on Preprod) and buy
   straight from the card or the token page. The rehearsal sale is
   allowlisted to the deployment wallet, so buys there are disabled for
   other wallets — that's by design, not a bug.
3. **Your own launch (the real flow):** open **Launch token**, fill the
   terms (you're allowlisted automatically), create the sale — it appears
   on Discover immediately, saved in your browser. Buy from the same
   wallet; your allocation lands as a vesting lock you claim in
   **Portfolio** as it vests. **Governance** is the rehearsal DAO (PAD
   holders from the deployment); new launches get their own DAO via the
   same modules (`off-chain/src/dao.ts`).

## Proof (preprod — filled by the deploy script)

| Component | Script address | Policy / script hash | Evidence tx |
| --- | --- | --- | --- |
| Sale validator (custom) | `addr_test1wr7e8j3pvup4zgth4cw3jqrclg4wyprl4qfndjrwnh438ngyz5e5s` | script `fd93ca216703512177ae1d190078fa2ae2047fa81336c86e9deb13cd` | [create](https://preprod.cardanoscan.io/transaction/020b3e564280a7dde4174709dfeb6c3f17a156cc162edb349fbc49615f49ae0e) · [demo buy](https://preprod.cardanoscan.io/transaction/d02a8222ec8f5e0784c2a796ede80a9dcba3f565154b2996ae9a7df6756dd73e) |
| Launch token (PAD) policy | `77dcb9a32a89eee0304bbde7b2c28e5fabd066afd1d19713df1e633f` | — | [genesis mint](https://preprod.cardanoscan.io/transaction/73ca9030349f7312ba1a65f263c33b05ffff563aa467fdfa9f1d6b3c446194c8) |
| DAO settings | `addr_test1wrcqr5edgwpg4k877jllwmqla0ythpl08xr92l7xz32ahdgel805j` | `f001d32d43828ad8fef4bff76c1febc8bb87ef3986557fc61455dbb5` | [launch](https://preprod.cardanoscan.io/transaction/efef0300e34750227256a278df44086ef4022aa9594dd6b702b7b3db4e929034) |
| Protocol settings (pause gate) | `addr_test1wpxvg5cksualnfddgqttqrrqx4hmaqv7e8ua87hctxjhgcc3vfakn` | `4cc45316873bf9a5ad4016b00c60356fbe819ec9f9d3faf859a57463` | [launch in poll (cycle 1)](https://preprod.cardanoscan.io/transaction/7229b5e306d92468e1e199b70401e93258508eca886bb91f1efa16b8bbe5d54a) |
| Wallet-config settings | `addr_test1wqqy8jytsju2khprml7mlvcfkd6yrg6un42629a07ru5sscj8usy6` | `0043c88b84b8ab5c23dffdbfb309b37441a35c9d55a517aff0f94843` | [launch](https://preprod.cardanoscan.io/transaction/dfb37d68f40e4b88735c0d37c0e51af62d3b4ae7333b453ce3d015e012b2b08e) |
| Treasury smart wallet | `addr_test1wq4cket9a7hx5tth0ta4d8p6qz0fltecysklft9csgq67ugarqkd3` | wallet `2b8b6565efae6a2d777afb569c3a009e9faf38242df4acb88201af71` · limit `e29ae21a94baa4ab29720a64526b5dd035866ca3c5451052ec49e668` | [mint](https://preprod.cardanoscan.io/transaction/24b02b4b8b9af6c34d98cf0f7989cb6bcee55ed8028785779da594c1a06ceee5) · [deposit 10 tADA](https://preprod.cardanoscan.io/transaction/27f98951990fafb6904e02fed42426a32c64119d2bbfc7c20233570918fa83e4) |
| Stake / proposal / vote scripts | derived from DAO settings policy | stake `30e5912c8cbfecace5f77e61f624591ce730c507990bb98ab5b42b45` · proposal `f1f6ecd7809d37fb4e3c41be882e30b9ad9629a15d939a052a7942c0` · vote `ed6229b7c872d1eeecaf92d5ef60414ef21f9c675fefc63e9d0a1c82` · effect `51e254aafd2ad40c2b43844e31eebb37248b3f56271a692cb6b5ed1d` | [stake](https://preprod.cardanoscan.io/transaction/89100ad2861f1957a4c606ddca7db44efcfaf2101c2ca9a361d177317b2f6f2e) · [proposal](https://preprod.cardanoscan.io/transaction/3466f379869e21ff5bc9e1b32d67f64373b0de2f3d18056356081ac432a63f08) · [tally](https://preprod.cardanoscan.io/transaction/903a5818eb95e7c1a5e88f70dd237925595779f5f1f9a15c75b3480a485af802) |
| Vesting (library) | `addr_test1wq...` via script hash in `deployment.json` | standard library script | demo buy lock in [buy tx](https://preprod.cardanoscan.io/transaction/d02a8222ec8f5e0784c2a796ede80a9dcba3f565154b2996ae9a7df6756dd73e) |

Full machine-readable record: `frontend/public/deployment.json` (also fetched by the frontend at runtime).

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

- **First action:** land on Discover, connect a wallet, buy from the card.
  Pages are separated by job — Discover (browse/buy) · token pages ·
  Launch · Portfolio (claim) · Governance · Treasury.
- **Activation moment:** the buy confirms and the vesting lock appears in
  Portfolio; for launchers, the created sale appears on Discover and
  opens its own token page.
- **Primary workflow:** discover → buy (atomic vesting lock) → claim as the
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
  | Linear vesting | Every allocation lock/claim/recovery | `off-chain/src/sale.ts` (buy), frontend Portfolio page |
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

**Watch:** [`docs/demo.mp4`](docs/demo.mp4) — 79-second narrated walkthrough
(title/problem/live sale/governance/proof). No key needed to watch; the
hosted console ships with a free-tier Koios key so telemetry is live on
load (rotate after the event).

1. Start the frontend (or open the hosted URL — key baked in). Discover
   shows the rehearsal sale (sold/cap, deadline, buy box). The demo buyer
   wallet is allowlisted; other wallets create their own sale on the
   Launch page — it appears on Discover right away.
2. Open the token page to buy with full terms and the vesting schedule.
3. Portfolio lists your vesting locks; claim what has vested.
4. Governance: stake PAD, propose a pause flip, accept → vote → tally →
   execute (closing tx applies the flip).
5. Treasury: balance + policy; members can spend ≤ 2 ADA/tx.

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
