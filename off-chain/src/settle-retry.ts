import { existsSync, readFileSync, writeFileSync } from "node:fs";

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

// Retry-settle: brute-forces the creation-time `now` (deadline = now+90min)
// by trial derivation against the live sale UTxO lock check, then settles.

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

  const saleAddress =
    "addr_test1wqyjdnj8dv0hkp8per4r53d5dxutmvu8erwjmmc35w0ur7szf8npg";
  const saleUtxo = (
    await provider.fetchAddressUTxOs(saleAddress)
  ).find((u) => u.output.plutusData !== undefined);
  if (!saleUtxo) throw new Error("settle-demo sale utxo not found");
  const sold = decodeSaleDatum(saleUtxo.output.plutusData!).sold;
  console.log("sale sold:", sold.toString(), "utxo:", saleUtxo.input.txHash.slice(0, 10));

  // Creation block time bounds the candidate `now` window.
  const createInfo = await provider.fetchTxInfo(
    "442ab5f659c679e196c6f08387ddd10126ce825b7e30ea9fd5b069edb496e7e1",
  );
  const createBlockHash = (createInfo as unknown as { block?: string }).block;
  const createBlockTime = createBlockHash
    ? Number((await provider.fetchBlockInfo(createBlockHash)).time)
    : Number((await provider.fetchLatestBlock()).time);
  console.log("create blockTime (s):", createBlockTime);
  const treasuryBefore = (
    await provider.fetchAddressUTxOs(deployment.treasury.address)
  ).reduce(
    (s, u) =>
      s +
      BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
    0n,
  );

  let settled = false;
  for (let deltaSec = 0; deltaSec >= -900 && !settled; deltaSec -= 1) {
    const nowCand = (createBlockTime + deltaSec) * 1000;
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
        deadline: nowCand + 90 * 60_000,
        sellerPkh: pubKeyHash,
        sellerAddress: address,
        treasuryHash: deployment.treasury.walletHash,
        treasuryAddress: deployment.treasury.address,
        vestingStart: nowCand,
        vestingEnd: nowCand + 30 * 86_400_000,
        vestingRecovery: nowCand + 37 * 86_400_000,
        feeBps: 200,
        feePkh: pubKeyHash,
        feeAddress: address,
        allowed: [pubKeyHash],
        tokenPolicy: deployment.padPolicy,
      },
    });
    for (let attempt = 1; attempt <= 3 && !settled; attempt++) {
      try {
        const built = await sale.settle(saleUtxo, await chainTime());
        const hash = await signSubmit(built);
        console.log("STEP_OK settleRetry (deltaSec=" + deltaSec + " attempt=" + attempt + ")", hash);
        settled = true;
        const treasuryAfter = (
          await provider.fetchAddressUTxOs(deployment.treasury.address)
        ).reduce(
          (s2, u) =>
            s2 +
            BigInt(
              u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
            ),
          0n,
        );
        const remaining = await provider
          .fetchAddressUTxOs(saleAddress)
          .catch(() => []);
        console.log(
          "RESULT treasuryDelta=",
          (treasuryAfter - treasuryBefore).toString(),
          "saleUtxosLeft=",
          remaining.length,
        );
        deployment.txs.settleDemoSettleRetry = hash;
        deployment.settleDemo = {
          saleAddress,
          deadline: nowCand + 90 * 60_000,
          sold: sold.toString(),
          treasuryDeltaLovelace: (treasuryAfter - treasuryBefore).toString(),
          settleTx: hash,
        };
        writeFileSync(deploymentPath, JSON.stringify(deployment, null, 2) + "\n");
        console.log("SETTLE_RETRY_COMPLETE");
      } catch (e) {
        const msg = e instanceof Error ? e.message : JSON.stringify(e);
        if (/locked by script|not by/.test(msg)) break; // wrong candidate: next second
        console.log(
          "candidate delta",
          deltaSec,
          "attempt",
          attempt,
          "failed differently:",
          msg.slice(0, 300),
          "CAUSE:",
          JSON.stringify((e as { cause?: unknown })?.cause ?? null).slice(0, 400),
        );
        await wait(20_000);
      }
    }
  }
  if (!settled) throw new Error("no candidate settled the sale");
}

main().catch((e) => {
  console.error(
    "SETTLE_RETRY_FAILED",
    e instanceof Error ? e.stack ?? e.message : JSON.stringify(e),
    "CAUSE:",
    JSON.stringify((e as { cause?: unknown })?.cause ?? null).slice(0, 900),
  );
  process.exit(1);
});
