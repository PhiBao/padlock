import {
  acceptDraftParts,
  createProposalParts,
  createStakePositionParts,
  daoSettingsToData,
  endProposalParts,
  endVotingStageParts,
  launchParts,
  nftNameFromRef,
  pollEffectScript,
  pollEffectWithdrawalRedeemer,
  proposalScript,
  type ProposalDatum,
  type ProposalThresholds,
  type ProposalTimingConfig,
  type SettingsDatum,
  settingsScript,
  SETTINGS_TOKEN_NAME,
  slotStart,
  stakeScript,
  type StakePositionDatum,
  tallyParts,
  voteParts,
  voteScript,
} from "@contracts-library/meshjs";
import {
  type BuiltTx,
  type Data,
  deserializeDatum,
  mConStr0,
  type PlutusScript,
  resolveScriptHash,
  type TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";

import type { SaleProvider } from "./sale.js";

// Padlock governance (contracts-library DAO + Settings, beta).
//
// Composition proven by the T04 devnet spike (treasury.integration.test.ts):
// - DAO thresholds/timings live in a Settings instance whose applier is a
//   team key (bootstrap trust: a script applier there would be circular,
//   since the DAO validators are parameterized by that instance's policy).
// - The *protocol* settings instance (sale pause flag etc.) has the DAO's
//   poll-effect script as applier. It can only launch inside a closing-poll
//   transaction and its changes only apply inside one — see
//   `endProposalWithSettingsLaunch` / `endProposalWithSettingsApply`.

export type DaoScripts = {
  settingsScript: PlutusScript;
  settingsPolicy: string;
  settingsAddress: string;
  stakeScript: PlutusScript;
  proposalScript: PlutusScript;
  voteScript: PlutusScript;
  proposalPolicy: string;
  pollEffect: PlutusScript;
  pollEffectHash: string;
  daoParams: {
    stakeTokenPolicy: string;
    stakeTokenName: string;
    settingsPolicy: string;
    settingsTokenName: string;
  };
};

export function deriveDaoScripts(input: {
  stakeTokenPolicy: string;
  stakeTokenNameHex: string;
  settingsSeed: { txHash: string; outputIndex: number };
  proposerPkh: string;
  applyDelay: number;
  settingsAddress: string;
}): DaoScripts {
  const settingsScr = settingsScript({
    seedUtxo: input.settingsSeed,
    proposeAuth: { kind: "key", hash: input.proposerPkh },
    applyAuth: { kind: "key", hash: input.proposerPkh },
    applyDelay: input.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const settingsPolicy = resolveScriptHash(settingsScr.code, settingsScr.version);
  const daoParams = {
    stakeTokenPolicy: input.stakeTokenPolicy,
    stakeTokenName: input.stakeTokenNameHex,
    settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const stakeScr = stakeScript(daoParams);
  const proposalScr = proposalScript(daoParams);
  const voteScr = voteScript(daoParams);
  const proposalPolicy = resolveScriptHash(proposalScr.code, proposalScr.version);
  const pollEffect = pollEffectScript({ proposalPolicy });
  return {
    settingsScript: settingsScr,
    settingsPolicy,
    settingsAddress: input.settingsAddress,
    stakeScript: stakeScr,
    proposalScript: proposalScr,
    voteScript: voteScr,
    proposalPolicy,
    pollEffect,
    pollEffectHash: resolveScriptHash(pollEffect.code, pollEffect.version),
    daoParams,
  };
}

export function daoSettingsDatum(
  s: DaoScripts,
  thresholds: ProposalThresholds,
  timings: ProposalTimingConfig,
): Data {
  return daoSettingsToData({
    thresholds,
    timings,
    stakeValidator: resolveScriptHash(s.stakeScript.code, s.stakeScript.version),
    proposalValidator: s.proposalPolicy,
    voteValidator: resolveScriptHash(s.voteScript.code, s.voteScript.version),
  });
}

// ---------------------------------------------------------------- decoders

type Plu = {
  constructor?: number | bigint;
  fields?: Plu[];
  int?: number | bigint;
  bytes?: string;
  list?: Plu[];
};

const constrIdx = (v: Plu | undefined) =>
  typeof v?.constructor === "number" || typeof v?.constructor === "bigint"
    ? Number(v.constructor)
    : -1;

function listOf(v: Plu | undefined): Plu[] {
  if (!v) return [];
  if (Array.isArray(v)) return v as unknown as Plu[];
  return v.list ?? [];
}

function credFromPlu(v: Plu): { kind: "key" | "script"; hash: string } {
  return {
    kind: constrIdx(v) === 0 ? "key" : "script",
    hash: v.fields?.[0]?.bytes ?? "",
  };
}

export function decodeStakeDatum(cbor: string): StakePositionDatum {
  const j = deserializeDatum<Plu>(cbor);
  const [ownerF, delegateeF, locksF] = j.fields ?? [];
  const delegatee =
    constrIdx(delegateeF) === 0 && delegateeF?.fields?.[0]
      ? credFromPlu(delegateeF.fields[0])
      : null;
  return {
    owner: credFromPlu(ownerF!),
    delegatee,
    locks: listOf(locksF).map((l) => ({
      proposalId: l.fields?.[0]?.bytes ?? "",
      unlockTime: Number(l.fields?.[1]?.int ?? 0),
      stake: BigInt(l.fields?.[2]?.int ?? 0),
    })),
  };
}

export function decodeProposalDatum(cbor: string): ProposalDatum {
  const j = deserializeDatum<Plu>(cbor);
  const [thr, tim, start, statusF, resultsF] = j.fields ?? [];
  const ints = (v: Plu | undefined) =>
    (v?.fields ?? []).map((f) => BigInt(f.int ?? 0));
  const [create, cosign, accept, vote, execute] = ints(thr);
  const [draftLength, votingLength, tallyLength] = (tim?.fields ?? []).map(
    (f) => Number(f.int ?? 0),
  );
  let status: ProposalDatum["status"];
  const alt = constrIdx(statusF);
  if (alt === 0)
    status = {
      kind: "Draft",
      cosigningStake: BigInt(statusF?.fields?.[0]?.int ?? 0),
    };
  else if (alt === 1) status = { kind: "Voting" };
  else
    status = {
      kind: "Tally",
      votes: listOf(statusF?.fields?.[0]).map((v2) => BigInt(v2.int ?? 0)),
    };
  return {
    thresholds: { create, cosign, accept, vote, execute },
    timingConfig: { draftLength, votingLength, tallyLength },
    startTime: Number(start?.int ?? 0),
    status,
    results: listOf(resultsF).map((r) => r.bytes ?? ""),
  };
}

function pluToData(v: Plu): Data {
  if (v.int !== undefined) return BigInt(v.int);
  if (v.bytes !== undefined) return v.bytes;
  if (v.list !== undefined) return v.list.map(pluToData) as Data;
  const alt = constrIdx(v);
  if (alt >= 0)
    return { alternative: alt, fields: (v.fields ?? []).map(pluToData) } as Data;
  return mConStr0([]);
}

export function decodeSettingsDatum(cbor: string): SettingsDatum {
  const j = deserializeDatum<Plu>(cbor);
  const [current, next, nextApply] = j.fields ?? [];
  const opt = (f: Plu | undefined) =>
    constrIdx(f) === 0 ? (f?.fields?.[0] ?? null) : null;
  const nextVal = opt(next);
  const nextApplyVal = opt(nextApply);
  return {
    current: pluToData(current!),
    next: nextVal ? pluToData(nextVal) : null,
    nextApply:
      nextApplyVal?.int !== undefined ? Number(nextApplyVal.int) : null,
  };
}

// ------------------------------------------------------------- transactions

export type DaoContext = {
  provider: SaleProvider;
  builder: TxBuilder;
  scripts: DaoScripts;
  thresholds: ProposalThresholds;
  timings: ProposalTimingConfig;
};

export async function launchDaoSettings(
  ctx: DaoContext,
  input: { wallet: TxWallet; proposerPkh: string; seedUtxo: UTxO },
): Promise<BuiltTx> {
  const parts = launchParts({
    script: ctx.scripts.settingsScript,
    seedUtxo: input.seedUtxo,
    datum: {
      current: daoSettingsDatum(ctx.scripts, ctx.thresholds, ctx.timings),
      next: null,
      nextApply: null,
    },
    applyAuth: { kind: "key", hash: input.proposerPkh },
    networkId: 0,
    minUtxoLovelace: 3_000_000n,
  });
  return ctx.builder.build(parts, { payer: input.wallet });
}

export async function createStakePositionTx(
  ctx: DaoContext,
  input: {
    wallet: TxWallet;
    ownerPkh: string;
    seedUtxo: UTxO;
    stakeUnit: string;
    amount: bigint;
  },
): Promise<BuiltTx> {
  const parts = createStakePositionParts({
    script: ctx.scripts.stakeScript,
    seedUtxo: input.seedUtxo,
    owner: { keyHash: input.ownerPkh },
    datum: {
      owner: { kind: "key", hash: input.ownerPkh },
      delegatee: null,
      locks: [],
    },
    stakedTokens: [{ unit: input.stakeUnit, quantity: input.amount.toString() }],
    networkId: 0,
  });
  return ctx.builder.build(parts, { payer: input.wallet });
}

export function proposalPhases(datum: ProposalDatum) {
  const draftEnd = datum.startTime + datum.timingConfig.draftLength;
  const votingEnd = draftEnd + datum.timingConfig.votingLength;
  const tallyEnd = votingEnd + datum.timingConfig.tallyLength;
  return { draftEnd, votingEnd, tallyEnd };
}

/** Create-proposal tx parts (stake continuation = push(input.locks, lock)). */
export function createProposalTxParts(
  ctx: DaoContext,
  input: {
    stakeUtxo: UTxO;
    stakeDatum: StakePositionDatum;
    settingsUtxo: UTxO;
    validFrom: number;
    validUntil: number;
    stakeAmount: bigint;
  },
) {
  const proposalId = nftNameFromRef(input.stakeUtxo.input);
  const proposalDatum: ProposalDatum = {
    thresholds: ctx.thresholds,
    timingConfig: ctx.timings,
    startTime: input.validUntil,
    status: { kind: "Draft", cosigningStake: input.stakeAmount },
    results: [ctx.scripts.pollEffectHash],
  };
  return {
    proposalId,
    proposalDatum,
    parts: createProposalParts({
      proposalScript: ctx.scripts.proposalScript,
      stakeScript: ctx.scripts.stakeScript,
      stakeUtxo: input.stakeUtxo,
      stakeDatum: {
        ...input.stakeDatum,
        locks: [
          {
            proposalId,
            unlockTime: input.validUntil + ctx.timings.draftLength,
            stake: input.stakeAmount,
          },
          ...input.stakeDatum.locks,
        ],
      },
      settingsUtxo: input.settingsUtxo,
      proposalDatum,
      validFrom: input.validFrom,
      validUntil: input.validUntil,
      networkId: 0,
    }),
  };
}

export function acceptDraftTxParts(
  ctx: DaoContext,
  input: { proposalUtxo: UTxO; datum: ProposalDatum; validFrom: number },
) {
  return acceptDraftParts({
    script: ctx.scripts.proposalScript,
    proposalUtxo: input.proposalUtxo,
    datum: input.datum,
    continuationDatum: { ...input.datum, status: { kind: "Voting" } },
    validFrom: input.validFrom,
  });
}

/**
 * Vote tx parts. The voter's stake continuation must be
 * prune_expired(input.locks, now) ++ [voteLock] with the lock's proposalId
 * the proposal token NAME (not the full unit).
 */
export function voteTxParts(
  ctx: DaoContext,
  input: {
    stakeUtxo: UTxO;
    stakeDatum: StakePositionDatum;
    proposalUtxo: UTxO;
    proposalDatum: ProposalDatum;
    settingsUtxo: UTxO;
    voterPkh: string;
    proposalName: string;
    stakeAmount: bigint;
    validFrom: number;
  },
) {
  const { votingEnd } = proposalPhases(input.proposalDatum);
  return voteParts({
    voteScript: ctx.scripts.voteScript,
    stakeScript: ctx.scripts.stakeScript,
    stakeUtxo: input.stakeUtxo,
    stakeDatum: {
      ...input.stakeDatum,
      locks: [
        ...input.stakeDatum.locks.filter(
          (l) => l.unlockTime > input.validFrom,
        ),
        {
          proposalId: input.proposalName,
          unlockTime: votingEnd,
          stake: input.stakeAmount,
        },
      ],
    },
    proposalUtxo: input.proposalUtxo,
    proposalDatum: input.proposalDatum,
    settingsUtxo: input.settingsUtxo,
    voteDatum: {
      stakeOwner: { kind: "key", hash: input.voterPkh },
      proposal: input.proposalName,
      votedOption: 0,
      stake: input.stakeAmount,
    },
    validFrom: input.validFrom,
    networkId: 0,
  });
}

export function endVotingTxParts(
  ctx: DaoContext,
  input: { proposalUtxo: UTxO; datum: ProposalDatum; validFrom: number },
) {
  return endVotingStageParts({
    script: ctx.scripts.proposalScript,
    proposalUtxo: input.proposalUtxo,
    datum: input.datum,
    continuationDatum: {
      ...input.datum,
      status: { kind: "Tally", votes: [0n] },
    },
    validFrom: input.validFrom,
  });
}

export function tallyTxParts(
  ctx: DaoContext,
  input: {
    proposalUtxo: UTxO;
    datum: ProposalDatum;
    settingsUtxo: UTxO;
    voteUtxo: UTxO;
    ownerAddress: string;
    optionVotes: bigint[];
    validFrom: number;
  },
) {
  return tallyParts({
    script: ctx.scripts.proposalScript,
    proposalUtxo: input.proposalUtxo,
    settingsUtxo: input.settingsUtxo,
    datum: input.datum,
    continuationDatum: {
      ...input.datum,
      status: { kind: "Tally", votes: input.optionVotes },
    },
    voteScript: ctx.scripts.voteScript,
    votes: [{ voteUtxo: input.voteUtxo, ownerAddress: input.ownerAddress }],
    validFrom: input.validFrom,
  });
}

/**
 * EndProposal parts with the poll-effect withdrawal. When a settings
 * launch/apply shares the transaction, pass `manual` authorizer there —
 * exactly one withdrawal per script may appear in a transaction.
 */
export function endProposalTxParts(
  ctx: DaoContext,
  input: { proposalUtxo: UTxO; datum: ProposalDatum; validFrom: number },
) {
  return endProposalParts({
    script: ctx.scripts.proposalScript,
    proposalUtxo: input.proposalUtxo,
    datum: input.datum,
    validFrom: input.validFrom,
    winnerEffect: { script: ctx.scripts.pollEffect },
  });
}

export function pollEffectAuthorizer(scripts: DaoScripts) {
  return {
    scriptCbor: scripts.pollEffect.code,
    version: "V3" as const,
    redeemer: pollEffectWithdrawalRedeemer(),
  };
}

export { slotStart };
export type { ProposalThresholds, ProposalTimingConfig };
