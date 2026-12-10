# ARCHITECTURE.md — Padlock (plan level, no code or schemas)

## Backend decision (AGENTS.md §9)

**No backend. Frontend-only + external providers + onchain validators.**

- Which requirements were tested: secrets custody, privileged ops, server auth/rules, user-data persistence, webhooks, background jobs, custom indexing, multi-service orchestration, server compute.
- Outcome: none justifies a server. Provider keys are supplied at runtime by the person running the frontend (per event rules) and used client-side only; nothing secret is stored. Sale/vesting/treasury/DAO state is read directly from preprod via provider APIs and wallet-facing queries; transactions are built client-side (MeshJS) and signed in the user's CIP-30 wallet. No accounts, no webhooks, no jobs, no private signing.
- Why alternatives are weaker: a dedicated backend adds secret-custody risk, hosting/ops surface, and review surface (a server that touches money flows invites security questions) with zero product gain. Serverless/edge functions add nothing — no webhooks or secret-mediated calls exist. Managed backends (Supabase/Firebase) would store nothing the chain doesn't already hold.
- Tradeoffs accepted: provider availability/rate-limits become the availability story (mitigated by Koios-first + Blockfrost-accepted abstraction and clear failure states); no server-side caching (preprod demo scale makes this fine); watch for provider sunset timelines (Blockfrost preprod winds down Dec 30 — past our deadline, but Koios-first anyway).
- Revisit trigger: only if a post-hackathon feature (e.g. email alerts, offchain sale discovery feed) needs push/jobs — explicitly out of MVP.

## Components and boundaries

1. **Sale validator (custom, composed with library patterns).** Owns: fixed-supply token issuance into the sale; capped fixed-price allowlist purchases in ADA; contribution custody; settlement (buyer vesting positions + treasury funding) or buyer refunds on cancel. Must not assume global transaction shape; must validate its own datum terms in builders (locks are not validated onchain). Composes with — never duplicates — library vesting/DAO/settings logic.
2. **Linear vesting (library, used natively, not forked).** Owns: per-allocation linear release, beneficiary claims, locker recovery after recovery time. Locker role = treasury; beneficiary = buyer/teammate.
3. **DAO governance (library, used natively).** Owns: stake, propose, cosign, vote artifacts, tally, winning-effect execution. Governance stake token = the launched token itself (fewer mints, holders govern).
4. **Settings (library, used natively).** Owns: timelocked sale/fee/policy parameters (team key stages, DAO effect commits after delay).
5. **Smart-wallet treasury (library, used natively).** Owns: custody of proceeds + unallocated tokens; M-of-N floor + pluggable spender/depositor policies. Admin parameter = DAO effect script (all admin acts flow from passed proposals); fallback = team multisig admin with DAO-governed spenders if the spike fails (trigger defined in TASKS.md).
6. **Offchain builders (MeshJS, incl. contracts-library builders).** Own every transaction the UI offers; enforce datum/term validation the ledger doesn't.
7. **Frontend (static, Vite + React + TypeScript + MeshJS).** Owns: wallet connect (CIP-30), provider abstraction, the launch→buy→vest→govern flow, all states (loading/empty/error), proof display (explorer links, addresses, policy IDs).
8. **Devnet harness (Yaci DevKit, generated).** Owns: deterministic end-to-end tests incl. the full flow.

## Data flow (behaviour, not schemas)

- Create sale: team wallet funds issuance → sale UTxO holds supply + terms (price, cap, allowlist root, deadlines, vesting template, treasury address, fee). Terms readable as reference data by builders and UI.
- Buy: buyer tx contributes ADA, constrained by cap/allowlist/deadline; buyer's allocation becomes one or more vesting positions (library datum shape owned by the vesting contract).
- Close/settle: proceeds move to smart-wallet treasury; allocations materialize as vesting UTxOs; unsold supply is burned or returned per documented rule; any deviation fails validation.
- Cancel path: before close, authorized cancel refunds contributors only — no team sweep is expressible.
- Claim: beneficiary consumes vesting UTxO, receives vested portion, remainder continues under identical terms; after recovery time the treasury locker may recover unclaimed remainder.
- Govern: holders stake launched tokens, propose treasury actions, vote; tally executes the winning effect (spend, policy change via settings applier path, or config update). Settings changes always pass through propose→delay→apply.
- Reads: UI queries provider (Koios-first) for sale/vesting/treasury/DAO UTxOs and renders derived state (caps filled, vested-vs-locked, proposal stage). No custom indexer.

## Stack (toolchain chosen; exact versions pinned at build)

- On-chain: **Aiken** (library-native; exercise the library as designed). Off-chain: **MeshJS** (+ contracts-library builders). Devnet: **Yaci DevKit**. Frontend: **Vite + React + TypeScript + pnpm**, static build. Provider: **Koios-first**, Blockfrost accepted (rules require accepting an external key for either).
- Versions: pinned by the cardano-init registry at generation time. T02 records the exact pinned versions from the generated manifests into `DECISIONS.md`. Nothing is pre-pinned from memory. Rejected: hand-rolled Plutus/Tx builders (duplicates the library — the Tools criterion punishes this); Next.js SSR (no server need); custom indexer (no requirement justifies it).

## Directory layout (planned, follows cardano-init conventions)

- `on-chain/` — sale validator (composed) + library dependency wiring; team tests beside each validator.
- `off-chain/` — MeshJS builders per user action (create, buy, settle, cancel/refund, claim, recover, stake, propose, vote, tally, settings propose/apply, treasury spend).
- `devnet/` — Yaci harness + end-to-end flow tests.
- `blueprint/` — shared CIP-57 contract interface (generated, kept in sync).
- `spec/` — protocol behaviour notes (plain Markdown).
- `frontend/` — Vite app (`src/` flows: launch, sale, vesting, treasury/governance; `lib/` provider + wallet + query layers; `dist/` build output; `.env.example`).
- Root: `Justfile` (`just build`, `just test`, `just frontend`), `.env.example`, `README.md`, `AGENTS.md` (generated).

## Module responsibilities (who owns what)

- Sale flow owns pricing/caps/allowlist/settlement; never interprets vesting or vote semantics.
- Vesting owns release math; never knows sale terms.
- DAO owns approvals; never moves funds except through winning effects.
- Settings owns parameter changes; never spends.
- Treasury owns custody; never sets policy (reads it from Settings + DAO outcomes).
- Builders own term validation; frontend owns display math (clearly labelled as unverified display until confirmed onchain).

## Environment variable names (names only, no values)

- `PREPROD_PROVIDER` (koios | blockfrost), `PREPROD_API_KEY` (user-supplied), `PREPROD_API_BASE` (optional override, e.g. Demeter/Nexus-compatible), wallet connection needs no env (CIP-30 at runtime). `.env` stays untracked; `.env.example` documents names only.

## Deploy target

- Validators: Cardano **preprod** (script addresses + policy IDs into README in T08).
- Frontend: static hosting (Vercel/Netlify/GitHub Pages class; exact host chosen in T02 by free-tier + custom-domain-less URL suitability; one URL recorded in README and submission draft). No server component anywhere.
