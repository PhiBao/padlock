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
  genesisMint: "74385c9b8b4969d41f10",
  daoSettingsLaunch: "5e936aab6adb89863223",
  protocolSettingsLaunch: "ac2ad89de03bfdaef6b8",
  walletConfigLaunch: "38a398a990a5b0721a20",
  proposal1Create: "3b0464da1c45262d2653",
  proposal1Tally: "d5dcbf6c25df5a48841f",
  pollEffectRegister: "9ac377e763886580ce1a",
  stakeDeployer: "8b919bc5dd9545628d4f",
  stakeVoter: "26cb47eab39791ae524e",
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
    await waitForTx(built.txHash);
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

  // ---- Recover PAD policy from the deploy15 genesis tx outputs ----
  // (The wallet holds orphan PAD policies from failed runs; only the
  // genesis tx's 900_000-unit output identifies this deployment's token.)
  const deployerTxs = (
    await Promise.all(
      [1, 2, 3, 4].map((page) =>
        provider.fetchAddressTxs(deployer.address, { page }).catch(() => []),
      ),
    )
  ).flat();
  const genesisTxInfo = (deployerTxs as unknown as { hash: string }[]).find((t) =>
    t.hash.startsWith(LANDED.genesisMint),
  );
  if (!genesisTxInfo) throw new Error("genesis tx not found in history");
  const genesisOuts = await provider.fetchUTxOs(genesisTxInfo.hash);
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
    launchTxPrefix: string,
    makeScript: (seedUtxo: { txHash: string; outputIndex: number }) => PlutusScript,
    _applyDelay: number,
  ) => {
    // Koios tx_info omits inputs on this deployment, so enumerate candidate
    // seeds from historical deployer outputs (before the launch tx) and
    // verify by derivation: the right seed yields the launch output address
    // holding the settings NFT.
    const txs = (
      await Promise.all(
        [1, 2, 3, 4].map((page) =>
          provider.fetchAddressTxs(deployer.address, { page }).catch(() => []),
        ),
      )
    ).flat();
    const list = txs as unknown as { hash: string }[];
    const launchIdx = list.findIndex((t) => t.hash.startsWith(launchTxPrefix));
    if (launchIdx < 0) throw new Error(`launch tx ${launchTxPrefix} not found in history`);
    const launchHash = list[launchIdx].hash;
    const launchOutputs = await provider.fetchUTxOs(launchHash);
    const launchAddrs = new Set(launchOutputs.map((u) => u.output.address));
    const candidates: { txHash: string; outputIndex: number }[] = [];
    for (let i = launchIdx - 1; i >= 0; i--) {
      const outs = await provider.fetchUTxOs(list[i].hash).catch(() => [] as UTxO[]);
      for (const u of outs) {
        if (u.output.address === deployer.address) {
          candidates.push({ txHash: u.input.txHash, outputIndex: u.input.outputIndex });
        }
      }
      if (candidates.length > 220) break;
    }
    for (const seedUtxo of candidates) {
      const script = makeScript(seedUtxo);
      const policy = resolveScriptHash(script.code, script.version);
      const addr = builder.scriptAddress(script);
      if (!launchAddrs.has(addr)) continue;
      const us = await utxosOf(addr).catch(() => [] as UTxO[]);
      const u = us.find((x) => x.output.amount.some((a) => a.unit === policy + SETTINGS_TOKEN_NAME));
      if (u) return { hash: launchHash, seedUtxo, policy, address: addr, utxo: u };
    }
    throw new Error(`could not recover settings from ${launchTxPrefix}`);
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
