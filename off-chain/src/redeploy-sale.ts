import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  claimParts,
  SETTINGS_TOKEN_NAME,
  vestingScriptAddress,
  type VestingDatum,
} from "@contracts-library/meshjs";
import {
  type BuiltTx,
  deserializeAddress,
  KoiosProvider,
  MeshWallet,
  resolveScriptHash,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import { OfflineEvaluatorScalus } from "@meshsdk/core-cst";

import { SaleContract, decodeSaleDatum } from "./sale.js";

// P0 fix: redeploy the rehearsal sale from CORRECT PAD supply (the token the
// DAO governs), demo-buy 100, and claim the vested portion on preprod.
// Updates deployment.json (sale block + txs) in place.

for (const path of [".env.local", "../.env.local", "../.env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const deploymentPath = new URL(
    "../../frontend/public/deployment.json",
    import.meta.url,
  ).pathname;
  const deployment = JSON.parse(readFileSync(deploymentPath, "utf8"));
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

  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: {
      type: "mnemonic",
      words: (process.env.MNEMONIC ?? "").trim().split(/\s+/),
    },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  const pubKeyHash = deserializeAddress(address).pubKeyHash!;
  console.log("deployer", address);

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
  const withData = (us: UTxO[]) => {
    const u = us.find((x) => x.output.plutusData !== undefined);
    if (!u) throw new Error("expected datum UTxO");
    return u;
  };

  const padUnit: string = deployment.padUnit;
  const now = await chainTime();
  const newParams = {
    tokenName: "PAD",
    totalSupply: 1_000_000n,
    priceLovelace: 150_000n,
    cap: 100_000n,
    deadline: now + 7 * 24 * 3600_000,
    vestingStart: now - 86_400_000,
    vestingEnd: now + 30 * 24 * 3600_000,
    vestingRecovery: now + 37 * 24 * 3600_000,
    feeBps: 200,
  };

  const sale = new SaleContract({
    provider,
    network: "preprod",
    wallet,
    settings: {
      policyId: deployment.protocolSettings.policyId,
      tokenName: SETTINGS_TOKEN_NAME,
      address: deployment.protocolSettings.address,
    },
    params: {
      ...newParams,
      sellerPkh: pubKeyHash,
      sellerAddress: address,
      treasuryHash: deployment.treasury.walletHash,
      treasuryAddress: deployment.treasury.address,
      feePkh: pubKeyHash,
      feeAddress: address,
      allowed: [pubKeyHash],
      tokenPolicy: deployment.padPolicy,
    },
  });

  // Supply: deployer UTxO holding >= cap of THE governed PAD unit.
  const all = await provider.fetchAddressUTxOs(address);
  const supplyUtxo = all.find((u) =>
    u.output.amount.some(
      (a) => a.unit === padUnit && BigInt(a.quantity) >= newParams.cap,
    ),
  );
  if (!supplyUtxo) throw new Error(`no ${padUnit.slice(0, 12)} supply utxo >= cap`);
  const supplyUnit = supplyUtxo.output.amount.find((a) => a.unit === padUnit)!.unit;
  if (supplyUnit !== padUnit) throw new Error("supply unit mismatch (refusing)");
  console.log("supply utxo", supplyUtxo.input.txHash.slice(0, 10), supplyUnit.slice(0, 16));

  const created = await sale.createSaleFromExisting(supplyUtxo, newParams.cap);
  if (created.scripts.policyId !== deployment.padPolicy) {
    throw new Error(
      `sale policy mismatch: derived ${created.scripts.policyId.slice(0, 12)} vs deployment ${String(deployment.padPolicy).slice(0, 12)}`,
    );
  }
  const createHash = await signSubmit(created.built);
  console.log("STEP_OK saleCreate", createHash);

  // Demo buy 100 (deployer is the allowlisted rehearsal buyer).
  const saleUtxoNow = withData(
    await provider.fetchAddressUTxOs(created.scripts.saleAddress),
  );
  const soldBefore = decodeSaleDatum(saleUtxoNow.output.plutusData!).sold;
  console.log("sold before buy:", soldBefore.toString());
  const buyBuilt = await sale.buy(
    saleUtxoNow,
    100n,
    wallet,
    pubKeyHash,
    await chainTime(),
  );
  const buyHash = await signSubmit(buyBuilt);
  console.log("STEP_OK saleDemoBuy", buyHash);

  // Verify: sale datum sold == 100; vesting lock exists with our PAD.
  const afterBuy = withData(
    await provider.fetchAddressUTxOs(created.scripts.saleAddress),
  );
  const soldAfter = decodeSaleDatum(afterBuy.output.plutusData!).sold;
  console.log("sold after buy:", soldAfter.toString());
  const lockUtxos = (
    await provider.fetchAddressUTxOs(vestingScriptAddress(0))
  ).filter((u) =>
    u.output.amount.some((a) => a.unit === padUnit && a.quantity === "100"),
  );
  const lock = lockUtxos[0];
  if (!lock) throw new Error("demo vesting lock not found");
  console.log("lock", lock.input.txHash.slice(0, 10), lock.output.address.slice(0, 30));

  // Claim the vested portion (schedule started 1 day ago → ~3 tokens).
  const datum: VestingDatum = {
    beneficiary: { kind: "key", hash: pubKeyHash },
    locker: { kind: "script", hash: deployment.treasury.walletHash },
    vesting: [
      {
        policyId: deployment.padPolicy,
        assetName: padUnit.slice(56),
        total: 100n,
      },
    ],
    startTime: newParams.vestingStart,
    endTime: newParams.vestingEnd,
    recoveryTime: newParams.vestingRecovery,
  };
  const claimBuilt = await builder.build(
    claimParts({
      vestingUtxo: lock,
      datum,
      validFrom: await chainTime(),
      minUtxoLovelace: 3_000_000n,
    }),
    { payer: wallet },
  );
  const claimHash = await signSubmit(claimBuilt);
  console.log("STEP_OK vestingClaim", claimHash);

  // Persist: replace sale block + txs.
  deployment.sale = {
    address: created.scripts.saleAddress,
    policyId: deployment.padPolicy,
    saleScriptHash: resolveScriptHash(created.scripts.saleScript, "V3"),
    params: {
      tokenName: "PAD",
      totalSupply: "1000000",
      priceLovelace: "150000",
      cap: "100000",
      deadline: newParams.deadline,
      vestingStart: newParams.vestingStart,
      vestingEnd: newParams.vestingEnd,
      vestingRecovery: newParams.vestingRecovery,
      feeBps: 200,
    },
  };
  deployment.txs.saleCreate = createHash;
  deployment.txs.saleDemoBuy = buyHash;
  deployment.txs.vestingDemoClaim = claimHash;
  deployment.saleRedeployed = {
    note: "Previous sale (wrong token policy from orphan genesis) superseded by correct PAD sale; old sale address retained in git history.",
    createTx: createHash,
    buyTx: buyHash,
    claimTx: claimHash,
    lockUtxo: lock.input,
  };
  writeFileSync(deploymentPath, JSON.stringify(deployment, null, 2) + "\n");
  console.log("DEPLOYMENT_UPDATED", deploymentPath);
}

main().catch((e) => {
  console.error(
    "REDEPLOY_FAILED",
    e instanceof Error ? e.stack ?? e.message : JSON.stringify(e),
    "CAUSE:",
    JSON.stringify((e as { cause?: unknown })?.cause ?? null).slice(0, 900),
  );
  process.exit(1);
});
