# BUILD.md — entry point (Padlock, Cardano DevX Hackathon)

## One-sentence identity

**Padlock — launch your Cardano token, vest every allocation, and govern the treasury, in one preprod flow, in minutes.** (Shorthand judge sentence: "the launchpad Cardano never had.")

## Deadline and timezone

- **Final submission: Dec 13, 18:00 UTC.** Only the submitted commit SHA is judged.
- Kickoff form: Dec 10, 12:00–23:59 UTC (team name, every member name+email, repo URL).
- Business phase: Dec 14 pre-screen; Dec 15 shortlist calls (~20 min, organizer-recorded) or pitch-PDF upload to repo by 18:00 UTC (only accepted post-deadline change).
- Winners notified by Dec 20, 18:00 UTC; claim by Dec 28, 12:00 UTC.

## Rules that can disqualify us (conservative reading)

1. Repo created after Dec 10, 12:00 UTC, public from creation; **first commit = cardano-init-generated project**.
2. Strict fresh build: no pre-hackathon code moved into a fresh repo.
3. `just build` + `just test` pass (incl. devnet e2e) + team-written validator tests.
4. Validators deployed to **preprod**; script addresses + policy IDs in README; README also lists team + overview.
5. Frontend runs on preprod with **one documented command**, `.env.example`, user-supplied provider key (Blockfrost or Koios).
6. Eligibility: 18+, no Singapore residents/citizens, no sanctioned-jurisdiction wallets, no prior Cardano-hackathon winners on the team.
7. No reviewer-manipulation content anywhere in the repo.
8. Only new work judged — identify all reused OSS.

## Package file list

- `BUILD.md` (this file) — identity, deadlines, DQ rules, loop.
- `ARCHITECTURE.md` — components, data flow, backend decision, stack, layout, responsibilities, env names, deploy target.
- `DECISIONS.md` — every settled decision + rejected alternatives. Follow it; do not re-decide.
- `DESIGN.md` — direction, tokens, key screens (prose), anti-slop rules.
- `TASKS.md` — ordered tasks T01–T20. One task = one commit `T<id>: <goal>`.
- `submission/` (created in T20) — `SUBMISSION.md`, `QA.md`, `CHECKLIST.md`. Drafts only.

## Build loop (per task, in order)

1. Read this package (`BUILD` → `ARCHITECTURE` → `DECISIONS` → `DESIGN` → `TASKS`) before T01 and after any context reset.
2. Check dependencies done. Implement only the task's files. Follow `DECISIONS.md` exactly.
3. Run its Verify commands; satisfy every Done-when assertion.
4. Commit as `T<id>: <goal>` (small, meaningful history — never squash to one commit).
5. Mark done in `TASKS.md` with one notable-outcome line.
6. Rules: no new dependencies a task doesn't name; never stub/fake the sale, vesting, DAO, or proof tx; fixtures only where a task allows; never print/log/commit secrets (`.env` stays untracked); **never submit/register/publish/upload or call submission tools** — stop at Gate 3 drafts.
7. Stop and ask (with what was tried, exact error, options) when: a verify fails after 3 genuine fixes; an SDK behaves differently than planned; a task needs a decision/contract/schema/dependency change; anything touches keys/signing/auth/money beyond the plan. Otherwise keep going — do not propose scope cuts.

## Full scope gets built

Scope is set by product quality, not time. Non-goals in `DECISIONS.md` are excluded for identity reasons, not speed. Build all in-scope items.
