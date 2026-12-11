import { existsSync, readFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  deserializeAddress,
  KoiosProvider,
  MeshWallet,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import { OfflineEvaluatorScalus } from "@meshsdk/core-cst";
import { proposalScriptAddress } from "@contracts-library/meshjs";

import {
  acceptDraftTxParts,
  createProposalTxParts,
  decodeProposalDatum,
  decodeSettingsDatum,
  decodeStakeDatum,
  deriveDaoScripts,
  proposalPhases,
  voteTxParts,
  type DaoContext,
} from "./dao.js";

// Creates a LIVE pause-flip proposal (deployer's stake), accepts it, votes
// with the voter's lock-free position, and stops — leaving it in Voting
// (then Tally) for judges to inspect/tally. Run in the final window before
// submission freeze so the voting phase overlaps judging.

for (const path of [".env.local", "../.env.local", "../.env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const deployment = JSON.parse(
    readFileSync(
      new URL("../../frontend/public/deployment.json", import.meta.url)
        .pathname,
      "utf8",
    ),
  );
  const apiKey = (
    process.env.KOIOS_API_KEY ||
    process.env.PREPROD_API_KEY ||
    ""
  ).trim();
  const provider = new KoiosProvider("preprod", apiKey);
  const evaluator = new OfflineEvaluatorScalus(
    provider,
    "preprod",
    undefined,
    await provider.fetchCostModels(),
  );
  const builder = new TxBuilder({ network: "preprod", provider, evaluator });
  const mkWallet = async (mnemonic: string) => {
    const w = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words: mnemonic.trim().split(/\s+/) },
    });
    await w.init();
    const address = await w.getChangeAddress();
    return { wallet: w, address, pubKeyHash: deserializeAddress(address).pubKeyHash! };
  };
  const deployer = await mkWallet(process.env.MNEMONIC ?? "");
  const voter = await mkWallet(process.env.VOTER_MNEMONIC ?? "");

  const chainTime = async () =>
    Number((await provider.fetchLatestBlock()).time) * 1000;
  const waitForTx = async (hash: string, maxPolls = 90) => {
    for (let i = 0; i < maxPolls; i++) {
      try {
        if ((await provider.fetchUTxOs(hash)).length > 0) return;
      } catch {}
      await wait(10_000);
    }
    throw new Error(`tx ${hash} not confirmed in time`);
  };
  const signSubmit = async (built: BuiltTx) => {
    await built.sign();
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        await built.submit();
        lastErr = undefined;
        break;
      } catch (e) {
        const cause = JSON.stringify((e as { cause?: unknown })?.cause ?? e);
        if (/already been included|All inputs are spent/i.test(cause)) {
          lastErr = undefined;
          break;
        }
        lastErr = e;
        console.log("submit attempt", attempt, "failed:", cause.slice(0, 200));
        await wait(30_000 * attempt);
      }
    }
    if (lastErr) throw lastErr;
    try {
      await waitForTx(built.txHash, 18);
    } catch {
      console.log("tx not indexed after 3m; resubmitting same signed tx");
      try {
        await built.submit();
      } catch (e) {
        const cause = JSON.stringify((e as { cause?: unknown })?.cause ?? e);
        if (!/already been included|All inputs are spent/i.test(cause)) throw e;
      }
      await waitForTx(built.txHash);
    }
    return built.txHash;
  };
  const utxosOf = (addr: string) => provider.fetchAddressUTxOs(addr);
  const withData = (us: UTxO[]) => {
    const u = us.find((x) => x.output.plutusData !== undefined);
    if (!u) throw new Error("expected datum UTxO");
    return u;
  };

  const scripts = deriveDaoScripts({
    stakeTokenPolicy: deployment.padPolicy,
    stakeTokenNameHex: deployment.padUnit.slice(56),
    settingsSeed: deployment.daoSettings.seedUtxo,
    proposerPkh: deployment.daoSettings.proposerPkh,
    applyDelay: deployment.daoSettings.applyDelay,
    settingsAddress: deployment.daoSettings.address,
  });
  if (scripts.settingsPolicy !== deployment.daoSettings.policyId) {
    throw new Error("derived DAO settings policy mismatch");
  }
  // Decode live thresholds/timings from the settings datum.
  const settingsUtxo = withData(await utxosOf(deployment.daoSettings.address));
  const cur = decodeSettingsDatum(settingsUtxo.output.plutusData!)
    .current as { fields?: { fields?: unknown[] }[] };
  const thr = (cur.fields?.[0]?.fields ?? []).map((v) => BigInt(v as bigint));
  const tim = (cur.fields?.[1]?.fields ?? []).map((v) => Number(v as bigint));
  const ctx: DaoContext = {
    provider,
    builder,
    scripts,
    thresholds: { create: thr[0], cosign: thr[1], accept: thr[2], vote: thr[3], execute: thr[4] },
    timings: { draftLength: tim[0], votingLength: tim[1], tallyLength: tim[2] },
  };
  console.log("timings", ctx.timings);

  const stakeOf = async (who: typeof deployer) => {
    const addr = builder.scriptAddress(scripts.stakeScript);
    const us = await utxosOf(addr);
    const u = us.find(
      (x) =>
        x.output.plutusData &&
        decodeStakeDatum(x.output.plutusData).owner.hash === who.pubKeyHash,
    );
    if (!u) throw new Error(`stake position not found for ${who.address.slice(0, 16)}`);
    return { utxo: u, datum: decodeStakeDatum(u.output.plutusData!) };
  };
  const stakeAmt = (u: UTxO) =>
    BigInt(
      u.output.amount.find((a) => a.unit === deployment.padUnit)?.quantity ??
        "0",
    );

  const aStake = await stakeOf(deployer);
  const validFrom = await chainTime();
  const { proposalId, parts } = createProposalTxParts(ctx, {
    stakeUtxo: aStake.utxo,
    stakeDatum: aStake.datum,
    settingsUtxo,
    validFrom,
    validUntil: validFrom + 900_000,
    stakeAmount: stakeAmt(aStake.utxo),
  });
  const createHash = await signSubmit(
    await builder.build(parts, { payer: deployer.wallet }),
  );
  console.log("STEP_OK liveProposalCreate", createHash);
  let proposalUtxo = withData(
    await utxosOf(proposalScriptAddress(scripts.proposalScript, 0)),
  );
  let datum = decodeProposalDatum(proposalUtxo.output.plutusData!);
  const phases = proposalPhases(datum);
  console.log("phases", phases);

  const acceptHash = await signSubmit(
    await builder.build(
      acceptDraftTxParts(ctx, {
        proposalUtxo,
        datum,
        validFrom: await chainTime(),
      }),
      { payer: deployer.wallet },
    ),
  );
  console.log("STEP_OK liveProposalAccept", acceptHash);
  proposalUtxo = withData(
    await utxosOf(proposalScriptAddress(scripts.proposalScript, 0)),
  );
  datum = decodeProposalDatum(proposalUtxo.output.plutusData!);

  const bStake = await stakeOf(voter);
  const voteHash = await signSubmit(
    await builder.build(
      voteTxParts(ctx, {
        stakeUtxo: bStake.utxo,
        stakeDatum: bStake.datum,
        proposalUtxo,
        proposalDatum: datum,
        settingsUtxo,
        voterPkh: voter.pubKeyHash,
        proposalName: proposalId,
        stakeAmount: stakeAmt(bStake.utxo),
        validFrom: await chainTime(),
      }),
      { payer: voter.wallet },
    ),
  );
  console.log("STEP_OK liveProposalVote", voteHash);
  console.log(
    "LIVE_PROPOSAL_READY",
    JSON.stringify({ createHash, acceptHash, voteHash, phases }),
  );
}

main().catch((e) => {
  console.error(
    "LIVE_PROPOSAL_FAILED",
    e instanceof Error ? e.stack ?? e.message : JSON.stringify(e),
    "CAUSE:",
    JSON.stringify((e as { cause?: unknown })?.cause ?? null).slice(0, 900),
  );
  process.exit(1);
});
