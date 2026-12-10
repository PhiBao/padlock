# DECISIONS.md — settled decisions (build follows these; changing one = stop and ask)

1. **Product: Padlock (A).** Launchpad + linear vesting + DAO treasury in one flow. Rejected: Treasury OS standalone (B, backup — weaker identity, dashboard-shaped), milestone escrow (C — feature, not product), bond desk (D — vault-trust narrative too heavy for 78h), payroll streaming (F — thin-demo risk). Reason: A is the only end-to-end capital-formation story, fills a verified zero (no launchpads in 274-row inventory), and makes every library contract load-bearing.
2. **No backend** (see ARCHITECTURE.md §9 reasoning). Rejected: dedicated backend / serverless / BaaS — no requirement justifies them; they add secret-custody and review surface.
3. **Stack: Aiken + MeshJS + Yaci DevKit; frontend Vite + React + TS + pnpm (static).** Rejected: hand-rolled validators/builders (duplicates library, hurts Tools score); Next.js SSR (no server need); custom indexer (provider reads suffice on preprod). Exact pinned versions recorded from generated manifests in T02.
4. **Provider: Koios-first, Blockfrost accepted.** Reason: rules require accepting an external key for either; Blockfrost preprod sunsets Dec 30 (past deadline but fragile). Rejected: Blockfrost-only (sunset risk), single hardcoded provider (breaks the rule).
5. **Vesting: library used natively, never forked.** Locker = treasury, beneficiary = buyer/teammate. Rejected: custom schedules (cliffs/curves) — the brief rewards correct library use; exotic curves dilute the identity.
6. **Governance token = launched token.** Holders govern the treasury they funded. Rejected: separate gov token (extra mint, extra explanation, weaker story).
7. **Sale mechanics: capped fixed-price allowlist sale, onchain-enforced; cancel refunds buyers only (no team sweep expressible).** Rejected: auctions/price discovery and bonding curves (scope + fairness-review risk); offchain allowlist checks (must be onchain-enforced to survive Security questions).
8. **Settings roles: team key proposes, DAO effect applies after delay.** Rejected: instant params (no review window), team-only control (centralization story fails).
9. **Treasury admin: DAO effect script (primary); fallback = team multisig admin + DAO-governed spenders if spike T04 fails, disclosed in README.** Reason: admin is compile-time fixed; primary gives the strongest story, fallback keeps feasibility. Trigger: T04 pass/fail, recorded in TASKS.md.
10. **Spike-first risk order.** Riskiest unknown = cross-contract e2e (sale→vesting + DAO effect→treasury/settings) on devnet then preprod. Fallbacks: (a) sale without custom validator (direct library vesting locks + payment-accounted distribution) if T03 fails; (b) DAO-signalling + multisig execution if T04 fails. Both disclosed, neither fakes the core claim.
11. **No AI features.** "It uses AI" is not innovation; no workflow here is improved by a model. Rejected: chatbot/assistantland.
12. **Design: mission-control launch console, not dashboard.** Audience = time-pressed token teams; personality = countdown + manifest + telemetry; type = grotesk display + mono for hashes/addresses; motion = state-change communication only. Rejected: "clean modern dashboard", bento grids, glassmorphism, AI-purple gradients (AGENTS.md §4).
13. **Identity: Padlock.** Mark = shackle-ascent; color = deep ink + signal gold; favicon = SVG shackle legible at 16px + maskable variant. Rejected: generic rocket/coin marks.
14. **Proof: everything onchain-verifiable.** Sale/vesting/DAO/treasury tx + script addresses + policy IDs + explorer links in README above-fold. Fixtures allowed only: pre-funded test wallets, pre-deployed scripts, seeded sale — README-labelled; core buy→claim→vote flow always live.
15. **Non-goals (excluded for identity, not speed):** auctions/price discovery; secondary trading/AMM; multi-token payroll; CIP-113 bonds; campaign/incentive engine; mobile app; backend/accounts; AI. Each would blur "launch, vest, govern."
16. **Cost: $0 cash plan.** Preprod faucet tADA, free provider tiers with user-supplied key, free static hosting. No paid APIs. Library is Apache-2.0 (preserve licence notices). Assumption: founder confirms no hidden budget; if budget exists it buys polish (domain, RPC quota), never scope.
17. **Submission: drafts only, founder submits.** No submission-tool calls, uploads, or registrations by the agent. Access-check every link logged-out before Gate 3.

## Pinned versions (recorded T02 from generated manifests)

- cardano-init 0.6.1 (generator)
- Aiken compiler v1.1.24 (`on-chain/aiken.toml`), aiken-lang/stdlib v4.0.0
- contracts-library-aiken v0.1.0 + @contracts-library/meshjs 0.2.0 (bump together)
- @meshsdk/core 2.0.1, dotenv ^16.4.0
- Yaci DevKit 0.12.0 (devnet), Node >=22 (22.14.0 locally)

## Static hosting choice (T02)

GitHub Pages on this repo (free, no separate account surface). The frontend build
is published from `frontend/dist` at the end of the build (T17/T18). Hosted URL is
optional in the final form; the one-command local run is the required path.
