import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  cancelParts,
  claimParts,
  lockParts,
  type VestingDatum,
  vestingScript,
  vestingScriptAddress,
} from "@contracts-library/meshjs";
import {
  deserializeAddress,
  MeshWallet,
  resolveScriptHash,
  TxBuilder,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import {
  decodeSaleDatum,
  findSaleUtxo,
  SaleContract,
  type SaleParams,
} from "./sale.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import {
  chainTime,
  launchSettings,
  ProtocolSettings,
  settingsRefFor,
} from "./settings.js";

// End-to-end spike (T03): create sale → allowlisted buy (vesting lock) →
// beneficiary claim → settle after deadline. Runs only with a live devnet
// (INDEXER_URL) and a bundled blueprint, like the gift-card integration test.
// Treasury stand-in for the spike is the vesting script itself (a script
// credential); the real smart-wallet treasury lands in T04/T07.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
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
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= 3,
  );
  const pubKeyHash = deserializeAddress(address).pubKeyHash!;
  return { wallet, address, pubKeyHash };
}

(canRun ? describe : describe.skip)("Padlock sale on a Yaci devnet", () => {
  it("creates, sells into vesting, claims, and settles", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const seller = await brewWallet(provider);
    const buyer = await brewWallet(provider);
    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );

    // Protocol Settings (pause gate) — launched unpaused by the seller.
    const launched = await launchSettings({
      provider,
      wallet: seller.wallet,
      network,
      applyDelay: 0,
    });
    await launched.built.sign();
    await launched.built.submit();
    await waitForTx(provider, launched.built.txHash);
    const protocolSettings = new ProtocolSettings({
      provider,
      wallet: seller.wallet,
      network,
      deployment: launched.deployment,
    });
    expect(await protocolSettings.read()).toEqual({
      paused: false,
      pending: null,
    });

    const t0 = await chainTime(provider);
    const vestingHash = resolveScriptHash(vestingScript().code, "V3");
    const params: SaleParams = {
      tokenName: "PAD",
      totalSupply: 1_000n,
      priceLovelace: 150_000n,
      cap: 1_000n,
      deadline: t0 + 180_000,
      sellerPkh: seller.pubKeyHash,
      sellerAddress: seller.address,
      treasuryHash: vestingHash,
      treasuryAddress: vestingScriptAddress(0),
      vestingStart: t0 - 30_000,
      vestingEnd: t0 + 120_000,
      vestingRecovery: t0 + 180_000,
      feeBps: 200,
      feePkh: seller.pubKeyHash,
      feeAddress: seller.address,
      allowed: [buyer.pubKeyHash],
    };
    const sale = new SaleContract({
      provider,
      network,
      wallet: seller.wallet,
      params,
      settings: settingsRefFor(launched.deployment, 0),
    });

    // Create: mint 1000 PAD, lock at the sale script.
    const created = await sale.createSale();
    await created.built.sign();
    await created.built.submit();
    await waitForTx(provider, created.built.txHash);
    const saleUtxo = await sale.getSaleUtxo(created.built.txHash);
    expect(saleUtxo, "create tx should produce the sale UTxO").toBeDefined();
    expect(decodeSaleDatum(saleUtxo!.output.plutusData!).sold).toBe(0n);

    // Buy 100: continuation sold=100 + vesting lock for the buyer.
    const buy = await sale.buy(
      saleUtxo!,
      100n,
      buyer.wallet,
      buyer.pubKeyHash,
      await chainTime(provider),
    );
    await buy.sign();
    await buy.submit();
    await waitForTx(provider, buy.txHash);

    const afterBuy = await findSaleUtxo(provider, created.scripts.saleAddress);
    expect(afterBuy).toBeDefined();
    expect(decodeSaleDatum(afterBuy!.output.plutusData!).sold).toBe(100n);

    const vestingUtxos = await provider.fetchAddressUTxOs(
      vestingScriptAddress(0),
    );
    const vestingUtxo = vestingUtxos.find((u) =>
      u.output.amount.some(
        (a) => a.unit === created.scripts.unit && a.quantity === "100",
      ),
    );
    expect(vestingUtxo, "buy should create a 100-token vesting lock").toBeDefined();

    // Claim: schedule already started, so part of the allocation releases.
    const vestingDatum: VestingDatum = sale.vestingDatumFor(
      created.scripts,
      buyer.pubKeyHash,
      100n,
    );
    const claimBuilder = new TxBuilder({ network, provider });
    const claim = await claimBuilder.build(
      claimParts({
        vestingUtxo: vestingUtxo!,
        datum: vestingDatum,
        validFrom: await chainTime(provider),
        minUtxoLovelace: 3_000_000n,
      }),
      { payer: buyer.wallet },
    );
    await claim.sign();
    await claim.submit();
    await waitForTx(provider, claim.txHash);
    const buyerUtxos = await poll(
      () => provider.fetchAddressUTxOs(buyer.address),
      (us) =>
        us.some(
          (u) =>
            u.output.amount.find((a) => a.unit === created.scripts.unit) !==
            undefined,
        ),
    );
    expect(buyerUtxos.length).toBeGreaterThan(0);

    // Settle after the deadline: proceeds to treasury, unsold back to seller.
    await waitUntil(provider, params.deadline + 30_000);
    const currentSale = await findSaleUtxo(
      provider,
      created.scripts.saleAddress,
    );
    expect(currentSale).toBeDefined();
    const settle = await sale.settle(
      currentSale!,
      await chainTime(provider),
    );
    await settle.sign();
    await settle.submit();
    await waitForTx(provider, settle.txHash);

    const sellerUtxos = await poll(
      () => provider.fetchAddressUTxOs(seller.address),
      (us) =>
        us.some((u) =>
          u.output.amount.some(
            (a) => a.unit === created.scripts.unit && a.quantity === "900",
          ),
        ),
    );
    expect(sellerUtxos.length).toBeGreaterThan(0);
    const treasuryUtxos = await provider.fetchAddressUTxOs(
      vestingScriptAddress(0),
    );
    expect(treasuryUtxos.length).toBeGreaterThan(0);
  }, 600_000);

  it("locker recovers unclaimed vesting after recovery time (and not before)", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const seller = await brewWallet(provider);
    const buyer = await brewWallet(provider);
    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );
    const t0 = await chainTime(provider);
    const datum = {
      beneficiary: { kind: "key", hash: buyer.pubKeyHash } as const,
      locker: { kind: "key", hash: seller.pubKeyHash } as const,
      vesting: [{ policyId: "", assetName: "", total: 5_000_000n }],
      startTime: t0 - 10_000,
      endTime: t0 + 30_000,
      recoveryTime: t0 + 60_000,
    };
    const builder = new TxBuilder({ network, provider });
    const lockPartsTx = lockParts({ datum, networkId: 0, minUtxoLovelace: 3_000_000n });
    const lockBuilt = await builder.build(lockPartsTx, { payer: seller.wallet });
    await lockBuilt.sign();
    await lockBuilt.submit();
    await waitForTx(provider, lockBuilt.txHash);
    const lockUtxo = (await provider.fetchUTxOs(lockBuilt.txHash)).find(
      (u) => u.output.plutusData !== undefined,
    )!;
    expect(lockUtxo).toBeDefined();

    // Cancel before recovery: builder refuses (and the validator would too).
    const beforeRecovery = await chainTime(provider);
    expect(() =>
      cancelParts({
        vestingUtxo: lockUtxo,
        datum,
        validFrom: beforeRecovery,
      }),
    ).toThrow(/recoveryTime/);

    // After recovery time the locker (seller key) recovers everything.
    await waitUntil(provider, datum.recoveryTime + 5_000);
    const cancelBuilt = await builder.build(
      cancelParts({
        vestingUtxo: lockUtxo,
        datum,
        validFrom: await chainTime(provider),
      }),
      { payer: seller.wallet },
    );
    await cancelBuilt.sign();
    await cancelBuilt.submit();
    await waitForTx(provider, cancelBuilt.txHash);
    const remaining = (
      await provider.fetchAddressUTxOs(vestingScriptAddress(0))
    ).filter((u) => u.input.txHash === lockUtxo.input.txHash);
    expect(remaining.length).toBe(0);
  }, 600_000);
});
