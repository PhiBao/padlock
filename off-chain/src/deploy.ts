import { existsSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { OfflineEvaluatorScalus } from "@meshsdk/core-cst";
import {
  applyParamsToScript,
  type BuiltTx,
  certificate,
  deserializeAddress,
  KoiosProvider,
  MeshWallet,
  mint,
  mConStr0,
  output,
  resolveScriptHash,
  serializeRewardAddress,
  spend,
  stringToHex,
  toMeshUtxo,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import {
  launchParts,
  settingsTypedScript,
  SETTINGS_TOKEN_NAME,
  voteScriptAddress,
} from "@contracts-library/meshjs";

import {
  bundledBlueprint,
  findValidator,
  hasBundledBlueprint,
} from "./contract.js";
import {
  acceptDraftTxParts,
  createProposalTxParts,
  createStakePositionTx,
  decodeProposalDatum,
  decodeStakeDatum,
  deriveDaoScripts,
  endProposalTxParts,
  endVotingTxParts,
  launchDaoSettings,
  proposalPhases,
  tallyTxParts,
  voteTxParts,
} from "./dao.js";
import { SaleContract } from "./sale.js";
import {
  deriveTreasury,
  depositTreasuryTx,
  launchWalletConfigTx,
  lovelaceOf,
  mintTreasuryTx,
} from "./treasury.js";

// Preprod deployment (T08): launches DAO settings + genesis stake, runs one
// governance cycle whose closing tx launches the protocol-settings instance,
// launches the treasury wallet, creates the demo sale from genesis supply,
// and buys a demo allocation. Writes deployment.json (public data only).
//
// Secrets: MNEMONIC / VOTER_MNEMONIC / PREPROD_API_KEY from .env.local
// (gitignored). Run: just -f off-chain/Justfile deploy-preprod

for (const path of [".env.local", "../.env.local", "../.env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!hasBundledBlueprint()) {
    throw new Error("No bundled blueprint — run `just build` first.");
  }
  const apiKey = ((process.env.KOIOS_API_KEY || process.env.PREPROD_API_KEY || "")).trim();
  const provider = new KoiosProvider("preprod", apiKey);
  const network = "preprod" as const;

  const mkWallet = async (mnemonic: string) => {
    const w = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words: mnemonic.trim().split(/\s+/) },
    });
    await w.init();
    const address = await w.getChangeAddress();
    const pubKeyHash = deserializeAddress(address).pubKeyHash!;
    return { wallet: w, address, pubKeyHash };
  };
  const deployer = await mkWallet(process.env.MNEMONIC ?? "");
  const voter = await mkWallet(process.env.VOTER_MNEMONIC ?? "");
  console.log("deployer", deployer.address);
  console.log("voter", voter.address);

  // Local evaluation: remote (Koios) evaluation is too slow under free-tier
  // throttling — phase-bounded txs (tally) expired in mempool. Cost models
  // still come from the provider so budgets match the ledger.
  const evaluator = new OfflineEvaluatorScalus(
    provider,
    "preprod",
    undefined,
    await provider.fetchCostModels(),
  );
  const builder = new TxBuilder({ network, provider, evaluator });

  const chainTime = async (): Promise<number> => {
    // Authenticated provider path — the keyless /tip cache can be hours stale.
    const block = await provider.fetchLatestBlock();
    return Number(block.time) * 1000;
  };
  const waitUntil = async (t: number) => {
    while ((await chainTime()) < t) await wait(15_000);
  };
  const waitForTx = async (hash: string) => {
    for (let i = 0; i < 90; i++) {
      try {
        if ((await provider.fetchUTxOs(hash)).length > 0) return;
      } catch {}
      await wait(10_000);
    }
    throw new Error(`tx ${hash} not confirmed in time`);
  };
  const signSubmit = async (built: BuiltTx) => {
    await built.sign();
    // Koios submit occasionally fails transiently (socket/connect) before
    // the tx is accepted — resubmitting the same signed tx is safe then.
    // If a retry reports "already included", the first attempt landed.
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
        console.log(
          "submit attempt",
          attempt,
          "failed, retrying:",
          cause.slice(0, 200),
        );
        await wait(30_000 * attempt);
      }
    }
    if (lastErr) throw lastErr;
    await waitForTx(built.txHash);
    return built.txHash;
  };
  const utxosOf = (addr: string) => provider.fetchAddressUTxOs(addr);
  const firstPure = async (addr: string, skip = 0) => {
    const us = await utxosOf(addr);
    // Prefer pure-ADA UTxOs (distinct seeds matter: two seeds fetched back
    // to back would collide on the same UTxO — pass skip=1 for the second).
    const pure = us.filter((u) =>
      u.output.amount.every((a) => a.unit === "lovelace"),
    );
    if (pure[skip]) return pure[skip];
    return us.reduce((best, u) => (lovelaceOf(u) > lovelaceOf(best) ? u : best), us[0]);
  };
  const withData = (us: UTxO[]) => {
    const u = us.find((x) => x.output.plutusData !== undefined);
    if (!u) throw new Error("expected datum UTxO");
    return u;
  };
  const lovelaceAt = async (addr: string) =>
    (await utxosOf(addr)).reduce(
      (s, u) => s + lovelaceOf(u),
      0n,
    );

  // Funding check (faucet topups may still be landing).
  for (let i = 0; i < 40; i++) {
    const bal = await lovelaceAt(deployer.address);
    if (bal >= 50_000_000n) break;
    console.log("waiting for faucet funds…", bal.toString());
    await wait(30_000);
    if (i === 39) throw new Error("deployer wallet still unfunded after 20m");
  }

  const deployment: Record<string, unknown> = {
    network: "preprod",
    deployer: deployer.address,
    voter: voter.address,
    txs: {} as Record<string, string>,
  };
  const record = (k: string, v: unknown) => {
    (deployment.txs as Record<string, string>)[k] = String(v);
    deployment[k] = v;
    console.log("STEP_OK", k, String(v).slice(0, 20));
  };

  // ---- 1. Genesis PAD mint (sale_token policy) to deployer + voter ----
  const padNameHex = stringToHex("PAD");
  const mintCode = findValidator(bundledBlueprint!, "sale_token.mint");
  const genesisSeed = (await utxosOf(deployer.address))[0];
  const genesisScript = applyParamsToScript(
    mintCode,
    [
      padNameHex,
      mConStr0([genesisSeed.input.txHash, genesisSeed.input.outputIndex]),
      1_000_000n,
    ],
    "Mesh",
  );
  const padPolicy = resolveScriptHash(genesisScript, "V3");
  const padUnit = padPolicy + padNameHex;
  const genesisTx = await builder.build(
    [
      spend.pubKey({ utxo: genesisSeed, label: "seed" }),
      mint.plutus({
        script: { code: genesisScript, version: "V3" },
        redeemer: { data: "" },
        assets: { [padNameHex]: 1_000_000n },
      }),
      output({
        address: deployer.address,
        value: { lovelace: 5_000_000n, [padUnit]: 900_000n },
        label: "genesisDeployer",
      }),
      output({
        address: voter.address,
        value: { lovelace: 5_000_000n, [padUnit]: 100_000n },
        label: "genesisVoter",
      }),
    ],
    { payer: deployer.wallet },
  );
  record("genesisMint", await signSubmit(genesisTx));
  deployment.padPolicy = padPolicy;
  deployment.padUnit = padUnit;

  // ---- 2. DAO settings launch ----
  const thresholds = {
    create: 10n,
    cosign: 10n,
    accept: 10n,
    vote: 10n,
    execute: 10n,
  };
  // 300s phases: Koios submit/indexing lag can eat a minute per tx; tight
  // windows expire phase-bounded txs (tally) in the mempool.
  const timings = { draftLength: 300_000, votingLength: 300_000, tallyLength: 300_000 };
  const settingsSeed = await firstPure(deployer.address);
  const scripts = deriveDaoScripts({
    stakeTokenPolicy: padPolicy,
    stakeTokenNameHex: padNameHex,
    settingsSeed: {
      txHash: settingsSeed.input.txHash,
      outputIndex: settingsSeed.input.outputIndex,
    },
    proposerPkh: deployer.pubKeyHash,
    applyDelay: 60_000,
    settingsAddress: "",
  });
  // settingsAddress derives from the script; recompute properly:
  const settingsAddress = builder.scriptAddress(scripts.settingsScript);
  (scripts as { settingsAddress: string }).settingsAddress = settingsAddress;
  const daoCtx = {
    provider,
    builder,
    scripts,
    thresholds,
    timings,
  };
  record(
    "daoSettingsLaunch",
    await signSubmit(
      await launchDaoSettings(daoCtx, {
        wallet: deployer.wallet,
        proposerPkh: deployer.pubKeyHash,
        seedUtxo: settingsSeed,
      }),
    ),
  );
  let settingsUtxo = withData(await utxosOf(settingsAddress));
  deployment.daoSettings = {
    address: settingsAddress,
    policyId: scripts.settingsPolicy,
    seedUtxo: settingsSeed.input,
    proposerPkh: deployer.pubKeyHash,
    applyDelay: 60_000,
    stakeValidator: resolveScriptHash(
      scripts.stakeScript.code,
      scripts.stakeScript.version,
    ),
    proposalValidator: scripts.proposalPolicy,
    voteValidator: resolveScriptHash(
      scripts.voteScript.code,
      scripts.voteScript.version,
    ),
    pollEffectHash: scripts.pollEffectHash,
  };

  // Register poll-effect reward account (legacy cert).
  record(
    "pollEffectRegister",
    await signSubmit(
      await builder.build(
        [
          certificate.legacyStakeRegistration({
            stake: serializeRewardAddress(scripts.pollEffectHash, true, 0),
          }),
        ],
        { payer: deployer.wallet },
      ),
    ),
  );

  // ---- 3. Stake positions ----
  const stakeOf = async (who: typeof deployer) => {
    const addr = builder.scriptAddress(scripts.stakeScript);
    const us = await utxosOf(addr).catch(() => []);
    const u = us.find(
      (x) =>
        x.output.plutusData &&
        decodeStakeDatum(x.output.plutusData).owner.hash === who.pubKeyHash,
    );
    if (!u) throw new Error("stake position not found");
    return { utxo: u, datum: decodeStakeDatum(u.output.plutusData!) };
  };
  const mkStake = async (who: typeof deployer, amount: bigint) => {
    // Koios address-index lag can make the builder select inputs a pending
    // tx already spent; rebuild fresh (new input selection) and retry.
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const seed = await firstPure(who.address);
        return await signSubmit(
          await createStakePositionTx(daoCtx, {
            wallet: who.wallet,
            ownerPkh: who.pubKeyHash,
            seedUtxo: seed,
            stakeUnit: padUnit,
            amount,
          }),
        );
      } catch (e) {
        lastErr = e;
        console.log("mkStake attempt", attempt, "rejected; retrying after pause");
        await wait(45_000);
      }
    }
    throw lastErr;
  };
  record("stakeDeployer", await mkStake(deployer, 200n));
  record("stakeVoter", await mkStake(voter, 200n));

  // ---- 4. Governance cycle 1 (ends with protocol-settings launch) ----
  const runCycle = async () => {
    settingsUtxo = withData(await utxosOf(settingsAddress));
    const aStake = await stakeOf(deployer);
    const validFrom = await chainTime();
    const { proposalId, parts } = createProposalTxParts(daoCtx, {
      stakeUtxo: aStake.utxo,
      stakeDatum: aStake.datum,
      settingsUtxo,
      validFrom,
      // 900s window: preprod slots are 1s but Koios indexing lag is minutes,
      // so the tx must survive submission→inclusion delay (was 120s:
      // submission→inclusion delay (devnet's 5–20s windows expire here).
      validUntil: validFrom + 900_000,
      stakeAmount: 200n,
    });
    console.log("STEP createProposal building");
    const createHash = await signSubmit(
      await builder.build(parts, { payer: deployer.wallet }),
    );
    let proposalUtxo = withData(
      await utxosOf(builder.scriptAddress(scripts.proposalScript)),
    );
    let datum = decodeProposalDatum(proposalUtxo.output.plutusData!);
    const proposalName = proposalId;
    const phases = proposalPhases(datum);

    console.log("STEP acceptDraft building");
    const acceptHash = await signSubmit(
      await builder.build(
        acceptDraftTxParts(daoCtx, {
          proposalUtxo,
          datum,
          validFrom: await chainTime(),
        }),
        { payer: deployer.wallet },
      ),
    );
    proposalUtxo = withData(
      await utxosOf(builder.scriptAddress(scripts.proposalScript)),
    );
    datum = decodeProposalDatum(proposalUtxo.output.plutusData!);

    const bStake = await stakeOf(voter);
    const voteNow = await chainTime();
    console.log("STEP vote building");
    const voteHash = await signSubmit(
      await builder.build(
        voteTxParts(daoCtx, {
          stakeUtxo: bStake.utxo,
          stakeDatum: bStake.datum,
          proposalUtxo,
          proposalDatum: datum,
          settingsUtxo,
          voterPkh: voter.pubKeyHash,
          proposalName,
          stakeAmount: 200n,
          validFrom: voteNow,
        }),
        { payer: voter.wallet },
      ),
    );
    const voteUtxo = withData(
      await utxosOf(voteScriptAddress(scripts.voteScript, 0)),
    );

    await waitUntil(phases.votingEnd + 5_000);
    console.log("STEP endVoting building");
    const endVoteHash = await signSubmit(
      await builder.build(
        endVotingTxParts(daoCtx, {
          proposalUtxo,
          datum,
          validFrom: await chainTime(),
        }),
        { payer: deployer.wallet },
      ),
    );
    proposalUtxo = withData(
      await utxosOf(builder.scriptAddress(scripts.proposalScript)),
    );
    datum = decodeProposalDatum(proposalUtxo.output.plutusData!);

    {
      const nowMs = await chainTime();
      if (nowMs > phases.tallyEnd - 120_000) {
        throw new Error(
          `tally window closing too soon (now ${nowMs}, tallyEnd ${phases.tallyEnd}) — aborting cycle`,
        );
      }
    }
    console.log("STEP tally building");
    const tallyHash = await signSubmit(
      await builder.build(
        tallyTxParts(daoCtx, {
          proposalUtxo,
          datum,
          settingsUtxo,
          voteUtxo,
          ownerAddress: voter.address,
          optionVotes: [200n],
          validFrom: await chainTime(),
        }),
        { payer: deployer.wallet },
      ),
    );
    proposalUtxo = withData(
      await utxosOf(
        builder.scriptAddress(scripts.proposalScript),
      ),
    );
    datum = decodeProposalDatum(proposalUtxo.output.plutusData!);
    return { proposalUtxo, datum, tallyEnd: phases.tallyEnd, createHash, tallyHash };
  };

  const c1 = await runCycle();
  record("proposal1Create", c1.createHash);
  record("proposal1Tally", c1.tallyHash);
  await waitUntil(c1.tallyEnd + 10_000);

  // Protocol settings P: derive with a fresh seed, launch inside EndProposal.
  const protoSeed = await firstPure(deployer.address);
  const settingsScriptP = settingsTypedScript({
    seedUtxo: {
      txHash: protoSeed.input.txHash,
      outputIndex: protoSeed.input.outputIndex,
    },
    proposeAuth: { kind: "key", hash: deployer.pubKeyHash },
    applyAuth: { kind: "script", hash: scripts.pollEffectHash },
    applyDelay: 60_000,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const settingsAddrP = builder.scriptAddress(settingsScriptP);
  const settingsPolicyP = resolveScriptHash(
    settingsScriptP.code,
    settingsScriptP.version,
  );
  const launchCombined = await builder.build(
    [
      ...endProposalTxParts(daoCtx, {
        proposalUtxo: c1.proposalUtxo,
        datum: c1.datum,
        validFrom: await chainTime(),
      }),
      ...launchParts({
        script: settingsScriptP,
        seedUtxo: toMeshUtxo(protoSeed),
        datum: {
          current: mConStr0([mConStr0([])]),
          next: null,
          nextApply: null,
        },
        applyAuth: { kind: "script", hash: scripts.pollEffectHash },
        authorizer: { manual: true },
        networkId: 0,
        minUtxoLovelace: 3_000_000n,
      }),
    ],
    { payer: deployer.wallet },
  );
  record("protocolSettingsLaunch", await signSubmit(launchCombined));
  deployment.protocolSettings = {
    address: settingsAddrP,
    policyId: settingsPolicyP,
    seedUtxo: protoSeed.input,
    proposerPkh: deployer.pubKeyHash,
    applyDelay: 60_000,
  };
  const settingsPUtxo = withData(await utxosOf(settingsAddrP));
  deployment.protocolSettingsUtxo = settingsPUtxo.input;

  // ---- 5. Treasury wallet (config settings + mint + deposit) ----
  const wCfgSeed = await firstPure(deployer.address);
  const walletSeed = await firstPure(deployer.address, 1);
  const treasury = deriveTreasury({
    settingsSeed: {
      txHash: wCfgSeed.input.txHash,
      outputIndex: wCfgSeed.input.outputIndex,
    },
    walletSeed: {
      txHash: walletSeed.input.txHash,
      outputIndex: walletSeed.input.outputIndex,
    },
    proposerPkh: deployer.pubKeyHash,
    members: [deployer.pubKeyHash, voter.pubKeyHash],
    threshold: 1,
    adminPkh: deployer.pubKeyHash,
    walletTokenNameHex: stringToHex("treasury"),
    spendingLimit: 2_000_000,
    settingsAddress: "",
    networkId: 0,
  });
  (treasury as { settingsAddress: string }).settingsAddress =
    builder.scriptAddress(treasury.settingsScript);
  record(
    "walletConfigLaunch",
    await signSubmit(
      await launchWalletConfigTx(builder, {
        wallet: deployer.wallet,
        scripts: treasury,
        seedUtxo: wCfgSeed,
        config: {
          members: [deployer.pubKeyHash, voter.pubKeyHash],
          threshold: 1,
        },
        proposerPkh: deployer.pubKeyHash,
      }),
    ),
  );
  deployment.walletConfigSettings = {
    address: treasury.settingsAddress,
    policyId: treasury.settingsPolicy,
    seedUtxo: wCfgSeed.input,
    proposerPkh: deployer.pubKeyHash,
    config: { members: [deployer.pubKeyHash, voter.pubKeyHash], threshold: 1 },
  };
  record(
    "treasuryMint",
    await signSubmit(
      await mintTreasuryTx(builder, {
        wallet: deployer.wallet,
        scripts: treasury,
        seedUtxo: walletSeed,
        adminPkh: deployer.pubKeyHash,
        walletTokenNameHex: stringToHex("treasury"),
      }),
    ),
  );
  deployment.treasury = {
    address: treasury.walletAddress,
    walletHash: treasury.walletHash,
    limitHash: treasury.limitHash,
    walletSeed: walletSeed.input,
    adminPkh: deployer.pubKeyHash,
    walletTokenNameHex: stringToHex("treasury"),
    spendingLimit: 2_000_000,
  };
  let walletUtxo = withData(await utxosOf(treasury.walletAddress));
  record(
    "treasuryDeposit10",
    await signSubmit(
      await depositTreasuryTx(builder, {
        wallet: deployer.wallet,
        scripts: treasury,
        walletUtxo,
        lovelace: 10_000_000n,
      }),
    ),
  );
  walletUtxo = withData(await utxosOf(treasury.walletAddress));
  deployment.treasuryUtxo = walletUtxo.input;

  // ---- 6. Demo sale from genesis supply + demo buy ----
  const now = await chainTime();
  const sale = new SaleContract({
    provider,
    network,
    wallet: deployer.wallet,
    settings: {
      policyId: settingsPolicyP,
      tokenName: SETTINGS_TOKEN_NAME,
      address: settingsAddrP,
    },
    params: {
      tokenName: "PAD",
      totalSupply: 1_000_000n,
      priceLovelace: 150_000n,
      cap: 100_000n,
      deadline: now + 7 * 24 * 3600_000,
      sellerPkh: deployer.pubKeyHash,
      sellerAddress: deployer.address,
      treasuryHash: treasury.walletHash,
      treasuryAddress: treasury.walletAddress,
      vestingStart: now - 24 * 3600_000,
      vestingEnd: now + 30 * 24 * 3600_000,
      vestingRecovery: now + 37 * 24 * 3600_000,
      feeBps: 200,
      feePkh: deployer.pubKeyHash,
      feeAddress: deployer.address,
      allowed: [deployer.pubKeyHash],
    },
  });
  const supplyUtxo = (await utxosOf(deployer.address)).find((u) =>
    u.output.amount.some(
      (a) => a.unit === padUnit && BigInt(a.quantity) >= 100_000n,
    ),
  )!;
  const created = await sale.createSaleFromExisting(supplyUtxo, 100_000n);
  record("saleCreate", await signSubmit(created.built));
  deployment.sale = {
    address: created.scripts.saleAddress,
    policyId: padPolicy,
    saleScriptHash: resolveScriptHash(
      created.scripts.saleScript,
      "V3",
    ),
    params: {
      tokenName: "PAD",
      totalSupply: "1000000",
      priceLovelace: "150000",
      cap: "100000",
      deadline: now + 7 * 24 * 3600_000,
      vestingStart: now - 24 * 3600_000,
      vestingEnd: now + 30 * 24 * 3600_000,
      vestingRecovery: now + 37 * 24 * 3600_000,
      feeBps: 200,
    },
  };
  const saleUtxoNow = withData(
    await utxosOf(created.scripts.saleAddress),
  );
  const buyBuilt = await sale.buy(
    saleUtxoNow,
    100n,
    deployer.wallet,
    deployer.pubKeyHash,
    await chainTime(),
  );
  record("saleDemoBuy", await signSubmit(buyBuilt));

  // ---- 7. Persist deployment record (public data only) ----
  const outPath = new URL(
    "../../frontend/public/deployment.json",
    import.meta.url,
  ).pathname;
  writeFileSync(outPath, JSON.stringify(deployment, null, 2) + "\n");
  console.log("DEPLOYMENT_WRITTEN", outPath);
  console.log(JSON.stringify(deployment, null, 2));
}

main().catch((e) => {
  console.error(
    "DEPLOY_FAILED",
    e instanceof Error ? e.stack ?? e.message : JSON.stringify(e),
    "CAUSE:",
    JSON.stringify((e as { cause?: unknown })?.cause ?? null).slice(0, 900),
  );
  process.exit(1);
});

