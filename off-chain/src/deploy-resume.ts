import { existsSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  applyParamsToScript,
  type BuiltTx,
  deserializeAddress,
  KoiosProvider,
  MeshWallet,
  mConStr0,
  type PlutusScript,
  resolveScriptHash,
  stringToHex,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import {
  settingsScript,
  settingsTypedScript,
  SETTINGS_TOKEN_NAME,
} from "@contracts-library/meshjs";
import { OfflineEvaluatorScalus } from "@meshsdk/core-cst";

import {
  bundledBlueprint,
  findValidator,
  hasBundledBlueprint,
} from "./contract.js";
import {
  decodeSettingsDatum,
  deriveDaoScripts,
} from "./dao.js";
import { SaleContract } from "./sale.js";
import {
  deriveTreasury,
  depositTreasuryTx,
  lovelaceOf,
  mintTreasuryTx,
} from "./treasury.js";

// Resume deployment from the deploy15 run's landed transactions.
// Recovers derivation params from chain (seed inputs verified by re-deriving
// script hashes), then continues: treasury mint/deposit, demo sale, buy.
// Writes the same deployment.json shape as deploy.ts.

for (const path of [".env.local", "../.env.local", "../.env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

// Landed deploy15 transactions (public chain data).
const LANDED = {
  genesisMint: "73ca9030349f7312ba1a65f263c33b05ffff563aa467fdfa9f1d6b3c446194c8",
  daoSettingsLaunch: "efef0300e34750227256a278df44086ef4022aa9594dd6b702b7b3db4e929034",
  protocolSettingsLaunch: "7229b5e306d92468e1e199b70401e93258508eca886bb91f1efa16b8bbe5d54a",
  walletConfigLaunch: "dfb37d68f40e4b88735c0d37c0e51af62d3b4ae7333b453ce3d015e012b2b08e",
  proposal1Create: "3466f379869e21ff5bc9e1b32d67f64373b0de2f3d18056356081ac432a63f08",
  proposal1Tally: "903a5818eb95e7c1a5e88f70dd237925595779f5f1f9a15c75b3480a485af802",
  pollEffectRegister: "a00e047f45b83bcaf222fd7f65dd8d049b64e556ef9b3498742b75bdf8d0c839",
  stakeDeployer: "89100ad2861f1957a4c606ddca7db44efcfaf2101c2ca9a361d177317b2f6f2e",
  stakeVoter: "13bac81203ee9617b4013cdc45630bac14e04be53d8d82c4bfd1d7bf1167407c",
};
// Full hashes are recovered below by matching prefixes is unnecessary:
// Koios fetchUTxOs needs full hashes — they are in the deploy log file.
// Instead we recover everything from addresses/policies derivable below,
// using the tx prefixes only as journal references in deployment.json.
void LANDED;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!hasBundledBlueprint()) throw new Error("No bundled blueprint — `just build` first.");
  const apiKey = (process.env.KOIOS_API_KEY || process.env.PREPROD_API_KEY || "").trim();
  const provider = new KoiosProvider("preprod", apiKey);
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
  const evaluator = new OfflineEvaluatorScalus(
    provider,
    "preprod",
    undefined,
    await provider.fetchCostModels(),
  );
  const builder = new TxBuilder({ network: "preprod", provider, evaluator });

  const chainTime = async () => Number((await provider.fetchLatestBlock()).time) * 1000;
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
    // Koios sometimes accepts then silently drops a tx. If it has not been
    // indexed within ~3 minutes, resubmit the identical signed tx once.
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
  const firstPure = async (addr: string, skip = 0) => {
    const us = await utxosOf(addr);
    const pure = us.filter((u) => u.output.amount.every((a) => a.unit === "lovelace"));
    if (pure[skip]) return pure[skip];
    return us.reduce((b, u) => (lovelaceOf(u) > lovelaceOf(b) ? u : b), us[0]);
  };

  // ---- Recover PAD policy from the deploy16 genesis tx outputs ----
  const genesisOuts = await provider.fetchUTxOs(LANDED.genesisMint);
  const padAsset = genesisOuts
    .flatMap((u) => u.output.amount)
    .find((a) => a.unit !== "lovelace" && BigInt(a.quantity) === 900_000n);
  if (!padAsset) throw new Error("genesis PAD output not found");
  const padUnit = padAsset.unit;
  const padPolicy = padUnit.slice(0, 56);
  const padNameHex = padUnit.slice(56);
  console.log("PAD", padPolicy, padNameHex);

  // ---- Recover DAO settings instance: its UTxO holds the settings NFT.
  // Find candidate settings addresses by scanning deployer tx history is
  // heavy; instead derive from the launch tx via Koios tx info inputs:
  // the settings script params need the seed — recover by trial over the
  // launcher tx's inputs using fetchTxInfo.
  const recoverSettings = async (
    launchTxHash: string,
    makeScript: (seedUtxo: { txHash: string; outputIndex: number }) => PlutusScript,
    _applyDelay: number,
  ) => {
    // Koios history/tx_info are unreliable here; enumerate seed candidates
    // from outputs of the landed deployment txs and verify by derivation
    // (derived address must be among the launch tx's outputs).
    const launchOutputs = await provider.fetchUTxOs(launchTxHash);
    const launchAddrs = new Set(launchOutputs.map((u) => u.output.address));
    const candidates: { txHash: string; outputIndex: number }[] = [];
    for (const h of Object.values(LANDED)) {
      if (h === launchTxHash) continue;
      const outs = await provider.fetchUTxOs(h).catch(() => [] as UTxO[]);
      for (const u of outs) {
        if (u.output.address === deployer.address) {
          candidates.push({ txHash: u.input.txHash, outputIndex: u.input.outputIndex });
        }
      }
    }
    for (const seedUtxo of candidates) {
      const script = makeScript(seedUtxo);
      const policy = resolveScriptHash(script.code, script.version);
      const addr = builder.scriptAddress(script);
      if (!launchAddrs.has(addr)) continue;
      const us = await utxosOf(addr).catch(() => [] as UTxO[]);
      const u = us.find((x) => x.output.amount.some((a) => a.unit === policy + SETTINGS_TOKEN_NAME));
      if (u) return { hash: launchTxHash, seedUtxo, policy, address: addr, utxo: u };
    }
    throw new Error(`could not recover settings from ${launchTxHash.slice(0, 12)}`);
  };

  const daoRec = await recoverSettings(
    LANDED.daoSettingsLaunch,
    (seedUtxo) =>
      settingsScript({
        seedUtxo,
        proposeAuth: { kind: "key", hash: deployer.pubKeyHash },
        applyAuth: { kind: "key", hash: deployer.pubKeyHash },
        applyDelay: 60_000,
        settingsTokenName: SETTINGS_TOKEN_NAME,
      }),
    60_000,
  );
  console.log("DAO settings recovered", daoRec.policy, daoRec.address);

  const scripts = deriveDaoScripts({
    stakeTokenPolicy: padPolicy,
    stakeTokenNameHex: padNameHex,
    settingsSeed: daoRec.seedUtxo,
    proposerPkh: deployer.pubKeyHash,
    applyDelay: 60_000,
    settingsAddress: daoRec.address,
  });
  if (scripts.settingsPolicy !== daoRec.policy) {
    throw new Error("derived DAO settings policy mismatch");
  }

  const protoRec = await recoverSettings(
    LANDED.protocolSettingsLaunch,
    (seedUtxo) =>
      settingsTypedScript({
        seedUtxo,
        proposeAuth: { kind: "key", hash: deployer.pubKeyHash },
        applyAuth: { kind: "script", hash: scripts.pollEffectHash },
        applyDelay: 60_000,
        settingsTokenName: SETTINGS_TOKEN_NAME,
      }),
    60_000,
  );
  console.log("Protocol settings recovered", protoRec.policy, protoRec.address);

  const walletCfgRec = await recoverSettings(
    LANDED.walletConfigLaunch,
    (seedUtxo) =>
      settingsScript({
        seedUtxo,
        proposeAuth: { kind: "key", hash: deployer.pubKeyHash },
        applyAuth: { kind: "key", hash: deployer.pubKeyHash },
        applyDelay: 0,
        settingsTokenName: SETTINGS_TOKEN_NAME,
      }),
    0,
  );
  console.log("Wallet config recovered", walletCfgRec.policy, walletCfgRec.address);

  const deployment: Record<string, unknown> = {
    network: "preprod",
    deployer: deployer.address,
    voter: voter.address,
    padPolicy,
    padUnit,
    resumedFrom: LANDED,
    txs: {} as Record<string, string>,
  };
  const record = (k: string, v: unknown) => {
    (deployment.txs as Record<string, string>)[k] = String(v);
    deployment[k] = v;
    console.log("STEP_OK", k, String(v).slice(0, 20));
  };
  deployment.daoSettings = {
    address: daoRec.address,
    policyId: daoRec.policy,
    seedUtxo: daoRec.seedUtxo,
    proposerPkh: deployer.pubKeyHash,
    applyDelay: 60_000,
    stakeValidator: resolveScriptHash(scripts.stakeScript.code, scripts.stakeScript.version),
    proposalValidator: scripts.proposalPolicy,
    voteValidator: resolveScriptHash(scripts.voteScript.code, scripts.voteScript.version),
    pollEffectHash: scripts.pollEffectHash,
    launchTx: daoRec.hash,
  };
  deployment.protocolSettings = {
    address: protoRec.address,
    policyId: protoRec.policy,
    seedUtxo: protoRec.seedUtxo,
    proposerPkh: deployer.pubKeyHash,
    applyDelay: 60_000,
    launchTx: protoRec.hash,
  };
  deployment.protocolSettingsUtxo = protoRec.utxo.input;
  deployment.walletConfigSettings = {
    address: walletCfgRec.address,
    policyId: walletCfgRec.policy,
    seedUtxo: walletCfgRec.seedUtxo,
    proposerPkh: deployer.pubKeyHash,
    config: { members: [deployer.pubKeyHash, voter.pubKeyHash], threshold: 1 },
    launchTx: walletCfgRec.hash,
  };

  // ---- Treasury wallet (fresh seed; mint may need one retry on Koios drop) ----
  const walletSeed = await firstPure(deployer.address);
  const treasury = deriveTreasury({
    settingsSeed: walletCfgRec.seedUtxo,
    walletSeed: { txHash: walletSeed.input.txHash, outputIndex: walletSeed.input.outputIndex },
    proposerPkh: deployer.pubKeyHash,
    members: [deployer.pubKeyHash, voter.pubKeyHash],
    threshold: 1,
    adminPkh: deployer.pubKeyHash,
    walletTokenNameHex: stringToHex("treasury"),
    spendingLimit: 2_000_000,
    settingsAddress: walletCfgRec.address,
    networkId: 0,
  });
  deployment.treasury = {
    address: treasury.walletAddress,
    walletHash: treasury.walletHash,
    limitHash: treasury.limitHash,
    walletSeed: walletSeed.input,
    adminPkh: deployer.pubKeyHash,
    walletTokenNameHex: stringToHex("treasury"),
    spendingLimit: 2_000_000,
  };

  let mintHash: string | undefined;
  for (let attempt = 1; attempt <= 3 && !mintHash; attempt++) {
    try {
      const built = await mintTreasuryTx(builder, {
        wallet: deployer.wallet,
        scripts: treasury,
        seedUtxo: walletSeed,
        adminPkh: deployer.pubKeyHash,
        walletTokenNameHex: stringToHex("treasury"),
      });
      // Same seed every attempt: it is baked into the wallet script params,
      // and stays unspent while the mint tx has not landed.
      mintHash = await signSubmit(built);
    } catch (e) {
      console.log("treasuryMint attempt", attempt, "failed:", String(e).slice(0, 300));
      await wait(45_000);
    }
  }
  if (!mintHash) throw new Error("treasury mint failed after retries");
  record("treasuryMint", mintHash);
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

  // ---- Demo sale from genesis supply + demo buy ----
  const now = await chainTime();
  const sale = new SaleContract({
    provider,
    network: "preprod",
    wallet: deployer.wallet,
    settings: {
      policyId: protoRec.policy,
      tokenName: SETTINGS_TOKEN_NAME,
      address: protoRec.address,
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
    saleScriptHash: resolveScriptHash(created.scripts.saleScript, "V3"),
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
  const saleUtxoNow = withData(await utxosOf(created.scripts.saleAddress));
  const buyBuilt = await sale.buy(
    saleUtxoNow,
    100n,
    deployer.wallet,
    deployer.pubKeyHash,
    await chainTime(),
  );
  record("saleDemoBuy", await signSubmit(buyBuilt));

  const outPath = new URL("../../frontend/public/deployment.json", import.meta.url).pathname;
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

// Referenced derivation helpers kept for parity with deploy.ts.
void applyParamsToScript;
void mConStr0;
void decodeSettingsDatum;
