# Padlock governance — behaviour spec

Composition (proven on devnet by the T04 spike, `treasury.integration.test.ts`):

- **DAO settings instance** (contracts-library Settings): `current` holds
  `DaoSettings` (thresholds, timings, sibling validator hashes). Proposer and
  applier are the team key — a documented bootstrap trust: the DAO validators
  are parameterised by this instance's policy, so a script applier there
  would be circular. Changing thresholds requires the team key after the
  timelock delay; this is disclosed in the README's trust model.
- **Protocol settings instance**: `current` holds `{ pause_protocol }` read
  by the sale validator on every Buy. Applier is the DAO poll-effect script.
  It launches only inside a poll-closing transaction (the mint requires the
  applier's authorization, which exists only there) and changes apply only
  inside a closing transaction whose winner is the poll effect — the DAO
  literally cannot be bypassed for protocol parameters.
- **Treasury**: contracts-library smart wallet. M-of-N floor from a settings
  instance (members + threshold); spenders map pins a lovelace-spending-limit
  script (bound in its parameters). Deposits are open (no depositor scripts);
  spends need the floor signatures AND the limit script's withdraw-0.

Phase timing (all POSIX ms, validity bounds are the clock):
draft ends at `start + draftLength`; voting ends at `+ votingLength`;
tally ends at `+ tallyLength`. EndProposal requires lower bound ≥ tally end
and, when a strict winner clears the execute threshold, the winner effect's
withdrawal in the same transaction.

Stake locks: create prepends `push(locks, newLock)` (no pruning); vote
continuation is `prune_expired(locks, now) ++ [voteLock]`; a voter holding
any lock for the same proposal cannot vote (`has_proposal` check) — the
creator votes via a separate, lock-free position.

Known limits (disclosed): pre-audit beta library; DAO-settings applier is a
single team key; treasury admin for permission updates is a team key in the
MVP (spending itself is policy-bound regardless of admin).
