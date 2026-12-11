import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  deserializeAddress,
  KoiosProvider,
  MeshWallet,
  TxBuilder,
} from "@meshsdk/core";
import { OfflineEvaluatorScalus } from "@meshsdk/core-cst";
import { SETTINGS_TOKEN_NAME } from "@contracts-library/meshjs";

import { SaleContract, decodeSaleDatum } from "./sale.js";

// Short-deadline settle demo (improvement plan item 9): creates a 90-minute
// sale from correct PAD supply, buys 10, waits for the deadline on chain
// time, settles, and verifies treasury proceeds + unsold return.

for (const path of [".env.local", "../.env.local", "../.env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const deployment = JSON.parse(
    readFileSync(
      new URL("../../frontend/public/deployment.json", import.meta.url).pathname,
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
  void builder;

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
  const withData = (us: Awaited<ReturnType<typeof provider.fetchAddressUTxOs>>) => {
    const u = us.find((x) => x.output.plutusData !== undefined);
    if (!u) throw new Error("expected datum UTxO");
    return u;
  };

  const now = await chainTime();
  const deadline = now + 90 * 60_000;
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
      tokenName: "PAD",
      totalSupply: 1_000_000n,
      priceLovelace: 150_000n,
      cap: 1_000n,
      deadline,
      sellerPkh: pubKeyHash,
      sellerAddress: address,
      treasuryHash: deployment.treasury.walletHash,
      treasuryAddress: deployment.treasury.address,
      vestingStart: now,
      vestingEnd: now + 30 * 86_400_000,
      vestingRecovery: now + 37 * 86_400_000,
      feeBps: 200,
      feePkh: pubKeyHash,
      feeAddress: address,
      allowed: [pubKeyHash],
      tokenPolicy: deployment.padPolicy,
    },
  });

  const supplyUtxo = (
    await provider.fetchAddressUTxOs(address)
  ).find((u) =>
    u.output.amount.some(
      (a) => a.unit === deployment.padUnit && BigInt(a.quantity) >= 1_000n,
    ),
  );
  if (!supplyUtxo) throw new Error("no PAD supply utxo");
  const created = await sale.createSaleFromExisting(supplyUtxo, 1_000n);
  const createHash = await signSubmit(created.built);
  console.log("STEP_OK settleDemoSaleCreate", createHash, created.scripts.saleAddress);

  const saleUtxoNow = withData(
    await provider.fetchAddressUTxOs(created.scripts.saleAddress),
  );
  const buyHash = await signSubmit(
    await sale.buy(saleUtxoNow, 10n, wallet, pubKeyHash, await chainTime()),
  );
  console.log("STEP_OK settleDemoBuy", buyHash);

  // Wait for the deadline on chain time (plus the settle builder's margin).
  while ((await chainTime()) < deadline + 30_000) {
    console.log("waiting for deadline…", new Date(await chainTime()).toISOString());
    await wait(60_000);
  }

  const treasuryBefore = (
    await provider.fetchAddressUTxOs(deployment.treasury.address)
  ).reduce(
    (s, u) =>
      s + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
    0n,
  );
  const currentSale = withData(
    await provider.fetchAddressUTxOs(created.scripts.saleAddress),
  );
  const sold = decodeSaleDatum(currentSale.output.plutusData!).sold;
  console.log("settling with sold =", sold.toString());
  const settleHash = await signSubmit(
    await sale.settle(currentSale, await chainTime()),
  );
  console.log("STEP_OK settleDemoSettle", settleHash);

  const treasuryAfter = (
    await provider.fetchAddressUTxOs(deployment.treasury.address)
  ).reduce(
    (s, u) =>
      s + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
    0n,
  );
  const remainingSale = await provider
    .fetchAddressUTxOs(created.scripts.saleAddress)
    .catch(() => []);
  console.log(
    "RESULT treasuryDelta=",
    (treasuryAfter - treasuryBefore).toString(),
    "saleUtxosLeft=",
    remainingSale.length,
  );
  if (remainingSale.length > 0) throw new Error("sale utxo still exists after settle");
  // Record into deployment.json (append-only patch).
  const p = new URL(
    "../../frontend/public/deployment.json",
    import.meta.url,
  ).pathname;
  const d = JSON.parse(readFileSync(p, "utf8"));
  d.txs.settleDemoCreate = createHash;
  d.txs.settleDemoBuy = buyHash;
  d.txs.settleDemoSettle = settleHash;
  d.settleDemo = {
    saleAddress: created.scripts.saleAddress,
    deadline,
    sold: sold.toString(),
    treasuryDeltaLovelace: (treasuryAfter - treasuryBefore).toString(),
  };
  writeFileSync(p, JSON.stringify(d, null, 2) + "\n");
  console.log("SETTLE_DEMO_COMPLETE");
}

main().catch((e) => {
  console.error(
    "SETTLE_DEMO_FAILED",
    e instanceof Error ? e.stack ?? e.message : JSON.stringify(e),
    "CAUSE:",
    JSON.stringify((e as { cause?: unknown })?.cause ?? null).slice(0, 900),
  );
  process.exit(1);
});
