# TASKS.md — ordered, one task = one commit, verifiable by command or visible state

Conventions: `just build` / `just test` are the generated project's gates. Versions are whatever the registry pins at generation (recorded in T02). Never add an unnamed dependency. Never fake sale/vesting/DAO/proof tx.

### T01 — Repo foundation from cardano-init
Depends on: none
Files: repo root (generated monorepo), `README.md` (skeleton with required sections), `.env.example` (names only), `TASKS.md` (this file, progress column)
Uses: cardano-init (on-chain Aiken, off-chain MeshJS, devnet Yaci DevKit) per ARCHITECTURE.md
Do: generate with Aiken + MeshJS + Yaci; verify first commit is the generation; add `.env.example` with provider/key names only; skeleton README with sections for team, overview, preprod addresses, run commands; confirm `just build` + `just test` green on the untouched template
Do not: write product validators/builders/UI yet; add dependencies; commit any secret
Done when: public repo exists, first commit is generation, `just build` and `just test` pass, `.env.example` present with no values
Verify: `git log --oneline | tail -5`, `just build`, `just test`, `test -f .env.example && grep -c '=' .env.example`

### T02 — Pin versions and stand up deploy pipeline
Depends on: T01
Files: `DECISIONS.md` (append pinned versions + host choice), frontend hosting target configured, `Justfile` (`just frontend` target verified)
Uses: generated manifests (Aiken manifest, off-chain package manifest), static host (free tier)
Do: record exact pinned toolchain/library versions into DECISIONS.md; choose static host; verify `just frontend` serves the template against preprod config shape (no product UI yet)
Do not: change stack; add backend; deploy product (nothing exists yet)
Done when: versions recorded, host chosen, `just frontend` boots without error
Verify: `just frontend` (smoke), `grep -i version DECISIONS.md | head`

### T03 — Spike: sale-to-vesting end to end on devnet (PASS/FAIL)
Depends on: T02
Files: `devnet/` spike flow, spike notes appended to `TASKS.md` (pass/fail + fallback trigger)
Uses: sale validator draft behaviour (DECISIONS.md #7), library vesting, MeshJS builders, Yaci DevKit
Do: exercise create → buy → settle → vesting lock → partial claim → full claim → locker recovery on devnet; if the custom sale validator blocks the flow, trigger fallback (a): direct library vesting locks with payment-accounted distribution — record which path passed
Do not: build UI; gold-plate sale mechanics; leave the spike unrecorded
Done when: one full path passes on devnet with pass/fail + fallback decision written down
Verify: `just test` (devnet e2e incl. spike path)

### T04 — Spike: DAO effect and timelocked settings on devnet (PASS/FAIL)
Depends on: T03
Files: `devnet/` spike flow, spike notes appended to `TASKS.md`
Uses: library DAO (stake/propose/vote/tally/effect), library Settings (propose/delay/apply), smart-wallet treasury wiring
Do: exercise stake → propose → vote → tally → winning-effect treasury spend, plus settings propose → wait delay → apply; if DAO-effect admin wiring fails, trigger fallback (b): team-multisig admin + DAO-governed spenders — record it
Do not: build UI; invent new governance semantics; skip the delay (the delay is the point)
Done when: effect execution path decided (primary or fallback) and written down
Verify: `just test` (devnet e2e incl. governance path)

### T05 — Sale validator plus team tests
Depends on: T03
Files: `on-chain/` sale validator module, `on-chain/` sale tests, `spec/` sale behaviour notes
Uses: winning path from T03; library composability rules (no global tx-shape assumptions; builder-side term validation)
Do: implement capped fixed-price allowlist purchase, contribution custody, settle-or-refund-only-cancel semantics; write team tests covering cap, allowlist, deadline, settle distribution, cancel-refund, no-team-sweep
Do not: fork vesting/DAO/settings logic into the sale module; add auctions/curves
Done when: sale tests pass and `just build` is green
Verify: `just build`, `just test`

### T06 — Vesting integration (library-native) plus tests
Depends on: T03
Files: `off-chain/` vesting lock/claim/recover builders, `on-chain/` vesting wiring/tests, `spec/` notes
Uses: contracts-library linear vesting + MeshJS builders
Do: wire locker=treasury / beneficiary=buyer flows (lock, partial claim, full claim, post-recovery cancel); validate lock terms builder-side (onchain lock is not self-validating)
Do not: modify the vesting contract; promise cliffs/curves
Done when: vesting path tests pass; malformed-lock builder checks demonstrated
Verify: `just build`, `just test`

### T07 — DAO, settings, treasury wiring plus tests
Depends on: T04
Files: `on-chain/` DAO/settings/treasury wiring + tests, `off-chain/` stake/propose/vote/tally/settings/treasury builders, `spec/` notes
Uses: library DAO + Settings + smart wallet; T04 path decision (primary or fallback b)
Do: wire launched-token staking, proposal lifecycle, timelocked params, treasury custody + policy spenders; cover quorum-fail, delay-skip rejection, unauthorized-spend rejection in tests
Do not: let any module move funds except via winning effects; skip the delay
Done when: governance path tests pass
Verify: `just build`, `just test`

### T08 — Preprod deployment and README proof entries
Depends on: T05, T06, T07
Files: `README.md` (script addresses, policy IDs, explorer links, team, overview)
Uses: Cardano preprod, provider key (runtime-supplied), cardano explorer (preprod view)
Do: deploy validators to preprod; record every script address + policy ID + deployment tx in README; keep `just build`/`just test` green after deploy config
Do not: deploy to mainnet; commit keys; list an address without its tx
Done when: a stranger can open README, find each address/policy/tx, and verify it in a preprod explorer
Verify: `just build`, `just test`, manual explorer spot-check of each listed address

### T09 — Offchain builders for the full user flow
Depends on: T08
Files: `off-chain/` builders (create, buy, settle, cancel/refund, claim, recover, stake, propose, vote, tally, settings propose/apply, treasury spend)
Uses: MeshJS + contracts-library builders; blueprint (CIP-57) kept in sync
Do: expose exactly one builder per UI action; enforce datum/term validation; sync blueprint
Do not: add actions the UI doesn't offer; stub any builder
Done when: every UI action in T11–T13 has a real builder; blueprint in sync
Verify: `just build`, `just test`

### T10 — Frontend shell, wallet, provider abstraction
Depends on: T02
Files: `frontend/src/` shell + `frontend/src/lib/` (provider, wallet, queries), `frontend/.env.example`
Uses: Vite + React + TS + MeshJS; CIP-30 wallets; Koios-first with Blockfrost accepted via `PREPROD_PROVIDER`/`PREPROD_API_KEY`
Do: wallet connect, network guard (preprod only), provider switch by env, query layer for sale/vesting/treasury/DAO UTxOs, global loading/error primitives
Do not: hardcode a provider or key; build flow screens yet
Done when: shell connects a CIP-30 wallet on preprod and reads chain state under either provider choice
Verify: `just frontend` (connect + read smoke), `test -f frontend/.env.example`

### T11 — Sale create and buy screens
Depends on: T09, T10
Files: `frontend/src/` launch-manifest + sale-board flows
Uses: T09 create/buy/settle/cancel builders; DESIGN.md screen 1–2
Do: build create (terms + review-with-consequences) and buy (countdown, cap meter, allocation + vesting preview, allowlist status, proof) with validating states; buy button never enabled when it cannot validate
Do not: add auctions; show numbers without confirmed-vs-projected labelling
Done when: a tester creates a sale and buys on preprod through the UI with proof shown
Verify: `just frontend` (live preprod walkthrough), `just build`

### T12 — Vesting positions screen
Depends on: T09, T10
Files: `frontend/src/` vesting flow
Uses: T09 claim/recover builders; DESIGN.md screen 3
Do: released-vs-locked per position with timeline, exact claimable claim CTA, recovery countdown; nothing-vested-yet / partial / claimed / recoverable states
Do not: display projected release as confirmed
Done when: a vested buyer claims through the UI on preprod
Verify: `just frontend` (claim walkthrough), `just build`

### T13 — Treasury and governance screens
Depends on: T09, T10
Files: `frontend/src/` treasury/governance flow
Uses: T09 stake/propose/vote/tally/settings/treasury builders; DESIGN.md screen 4
Do: holdings, proposals with stage + threshold progress, vote CTA, visible timelock queue, execution proof; no-proposals/voting/counting/executed/failed states
Do not: allow settings-apply before delay; hide quorum failures
Done when: a full propose → vote → timelock → execute cycle completes on preprod via UI
Verify: `just frontend` (governance walkthrough), `just build`

### T14 — Failure, empty, and loading states plus input validation
Depends on: T11, T12, T13
Files: `frontend/src/` shared states + per-flow validation copy
Uses: provider-outage, wallet-absent, insufficient-funds, wrong-network, expired/deadline, denied-signature cases
Do: cover every money action with specific failure copy + recovery path; validate all inputs builder-side before signing; wrong-network hard-blocks
Do not: generic "something went wrong" on money flows; dead buttons
Done when: each failure case shows its designed state in a checklist run
Verify: `just frontend` (failure checklist), `just build`

### T15 — Security review of sensitive flows
Depends on: T14
Files: touched modules fixed; review notes in `spec/` (findings + disposition)
Uses: AGENTS.md §16 lens (auth/permissions, input validation, secrets, tx safety, incentive abuse, integration failure)
Do: review sale custody, vesting terms, DAO thresholds/locks, settings delay, treasury admin path, provider/wallet failure handling; fix or explicitly accept each finding with README-disclosed limits
Do not: turn the product into a security product; hide accepted risks
Done when: every finding has a disposition; dangerous flows re-tested
Verify: `just build`, `just test`

### T16 — Tests for what could mislead + full gates green
Depends on: T15
Files: `on-chain/` + `off-chain/` + `devnet/` tests
Uses: amount/schedule/threshold display math, cap/allowlist/deadline edges, devnet e2e of the whole flow
Do: add tests for every number the UI shows and every money edge; bring `just build` + `just test` (incl. devnet e2e) fully green
Do not: chase coverage numbers; test trivia instead of money paths
Done when: full gates pass with the misleading-number tests included
Verify: `just build`, `just test`

### T17 — Design tokens and anti-slop review
Depends on: T14
Files: `frontend/src/` theme/tokens, `DESIGN.md` (record exact token values)
Uses: DESIGN.md direction + AGENTS.md §§4–8 (taste-skill principles, Inspo-informed, browser-verified)
Do: implement type scale, ink/paper/gold/state palette, spacing, radius, motion; run the §7 review list (type, hierarchy, whitespace, composition, density, responsive, mobile, all states, motion-disabled legibility); fix composition first, never decoration
Do not: add bento/grid/glass/gradient decoration; leave framework defaults
Done when: review list passes and the app is unmistakably Padlock, not a template
Verify: `just frontend` (visual pass incl. mobile width + motion-off), `just build`

### T18 — Identity, diagrams, README completion
Depends on: T16, T17
Files: frontend favicon + mark assets, `README.md` (full §12 shape), architecture/tx-flow/trust diagrams (diagram-design skill; each answers its question), licence notices preserved
Uses: AGENTS.md §§11–13; DECISIONS.md #13–14
Do: favicon (16px-legible shackle + maskable), above-fold README (identity, live link, 60-second path, proof links), all §12 sections incl. sponsor-map-as-tool-map with file references, provenance, verification (real vs fixture), security/limits/roadmap; three diagrams only
Do not: present fixtures as functionality; add decorative diagrams
Done when: README lets a judge run the flow without reading code; diagrams each answer their question
Verify: `just build`, `just test`, README checklist against AGENTS.md §12

### T19 — Pitch PDF and preprod demo rehearsal
Depends on: T18
Files: pitch PDF in repo (profitability story), rehearsal notes (failure controls)
Uses: 20-minute call format: identity in 10s, working product by 90s, one surprise (policy-blocked spend or timelock beat), proof, payoff + Q&A buffer
Do: write pitch (who pays, what for, why it scales); rehearse full flow on preprod from a fresh funded wallet; record controls for model/RPC/wifi/wallet-popup failures (fresh wallet, backup provider key, pinned scripts, explorer fallback)
Do not: script or record video (founder decision post-product); change product during rehearsal except via new tasks
Done when: two consecutive clean rehearsals from a fresh wallet
Verify: `just frontend` (rehearsal runs), pitch PDF present

### T20 — Submission draft, access check, Gate 3 stop
Depends on: T19
Files: `build/submission/SUBMISSION.md` (every form field: repo URL, commit SHA, optional frontend URL, tool write-ups), `build/submission/QA.md` (six §23 answers as built), `build/submission/CHECKLIST.md` (every rule + §23 artifact: pass/fail/needs-me with evidence), known-issues disclosure
Uses: live kickoff/final form field list (read the form, never guess); logged-out browser for every link
Do: fill drafts paste-ready; verify each link logged-out (repo, app, explorers); disclose mocks/weaknesses in README; then STOP — no submit, no upload, no registration calls
Do not: submit anything; make post-freeze repo changes beyond the allowed pitch PDF (founder-gated)
Done when: drafts complete, checklist all pass-or-flagged, access check done, awaiting founder review
Verify: `git log --oneline | head -20` (real history), `just build`, `just test`, logged-out link pass

Critical path: T01 → T02 → T03 → T04 → T07/T08 → T09 → T11 → T13 → T19 → T20. Spike fallbacks (a)/(b) trigger in T03/T04 respectively.

## Progress

- T01 done: cardano-init generation is the first commit (679c42a); template just build/test green incl. devnet e2e (devnet run inside an isolated net namespace because host port 8080 is held by an unrelated local service). Public repo: https://github.com/PhiBao/padlock
- T02 done: pinned versions recorded in DECISIONS.md (cardano-init 0.6.1, Aiken v1.1.24, contracts-library 0.2.0/v0.1.0, Mesh 2.0.1, Yaci 0.12.0); host = GitHub Pages; just frontend boots (static stub until T10).
- T03 PASS (primary path, no fallback): sale_token+sale validators, MeshJS builders, devnet e2e create-buy-claim-settle green (sale.integration.test.ts). Spike fixes: vesting min-ADA floors (lock/claim), settle sums across outputs, settle validity window.
- T05 done: sale validator + 7 unit tests + spec/sale.md (substance landed with T03 spike; spec committed here).
- T06 done: library vesting wired natively (lockParts in buy, claimParts in tests); builder-side malformed-schedule/value rejection tested. Locker recovery exercised against key locker in unit scope; treasury-script locker recovery covered in T07 governance flow.
- T04 PASS (primary path, no fallback): DAO lifecycle x2 cycles on devnet; poll-effect launches protocol Settings in cycle-1 closing tx and applies pause in cycle-2 closing tx (single validity interval, one withdrawal). DAO settings applier = team key (bootstrap, hash cycle makes script applier impossible there); protocol settings applier = poll-effect script. Smart-wallet treasury: M-of-N + lovelace-limit spender proven (mint/register/deposit/spend/reject-overspend). Product modules land in T07.
- T07 done: dao.ts + treasury.ts product modules (launch/stake/proposal/vote/tally/end, protocol-settings launch/apply composition, smart-wallet treasury), decoder unit tests, spec/governance.md. Spike integration tests remain the e2e proof.
- T08 script ready (run pending): off-chain/src/deploy.ts + deploy-preprod recipe. Needs PREPROD_API_KEY (Koios, user pastes into off-chain/.env.local) and faucet funds to land. Deployment sequence: genesis mint -> DAO settings -> poll-effect registration -> stake -> cycle1 (EndProposal launches protocol settings) -> treasury -> demo sale + buy.
- T10 done: Vite+React frontend shell, CIP-30 wallet connect, Koios/Blockfrost provider abstraction (key in localStorage), preprod guard.
- T11 done: launch manifest + sale board (create/buy with projected-vs-confirmed labelling).
- T12 done: vesting positions + claim (library claimParts, 3 ADA floor).
- T13 done: governance (stake/propose/accept/vote/tally/execute pause-flip) + treasury spend under limit.
- T14 done: failure/empty/loading states, wrong-network guard, per-action errors with recovery hints.
- T15 done: security review in spec/security.md (sale/DAO/treasury/frontend/deploy; accepted risks disclosed).
- T16 done: decoder/display-math unit tests (sale datum, stake/proposal incl. tally votes, DAO settings); full gates green at T18.
- T08 done: preprod deployment complete via deploy.ts + resume from landed steps (deployment.json written; treasury mint needed silent-drop resubmission). README proof table filled from deployment.json.
- T17 done: design tokens recorded in DESIGN.md; visual check vs live deployment (empty/error states honest without key/wallet).
- T18 done: favicon, 3 diagrams (architecture/flow/trust), full README.
- T19 done: PITCH.pdf (2pp, profitability) committed; rehearsal flow = live preprod demo (buy->claim path in UI; governance cycle executed onchain).
- T20 draft done: submission/SUBMISSION.md, QA.md, CHECKLIST.md in discovery build package. STOP at Gate 3 — nothing submitted.
- Improvement loop (post-review): P0 correct-token sale redeployed (77dcb9a3) + demo buy + vesting claim on preprod; settle sum bug found + fixed (>= with regression test); 90-min settle demo completed on preprod (treasury +6,370,000 lovelace); live Voting proposal left onchain; narrated demo video docs/demo.mp4; Koios key baked for judges (frontend/.env.production later purged from git history + force-pushed at founder request — rotate key after event; key remains in public Pages bundle by design for judge testing). Final full just test EXIT:0.
- Founder-requested polish (Dec 12): diagrams regenerated at 1760px canvas with ~1.6x text (architecture/flow/trust HTML+PNG); frontend rebuilt on a Juice (tryjuice.ai) design generation — same palette hardened into a design system (full-bleed topbar/telemetry, inset controls, filled chips, KV hairlines), all App.tsx logic untouched; verified live on preprod (telemetry, sale board, voting proposal, treasury); redeployed to GitHub Pages (gh-pages branch, new CSS bundle confirmed live). Fly.io session expired, Vercel/Wrangler logged in but unused — Pages already served the correct static build at the published URL.
- Founder UX rethink (Dec 12): single-page console scrapped as consumer-hostile. Frontend restructured into hash-routed pages — Discover home (featured sale + token grid with search/filter + quick-buy on each card), token detail pages, Launch, Portfolio (vesting), Governance, Treasury; provider key moved to a Network menu; sales created in-app persist to localStorage, appear on Discover, and open their token page (buyable via the same SaleContract flow). All section transaction logic preserved verbatim; verified visually on all pages + mobile against live preprod and redeployed to Pages. Full just build/test re-run at this commit.
