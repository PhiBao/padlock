# DESIGN.md — Padlock design direction (prose spec, no mockups)

## Direction

- **Audience:** a 2–4-person token team launching this week; crypto-literate, design-impatient, terrified of misconfigured money flows.
- **Personality:** mission control, not admin panel. Countdown urgency, manifest precision, telemetry honesty. Every number shows its provenance (confirmed onchain vs computed display).
- **Visual language:** dark ink console, hairline rules, tabular numerals, status beacons (armed/live/settled/recoverable), one signal-gold accent reserved for irreversible actions. Density: manifest-dense on desktop, single-column launch sequence on mobile.
- **Typography:** grotesk display for headings and countdown figures; mono for all hashes, addresses, amounts, slots. Scale: display / lead / section / body / caption / micro-label — six steps, no more. Tabular figures everywhere money appears.
- **Layout:** one guided spine — Launch → Sale → Vesting → Treasury/Govern — with a persistent telemetry strip (cap filled, vesting released, proposal stage, treasury balance). No sidebar nav, no dashboard grid, no settings pages beyond the governed-settings flow itself.
- **Motion:** communicates state change only (purchase confirmed, vesting advanced, proposal staged→live, timelock counting). Fully legible with motion disabled.
- **References (process, per AGENTS.md §§4–8):** apply taste-skill principles (one system, real content, browser-verified) at build; consult Inspo for mission-control/telemetry composition (launch consoles, block explorers, flight manifests) — reference-informed originality, never copied identity.

## Tokens (exact values set in T17, recorded here)

- Color: ink background scale (3 steps), paper text scale (3 steps), signal gold (actions of consequence only), confirm green / warn amber / fault red (states only, never decoration). No gradients except possibly a single countdown glow — earn it or cut it.
- Type: display grotesk + mono pairing above; line-length capped for humans, uncapped for hashes (truncated middle with copy).
- Spacing/radius: 4pt base grid; radius small (2–6px) — hardware, not bubbles. Borders do the separating, not shadows.
- Motion: 120–200ms state transitions, one easing; countdown ticks without layout shift.

## Key screens (build exactly this behaviour and hierarchy)

1. **Launch manifest (create sale).** Hierarchy: identity line → sale terms (price, cap, allowlist, deadlines, vesting template, fee) → treasury destination → review-with-consequences → deploy. States: draft, validating (builder-side term checks with plain-language errors), deploying, live-with-address. Empty: first-run explains the four downstream facts creation commits to. Error: any invalid term blocks deploy with the exact offending field.
2. **Sale board (buy).** Hierarchy: countdown + cap meter → price and allocation math (max receivable, vesting preview) → allowlist status → contribute CTA → proof (tx + position). States: upcoming/live/settled/cancelled; contributor views (eligible, contributed, refundable). Never show a buy button that cannot validate.
3. **Vesting positions.** Hierarchy: per-position released vs locked with timeline → claim CTA (exact claimable) → locker-recovery countdown where applicable. States: nothing-vested-yet (with next-unlock time), partial, fully claimed, recoverable. Amounts labelled confirmed vs projected.
4. **Treasury + governance.** Hierarchy: treasury holdings → active proposals with stage + threshold progress → vote CTA → timelocked settings queue → execution proof. States: no-proposals (with create path), voting, timelock-counting, executed, failed-quorum. Settings changes visibly wait out their delay.
5. **Proof rail (README + in-app).** Above-fold: live app link, 60-second try path, script addresses, policy IDs, explorer tx links. In-app: every money screen links its onchain evidence.

## Anti-slop rules (binding)

No generic SaaS chrome, framework-default aesthetics, bento grids, glassmorphism, purple gradients, hero-plus-three-cards, decorative animation, or dashboard-without-justification. If a screen looks assemblable from a component library, redesign the composition (hierarchy/spacing/typography first, never decoration). Favicon and mark ship in T18 — no globe/spark defaults.
