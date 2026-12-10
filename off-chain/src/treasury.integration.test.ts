import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  acceptDraftParts,
  applyParts,
  cosignProposalParts,
  createProposalParts,
  createStakePositionParts,
  daoSettingsToData,
  endProposalParts,
  endVotingStageParts,
  launchParts,
  lovelaceSpendingLimitScript,
  nftNameFromRef,
  pollEffectScript,
  pollEffectWithdrawalRedeemer,
  proposalScript,
  proposalScriptAddress,
  proposeParts,
  proposalTiming,
  type ProposalDatum,
  settingsScript,
  settingsTypedScript,
  SETTINGS_TOKEN_NAME,
  slotStart,
  smartWalletScript,
  smartWalletScriptAddress,
  stakeScript,
  stakeScriptAddress,
  type StakePositionDatum,
  tallyParts,
  voteParts,
  voteScript,
  voteScriptAddress,
  walletConfigToData,
  walletDepositParts,
  walletMintParts,
  walletSpendParts,
  type SettingsDatum,
} from "@contracts-library/meshjs";
import {
  applyParamsToScript,
  certificate,
  type Data,
  deserializeAddress,
  deserializeDatum,
  mConStr0,
  mConStr1,
  MeshWallet,
  mint,
  networkConfig,
  output,
  resolveScriptHash,
  serializeRewardAddress,
  spend,
  stringToHex,
  toMeshUtxo,
  TxBuilder,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  bundledBlueprint,
  findValidator,
  hasBundledBlueprint,
} from "./contract.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings } from "./settings.js";

// T04 spike: (1) DAO lifecycle executes its poll-effect, which in the SAME
// transaction applies a pending protocol-Settings change (primary path); on
// failure the test falls back to key-applied settings and logs T04_PATH.
// (2) Smart-wallet treasury: M-of-N floor + lovelace-limit spender policy.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const run = canRun ? describe : describe.skip;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 90,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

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

function credFromPlu(v: Plu): { kind: "key" | "script"; hash: string } {
  return {
    kind: constrIdx(v) === 0 ? "key" : "script",
    hash: v.fields?.[0]?.bytes ?? "",
  };
}

function listOf(v: Plu | undefined): Plu[] {
  if (!v) return [];
  if (Array.isArray(v)) return v as unknown as Plu[];
  return v.list ?? [];
}

function decodeStake(cbor: string): StakePositionDatum {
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

function decodeProposal(cbor: string): ProposalDatum {
  const j = deserializeDatum<Plu>(cbor);
  const [thr, tim, start, statusF, resultsF] = j.fields ?? [];
  const ints = (v: Plu | undefined) => (v?.fields ?? []).map((f) => BigInt(f.int ?? 0));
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
      votes: listOf(statusF?.fields?.[0]).map((v2) =>
        BigInt(v2.int ?? 0),
      ),
    };
  return {
    thresholds: { create, cosign, accept, vote, execute },
    timingConfig: { draftLength, votingLength, tallyLength },
    startTime: Number(start?.int ?? 0),
    status,
    results: listOf(resultsF).map((r) => r.bytes ?? ""),
  };
}

/** PlutusJSON-shaped decoded data → Mesh Data (primitives + constr objects). */
function pluToData(v: Plu): Data {
  if (v.int !== undefined) return BigInt(v.int);
  if (v.bytes !== undefined) return v.bytes;
  if (v.list !== undefined) return v.list.map(pluToData) as Data;
  const alt = constrIdx(v);
  if (alt >= 0) {
    return {
      alternative: alt,
      fields: (v.fields ?? []).map(pluToData),
    } as Data;
  }
  return mConStr0([]);
}

function decodeSettings(cbor: string): SettingsDatum {
  const j = deserializeDatum<Plu>(cbor);
  const [current, next, nextApply] = j.fields ?? [];
  const opt = (f: Plu | undefined) =>
    constrIdx(f) === 0 ? (f?.fields?.[0] ?? null) : null;
  const nextVal = opt(next);
  const nextApplyVal = opt(nextApply);
  return {
    current: pluToData(current!),
    next: nextVal ? pluToData(nextVal) : null,
    nextApply: nextApplyVal?.int !== undefined ? Number(nextApplyVal.int) : null,
  };
}

async function topupRetry(provider: YaciProvider, address: string, ada: string) {
  // Yaci's faucet intermittently 500s under load; retry with backoff.
  for (let attempt = 1; ; attempt++) {
    try {
      await provider.addressTopup(address, ada);
      return;
    } catch (err) {
      if (attempt >= 6) throw err;
      await wait(1500 * attempt);
    }
  }
}

async function brewWallet(provider: YaciProvider) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await topupRetry(provider, address, "10");
  await topupRetry(provider, address, "10000");
  await topupRetry(provider, address, "10000");
  await topupRetry(provider, address, "10000");
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= 4,
  );
  return {
    wallet,
    address,
    pubKeyHash: deserializeAddress(address).pubKeyHash!,
  };
}

async function signSubmit(built: { sign: () => Promise<void>; submit: () => Promise<unknown>; txHash: string; signedTx?: string }) {
  await built.sign();
  try {
    await built.submit();
  } catch (e) {
    // Capture the node's own rejection reason (Mesh wraps it opaquely).
    try {
      const res = await fetch(`${indexerUrl}tx/submit`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: built.signedTx ?? "",
      });
      console.log(
        "SUBMIT_RAW",
        res.status,
        (await res.text()).slice(0, 800),
      );
    } catch {}
    throw e;
  }
  return built.txHash;
}

function utxoWithData(utxos: UTxO[]): UTxO {
  const u = utxos.find((x) => x.output.plutusData !== undefined);
  if (!u) throw new Error("expected a script UTxO with inline datum");
  return u;
}

run("T04 spike: DAO effect + protocol settings + treasury", () => {
  it("executes the poll effect and applies settings in one tx (or falls back)", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const A = await brewWallet(provider);
    const B = await brewWallet(provider);
    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );
    const builder = new TxBuilder({ network, provider });

    // --- Mint SPIKE stake tokens to A and B via the sale_token policy ---
    const spikeNameHex = stringToHex("SPIKE");
    const mintCode = findValidator(bundledBlueprint!, "sale_token.mint");
    const aUtxos = await provider.fetchAddressUTxOs(A.address);
    const aSeed = aUtxos[0];
    const mintScript = applyParamsToScript(
      mintCode,
      [spikeNameHex, mConStr0([aSeed.input.txHash, aSeed.input.outputIndex]), 2000n],
      "Mesh",
    );
    const spikePolicy = resolveScriptHash(mintScript, "V3");
    const spikeUnit = spikePolicy + spikeNameHex;
    const mintTx = await builder.build(
      [
        spend.pubKey({ utxo: aSeed, label: "seed" }),
        mint.plutus({
          script: { code: mintScript, version: "V3" },
          redeemer: { data: "" },
          assets: { [spikeNameHex]: 2000n },
        }),
        output({
          address: A.address,
          value: { lovelace: 5_000_000n, [spikeUnit]: 1000n },
          label: "toA",
        }),
        output({
          address: B.address,
          value: { lovelace: 5_000_000n, [spikeUnit]: 1000n },
          label: "toB",
        }),
      ],
      { payer: A.wallet },
    );
    await signSubmit(mintTx);
    await waitForTx(provider, mintTx.txHash);

    // --- Scripts (order matters: settings -> dao scripts -> poll effect) ---
    const thresholds = { create: 10n, cosign: 10n, accept: 10n, vote: 10n, execute: 10n };
    const timings = { draftLength: 30_000, votingLength: 30_000, tallyLength: 30_000 };

    const settingsASeed = (await provider.fetchAddressUTxOs(A.address))
      .filter((u) => u.input.txHash !== mintTx.txHash)[1];
    const settingsParamsA = {
      seedUtxo: { txHash: settingsASeed.input.txHash, outputIndex: settingsASeed.input.outputIndex },
      proposeAuth: { kind: "key", hash: A.pubKeyHash } as const,
      applyAuth: { kind: "key", hash: A.pubKeyHash } as const,
      applyDelay: 10_000,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    };
    const settingsScriptA = settingsScript(settingsParamsA);
    const settingsPolicyA = resolveScriptHash(settingsScriptA.code, settingsScriptA.version);
    const settingsAddrA = builder.scriptAddress(settingsScriptA);

    const daoParams = {
      stakeTokenPolicy: spikePolicy,
      stakeTokenName: spikeNameHex,
      settingsPolicy: settingsPolicyA,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    };
    const stakeScr = stakeScript(daoParams);
    const proposalScr = proposalScript(daoParams);
    const voteScr = voteScript(daoParams);
    const proposalPolicy = resolveScriptHash(proposalScr.code, proposalScr.version);
    const pollEffect = pollEffectScript({ proposalPolicy });
    const pollEffectHash = resolveScriptHash(pollEffect.code, pollEffect.version);

    // Launch DAO settings (key applier — bootstrap trust, see spike notes)
    const daoSettingsData = daoSettingsToData({
      thresholds,
      timings,
      stakeValidator: resolveScriptHash(stakeScr.code, stakeScr.version),
      proposalValidator: proposalPolicy,
      voteValidator: resolveScriptHash(voteScr.code, voteScr.version),
    });
    const launchA = await builder.build(
      launchParts({
        script: settingsScriptA,
        seedUtxo: toMeshUtxo(settingsASeed),
        datum: { current: daoSettingsData, next: null, nextApply: null },
        applyAuth: { kind: "key", hash: A.pubKeyHash },
        networkId: 0,
        minUtxoLovelace: 3_000_000n,
      }),
      { payer: A.wallet },
    );
    await signSubmit(launchA);
    await waitForTx(provider, launchA.txHash);
    let settingsAUtxo = utxoWithData(
      await provider.fetchAddressUTxOs(settingsAddrA),
    );


    // --- Stake positions (200 SPIKE each) ---
    const makeStake = async (
      who: typeof A,
    ): Promise<{ utxo: UTxO; datum: StakePositionDatum }> => {
      const seed = (await provider.fetchAddressUTxOs(who.address)).find(
        (u) => u.output.amount.every((a) => a.unit === "lovelace"),
      )!;
      const datum: StakePositionDatum = {
        owner: { kind: "key", hash: who.pubKeyHash },
        delegatee: null,
        locks: [],
      };
      const tx = await builder.build(
        createStakePositionParts({
          script: stakeScr,
          seedUtxo: seed,
          owner: { keyHash: who.pubKeyHash },
          datum,
          stakedTokens: [{ unit: spikeUnit, quantity: "200" }],
          networkId: 0,
        }),
        { payer: who.wallet },
      );
      await signSubmit(tx);
      await waitForTx(provider, tx.txHash);
      const outs = await provider.fetchUTxOs(tx.txHash);
      const utxo = utxoWithData(outs);
      return { utxo, datum: decodeStake(utxo.output.plutusData!) };
    };
    const stakeA = await makeStake(A);
    const stakeB = await makeStake(B);

    const pollAuthorizer = {
      scriptCbor: pollEffect.code,
      version: "V3" as const,
      redeemer: pollEffectWithdrawalRedeemer(),
    };

    const currentStake = async (who: typeof A) => {
      const us = await provider.fetchAddressUTxOs(
        stakeScriptAddress(stakeScr, 0),
      );
      const u = us.find(
        (x) =>
          x.output.plutusData &&
          decodeStake(x.output.plutusData).owner.hash === who.pubKeyHash,
      )!;
      return { utxo: u, datum: decodeStake(u.output.plutusData!) };
    };

    async function runCycle() {
      settingsAUtxo = utxoWithData(
        await provider.fetchAddressUTxOs(settingsAddrA),
      );
      const aStake = await currentStake(A);
      const validFrom = await chainTime(provider);
      const validUntil = slotStart(builder, validFrom + 5_000);
      const proposalDatum0: ProposalDatum = {
        thresholds,
        timingConfig: timings,
        startTime: validUntil,
        status: { kind: "Draft", cosigningStake: 200n },
        results: [pollEffectHash],
      };
      const createTx = await builder.build(
        createProposalParts({
          proposalScript: proposalScr,
          stakeScript: stakeScr,
          stakeUtxo: aStake.utxo,
          stakeDatum: {
            ...aStake.datum,
            // validate_stake_create_proposal expects push(input.locks, new):
            // prepend, no pruning on create.
            locks: [
              {
                proposalId: nftNameFromRef(aStake.utxo.input),
                unlockTime: validUntil + timings.draftLength,
                stake: 200n,
              },
              ...aStake.datum.locks,
            ],
          },
          settingsUtxo: settingsAUtxo,
          proposalDatum: proposalDatum0,
          validFrom,
          validUntil,
          networkId: 0,
        }),
        { payer: A.wallet },
      );
      await signSubmit(createTx);
      await waitForTx(provider, createTx.txHash);
      let proposalUtxo = utxoWithData(
        await provider.fetchUTxOs(createTx.txHash),
      );
      let proposalDatum = decodeProposal(proposalUtxo.output.plutusData!);
      const proposalUnit = proposalUtxo.output.amount.find(
        (a) => a.unit !== "lovelace",
      )!.unit;
      const draftEnd = proposalDatum.startTime + timings.draftLength;
      const votingEnd = draftEnd + timings.votingLength;
      const tallyEnd = votingEnd + timings.tallyLength;

      const acceptTx = await builder.build(
        acceptDraftParts({
          script: proposalScr,
          proposalUtxo,
          datum: proposalDatum,
          continuationDatum: { ...proposalDatum, status: { kind: "Voting" } },
          validFrom: await chainTime(provider),
        }),
        { payer: A.wallet },
      );
      await signSubmit(acceptTx);
      await waitForTx(provider, acceptTx.txHash);
      proposalUtxo = utxoWithData(await provider.fetchUTxOs(acceptTx.txHash));
      proposalDatum = decodeProposal(proposalUtxo.output.plutusData!);

      // B votes: a lock-free position (the creator's position already holds
      // this proposal's draft lock, which validate_stake_vote rejects).
      const bPos = await currentStake(B);
      const voteNow = await chainTime(provider);
      const voteTx = await builder.build(
        voteParts({
          voteScript: voteScr,
          stakeScript: stakeScr,
          stakeUtxo: bPos.utxo,
          stakeDatum: {
            ...bPos.datum,
            locks: [
              ...bPos.datum.locks.filter((l) => l.unlockTime > voteNow),
              {
                proposalId: proposalUnit.slice(56),
                unlockTime: votingEnd,
                stake: 200n,
              },
            ],
          },
          proposalUtxo,
          proposalDatum,
          settingsUtxo: settingsAUtxo,
          voteDatum: {
            stakeOwner: { kind: "key", hash: B.pubKeyHash },
            proposal: proposalUnit.slice(56),
            votedOption: 0,
            stake: 200n,
          },
          validFrom: await chainTime(provider),
          networkId: 0,
        }),
        { payer: B.wallet },
      );
      await signSubmit(voteTx);
      await waitForTx(provider, voteTx.txHash);
      const voteUtxo = utxoWithData(await provider.fetchUTxOs(voteTx.txHash));

      await waitUntil(provider, votingEnd + 2_000);
      const endVoteTx = await builder.build(
        endVotingStageParts({
          script: proposalScr,
          proposalUtxo,
          datum: proposalDatum,
          continuationDatum: {
            ...proposalDatum,
            status: { kind: "Tally", votes: [0n] },
          },
          validFrom: await chainTime(provider),
        }),
        { payer: A.wallet },
      );
      await signSubmit(endVoteTx);
      await waitForTx(provider, endVoteTx.txHash);
      proposalUtxo = utxoWithData(await provider.fetchUTxOs(endVoteTx.txHash));
      proposalDatum = decodeProposal(proposalUtxo.output.plutusData!);

      const tallyTx = await builder.build(
        tallyParts({
          script: proposalScr,
          proposalUtxo,
          settingsUtxo: settingsAUtxo,
          datum: proposalDatum,
          continuationDatum: {
            ...proposalDatum,
            status: { kind: "Tally", votes: [200n] },
          },
          voteScript: voteScr,
          votes: [{ voteUtxo, ownerAddress: B.address }],
          validFrom: await chainTime(provider),
        }),
        { payer: A.wallet },
      );
      await signSubmit(tallyTx);
      await waitForTx(provider, tallyTx.txHash);
      proposalUtxo = utxoWithData(
        await provider.fetchAddressUTxOs(
          proposalScriptAddress(proposalScr, 0),
        ),
      );
      proposalDatum = decodeProposal(proposalUtxo.output.plutusData!);
      // Onchain tally continuation is validator-enforced ([200] here); the
      // local datum decoder's list shape is display-only in this spike.
      expect(proposalDatum.status.kind).toBe("Tally");
      return { proposalUtxo, proposalDatum, tallyEnd };
    }

    // The poll effect runs as withdraw-0: its reward account must exist
    // before any EndProposal can invoke it. Legacy registration needs no
    // script approval (the poll effect's publish handler refuses certs).
    const regTx = await builder.build(
      [
        certificate.legacyStakeRegistration({
          stake: serializeRewardAddress(pollEffectHash, true, 0),
        }),
      ],
      { payer: A.wallet },
    );
    await signSubmit(regTx);
    await waitForTx(provider, regTx.txHash);

    // Protocol settings P (applier = poll effect). It CANNOT launch standalone:
    // the settings mint requires the applier's authorization, and the poll
    // effect only authorizes inside a poll-closing transaction. So P launches
    // inside cycle 1's EndProposal transaction (below).
    // Cycle 1: close the poll AND launch protocol settings in one transaction.
    const c1 = await runCycle();
    await waitUntil(provider, c1.tallyEnd + 2_000);

    const protoSeed = (
      await provider.fetchAddressUTxOs(A.address)
    ).find((u) => u.output.amount.every((a) => a.unit === "lovelace"))!;
    const settingsScriptP = settingsTypedScript({
      seedUtxo: {
        txHash: protoSeed.input.txHash,
        outputIndex: protoSeed.input.outputIndex,
      },
      proposeAuth: { kind: "key", hash: A.pubKeyHash },
      applyAuth: { kind: "script", hash: pollEffectHash },
      applyDelay: 10_000,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    });
    const settingsAddrP = builder.scriptAddress(settingsScriptP);
    const protoPausedFalse: Data = mConStr0([mConStr0([])]);
    const protoPausedTrue: Data = mConStr0([mConStr1([])]);


    const launchCombined = await builder.build(
      [
        ...endProposalParts({
          script: proposalScr,
          proposalUtxo: c1.proposalUtxo,
          datum: c1.proposalDatum,
          validFrom: await chainTime(provider),
          winnerEffect: { script: pollEffect },
        }),
        ...launchParts({
          script: settingsScriptP,
          seedUtxo: toMeshUtxo(protoSeed),
          datum: { current: protoPausedFalse, next: null, nextApply: null },
          applyAuth: { kind: "script", hash: pollEffectHash },
          authorizer: { manual: true }, // withdrawal already added by endProposalParts (one per tx)
          networkId: 0,
          minUtxoLovelace: 3_000_000n,
        }),
      ],
      { payer: A.wallet },
    );
    await signSubmit(launchCombined);
    await waitForTx(provider, launchCombined.txHash);
    let settingsPUtxo = utxoWithData(
      await provider.fetchAddressUTxOs(settingsAddrP),
    );
    expect(decodeSettings(settingsPUtxo.output.plutusData!).next).toBeNull();

    // Propose pausing the protocol; only a passed poll can apply it.
    const pNow = await chainTime(provider);
    const pTiming = { validFrom: pNow, applyDelay: 10_000, ttlMs: 60_000 };
    const proposeTx = await builder.build(
      proposeParts({
        script: settingsScriptP,
        settingsUtxo: settingsPUtxo,
        datum: decodeSettings(settingsPUtxo.output.plutusData!),
        newValue: protoPausedTrue,
        validFrom: pNow,
        proposeAuth: { kind: "key", hash: A.pubKeyHash },
        applyDelay: 10_000,
        ttlMs: 60_000,
      }),
      { payer: A.wallet },
    );
    await signSubmit(proposeTx);
    await waitForTx(provider, proposeTx.txHash);
    settingsPUtxo = utxoWithData(
      await provider.fetchAddressUTxOs(settingsAddrP),
    );
    const applyAfter = proposalTiming(pTiming).nextApply;

    // Cycle 2: close the poll AND apply the pending pause in one transaction.
    const c2 = await runCycle();
    await waitUntil(provider, Math.max(c2.tallyEnd, applyAfter) + 2_000);
    settingsPUtxo = utxoWithData(
      await provider.fetchAddressUTxOs(settingsAddrP),
    );
    const pDatumNow = decodeSettings(settingsPUtxo.output.plutusData!);

    let primaryOk = false;
    try {
      const combined = await builder.build(
        [
          ...endProposalParts({
            script: proposalScr,
            proposalUtxo: c2.proposalUtxo,
            datum: c2.proposalDatum,
            validFrom: await chainTime(provider),
            winnerEffect: { script: pollEffect },
          }),
          // One validity interval per tx: endProposalParts already set it
          // (from >= tallyEnd and >= nextApply after the waits above).
          ...applyParts({
            script: settingsScriptP,
            settingsUtxo: settingsPUtxo,
            datum: pDatumNow,
            validFrom: await chainTime(provider),
            applyAuth: { kind: "script", hash: pollEffectHash },
            authorizer: { manual: true }, // withdrawal already added by endProposalParts (one per tx)
          }).filter(
            (part) => (part as { kind?: string }).kind !== "validity",
          ),
        ],
        { payer: A.wallet },
      );
      await signSubmit(combined);
      await waitForTx(provider, combined.txHash);
      primaryOk = true;
    } catch (e) {
      console.log("T04_PRIMARY_FAILED", String(e).slice(0, 400));
    }

    if (primaryOk) {
      console.log("T04_PATH=primary");
      const after = utxoWithData(
        await provider.fetchAddressUTxOs(settingsAddrP),
      );
      const cur = deserializeDatum<Plu>(after.output.plutusData!).fields?.[0];
      expect(constrIdx(cur?.fields?.[0])).toBe(1); // paused = true
      expect(decodeSettings(after.output.plutusData!).next).toBeNull();
    } else {
      console.log("T04_PATH=fallback");
      const endTx = await builder.build(
        endProposalParts({
          script: proposalScr,
          proposalUtxo: c2.proposalUtxo,
          datum: c2.proposalDatum,
          validFrom: await chainTime(provider),
          winnerEffect: { script: pollEffect },
        }),
        { payer: A.wallet },
      );
      await signSubmit(endTx);
      await waitForTx(provider, endTx.txHash);
      // Fallback (b) proof: template key-applied settings pause still works.
      const launched = await launchSettings({
        provider,
        wallet: A.wallet,
        network,
        applyDelay: 0,
      });
      await signSubmit(launched.built);
      await waitForTx(provider, launched.built.txHash);
      const { ProtocolSettings } = await import("./settings.js");
      const ps = new ProtocolSettings({
        provider,
        wallet: A.wallet,
        network,
        deployment: launched.deployment,
      });
      const prop = await ps.proposePaused(true);
      await signSubmit(prop.built);
      await waitForTx(provider, prop.built.txHash);
      await waitUntil(provider, prop.applyAfter);
      const applied = await ps.apply();
      await signSubmit(applied);
      await waitForTx(provider, applied.txHash);
      expect(await ps.read()).toEqual({ paused: true, pending: null });
    }
  }, 1_200_000);
  it("smart-wallet treasury enforces M-of-N + spending limit", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const A = await brewWallet(provider);
    const B = await brewWallet(provider);
    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );
    const builder = new TxBuilder({ network, provider });

    // Wallet-config settings: members A+B, threshold 1.
    const wSeed = (await provider.fetchAddressUTxOs(A.address))[0];
    const walletSettingsScript = settingsScript({
      seedUtxo: { txHash: wSeed.input.txHash, outputIndex: wSeed.input.outputIndex },
      proposeAuth: { kind: "key", hash: A.pubKeyHash },
      applyAuth: { kind: "key", hash: A.pubKeyHash },
      applyDelay: 0,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    });
    const walletSettingsPolicy = resolveScriptHash(
      walletSettingsScript.code,
      walletSettingsScript.version,
    );
    const launchW = await builder.build(
      launchParts({
        script: walletSettingsScript,
        seedUtxo: toMeshUtxo(wSeed),
        datum: {
          current: walletConfigToData({
            members: [A.pubKeyHash, B.pubKeyHash],
            threshold: 1,
          }),
          next: null,
          nextApply: null,
        },
        applyAuth: { kind: "key", hash: A.pubKeyHash },
        networkId: 0,
        minUtxoLovelace: 3_000_000n,
      }),
      { payer: A.wallet },
    );
    await signSubmit(launchW);
    await waitForTx(provider, launchW.txHash);
    const walletSettingsAddr = builder.scriptAddress(walletSettingsScript);
    const walletSettingsUtxo = utxoWithData(
      await provider.fetchAddressUTxOs(walletSettingsAddr),
    );

    const walletTokenName = stringToHex("treasury");
    const mintSeed = (await provider.fetchAddressUTxOs(A.address))[2];
    const walletScr = smartWalletScript({
      seedUtxo: { txHash: mintSeed.input.txHash, outputIndex: mintSeed.input.outputIndex },
      settingsPolicy: walletSettingsPolicy,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName,
      admin: { kind: "key", hash: A.pubKeyHash },
    });
    const walletHash = resolveScriptHash(walletScr.code, walletScr.version);
    const limitScr = lovelaceSpendingLimitScript({
      wallet: { kind: "script", hash: walletHash },
      walletTokenName,
      bound: 2_000_000,
    });
    const limitHash = resolveScriptHash(limitScr.code, limitScr.version);
    const walletDatum = {
      spenders: [{ scriptHash: limitHash, data: 0 }],
      depositors: [],
    };
    const mintTx = await builder.build(
      walletMintParts({
        script: walletScr,
        walletTokenName,
        seedUtxo: mintSeed,
        datum: walletDatum,
        admin: { kind: "key", hash: A.pubKeyHash },
        registerScripts: [limitScr],
        networkId: 0,
      }),
      { payer: A.wallet },
    );
    await signSubmit(mintTx);
    await waitForTx(provider, mintTx.txHash);
    const walletAddr = smartWalletScriptAddress(walletScr, 0);
    let walletUtxo = utxoWithData(await provider.fetchUTxOs(mintTx.txHash));

    // Deposit 10 ADA (no depositors configured).
    const depTx = await builder.build(
      walletDepositParts({
        script: walletScr,
        walletUtxo,
        datum: walletDatum,
        deposit: [{ unit: "lovelace", quantity: "10000000" }],
      }),
      { payer: A.wallet },
    );
    await signSubmit(depTx);
    await waitForTx(provider, depTx.txHash);
    walletUtxo = utxoWithData(
      await provider.fetchAddressUTxOs(walletAddr),
    );
    const walletLovelace = BigInt(
      walletUtxo.output.amount.find((a) => a.unit === "lovelace")!.quantity,
    );
    expect(walletLovelace).toBeGreaterThanOrEqual(10_000_000n);

    // Spend 1 ADA within the 2 ADA limit.
    const spendTx = await builder.build(
      walletSpendParts({
        script: walletScr,
        walletUtxo,
        settingsUtxo: walletSettingsUtxo,
        datum: walletDatum,
        payoutAddress: A.address,
        payoutAmount: [{ unit: "lovelace", quantity: "1000000" }],
        changeAmount: walletUtxo.output.amount.map((a) =>
          a.unit === "lovelace"
            ? { ...a, quantity: (walletLovelace - 1_000_000n).toString() }
            : a,
        ),
        signers: [A.pubKeyHash],
        spenderScripts: [limitScr],
        validFrom: await chainTime(provider),
      }),
      { payer: A.wallet },
    );
    await signSubmit(spendTx);
    await waitForTx(provider, spendTx.txHash);
    const afterSpend = utxoWithData(
      await provider.fetchAddressUTxOs(walletAddr),
    );
    const afterLovelace = BigInt(
      afterSpend.output.amount.find((a) => a.unit === "lovelace")!.quantity,
    );
    expect(afterLovelace).toBe(walletLovelace - 1_000_000n);

    // Overspend 5 ADA > 2 ADA limit: build must reject.
    await expect(
      builder.build(
        walletSpendParts({
          script: walletScr,
          walletUtxo: afterSpend,
          settingsUtxo: walletSettingsUtxo,
          datum: walletDatum,
          payoutAddress: A.address,
          payoutAmount: [{ unit: "lovelace", quantity: "5000000" }],
          changeAmount: afterSpend.output.amount.map((a) =>
            a.unit === "lovelace"
              ? { ...a, quantity: (afterLovelace - 5_000_000n).toString() }
              : a,
          ),
          signers: [A.pubKeyHash],
          spenderScripts: [limitScr],
          validFrom: await chainTime(provider),
        }),
        { payer: A.wallet },
      ),
    ).rejects.toThrow();
  }, 900_000);
});
