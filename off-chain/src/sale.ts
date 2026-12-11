import {
  applyParamsToScript,
  type BuiltTx,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  mConStr0,
  mConStr1,
  mint,
  type NetworkInput,
  output,
  type PartEntry,
  referenceInput,
  resolveScriptHash,
  spend,
  stringToHex,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
  guard,
} from "@meshsdk/core";
import {
  lockParts,
  type VestingDatum,
  vestingScript,
} from "@contracts-library/meshjs";

import {
  bundledBlueprint,
  findSettingsUtxo,
  findValidator,
  LANGUAGE_VERSION,
  type SettingsRef,
} from "./contract.js";

// Padlock sale bindings: the one-shot launch-token mint policy and the capped
// fixed-price allowlist sale validator (on-chain/), with buys creating
// library linear-vesting locks atomically. Framework-agnostic like
// ./contract.ts: no Node-only imports, safe in a browser bundle. The
// blueprint is the bundled CIP-57 file from `just build`.

/** Sale terms fixed by validator parameters at launch (see ARCHITECTURE.md). */
export type SaleParams = {
  /** Human token name, e.g. "PAD". */
  tokenName: string;
  /** Full supply minted once at creation. */
  totalSupply: bigint;
  /** Lovelace per whole token unit. */
  priceLovelace: bigint;
  /** Max tokens sellable (<= totalSupply). */
  cap: bigint;
  /** POSIX ms: buys close, settle opens. */
  deadline: number;
  /** Seller payment key hash (hex) — may settle. */
  sellerPkh: string;
  /** Seller bech32 address (receives unsold tokens at settle). */
  sellerAddress: string;
  /** Treasury script hash (hex) — receives proceeds; locker of vesting. */
  treasuryHash: string;
  /** Treasury bech32 address (smart-wallet enterprise address). */
  treasuryAddress: string;
  /** Vesting schedule for every allocation (POSIX ms). */
  vestingStart: number;
  vestingEnd: number;
  vestingRecovery: number;
  /** Launch fee in basis points of proceeds, paid at settle. */
  feeBps: number;
  /** Fee recipient payment key hash (hex). */
  feePkh: string;
  /** Fee recipient bech32 address. */
  feeAddress: string;
  /** Allowlisted buyer payment key hashes (hex). */
  allowed: string[];
  /**
   * Expected launch-token policy (hex) when locking pre-minted supply.
   * Pins derivation in saleScriptsFor — wallets can hold several tokens
   * sharing the asset name, so the policy must not be guessed from them.
   */
  tokenPolicy?: string;
};

export type SaleScripts = {
  mintScript: string;
  policyId: string;
  saleScript: string;
  saleAddress: string;
  /** Full asset unit (policy id + hex token name). */
  unit: string;
  vestingHash: string;
};

export type SaleProvider = IFetcher & ISubmitter;

/** `SaleDatum { sold, allowed }` as Plutus data: Constr 0 [Int, [bytes]]. */
export function saleDatumData(sold: bigint, allowed: string[]) {
  return mConStr0([sold, allowed]);
}

type SaleDatumJson = {
  constructor?: number | bigint;
  fields?: { int?: number | bigint; list?: { bytes: string }[] }[];
};

/** Decode a sale UTxO's inline datum into { sold, allowed }. */
export function decodeSaleDatum(datumCbor: string): {
  sold: bigint;
  allowed: string[];
} {
  const json = deserializeDatum<SaleDatumJson>(datumCbor);
  const [soldField, allowedField] = json.fields ?? [];
  const sold = BigInt(soldField?.int ?? 0);
  const allowed = (allowedField?.list ?? []).map((b) => b.bytes);
  return { sold, allowed };
}

/** The sale UTxO sitting at the sale address (carries an inline datum). */
export async function findSaleUtxo(
  fetcher: IFetcher,
  saleAddress: string,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(saleAddress);
  return utxos.find((u) => u.output.plutusData !== undefined);
}

export type SaleContractInput = {
  provider: SaleProvider;
  network: NetworkInput;
  /** Seller wallet: creates the sale and settles it. */
  wallet: TxWallet;
  params: SaleParams;
  /** Protocol Settings instance whose pause flag gates buys. */
  settings: SettingsRef;
  /** Optional script evaluator (defaults to the provider's). */
  evaluator?: { evaluateTx: (tx: string, additionalUtxos?: unknown[]) => Promise<unknown> };
};

export class SaleContract {
  private readonly provider: SaleProvider;
  private readonly wallet: TxWallet;
  private readonly params: SaleParams;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;
  private readonly mintCode: string;
  private readonly saleCode: string;

  constructor(input: SaleContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.params = input.params;
    this.settings = input.settings;
    this.builder = new TxBuilder({
      network: input.network,
      provider: input.provider,
      ...(input.evaluator ? { evaluator: input.evaluator as never } : {}),
    });
    if (bundledBlueprint === null) {
      throw new Error(
        "No blueprint was bundled into this build. Build the on-chain " +
          "component first (`just build`), then rebuild off-chain.",
      );
    }
    this.mintCode = findValidator(bundledBlueprint, "sale_token.mint");
    this.saleCode = findValidator(bundledBlueprint, "sale.spend");
  }

  /** The vesting script hash every buy lock must target. */
  vestingHash(): string {
    return resolveScriptHash(vestingScript().code, "V3");
  }

  /**
   * Derive the parameterised mint policy, sale validator, policy id and sale
   * address for a sale seeded by `seedUtxo`. Pure: safe for UI previews.
   */
  getScripts(seedUtxo: { txHash: string; outputIndex: number }): SaleScripts {
    const p = this.params;
    const tokenNameHex = stringToHex(p.tokenName);
    const mintScript = applyParamsToScript(
      this.mintCode,
      [
        tokenNameHex,
        mConStr0([seedUtxo.txHash, seedUtxo.outputIndex]),
        p.totalSupply,
      ],
      "Mesh",
    );
    const policyId = resolveScriptHash(mintScript, LANGUAGE_VERSION);
    const vestingHash = this.vestingHash();
    const saleScript = applyParamsToScript(
      this.saleCode,
      [
        policyId,
        tokenNameHex,
        p.priceLovelace,
        p.cap,
        BigInt(p.deadline),
        p.sellerPkh,
        p.treasuryHash,
        vestingHash,
        BigInt(p.vestingStart),
        BigInt(p.vestingEnd),
        BigInt(p.vestingRecovery),
        BigInt(p.feeBps),
        p.feePkh,
        this.settings.policyId,
        this.settings.tokenName,
      ],
      "Mesh",
    );
    return {
      mintScript,
      policyId,
      saleScript,
      saleAddress: this.builder.scriptAddress({
        code: saleScript,
        version: LANGUAGE_VERSION,
      }),
      unit: policyId + tokenNameHex,
      vestingHash,
    };
  }

  /** Token quantity currently locked in a sale UTxO. */
  private lockedTokens(utxo: UTxO, unit: string): bigint {
    const asset = utxo.output.amount.find((a) => a.unit === unit);
    return asset ? BigInt(asset.quantity) : 0n;
  }

  /**
   * Create the sale: mint the full supply once and lock it at the sale script
   * with `sold = 0` and the allowlist in the datum. Returns the UNSIGNED tx.
   */
  async createSale(): Promise<{ built: BuiltTx; scripts: SaleScripts }> {
    const { utxos } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const scripts = this.getScripts(seed);
    const p = this.params;
    const tokenNameHex = stringToHex(p.tokenName);

    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: { code: scripts.mintScript, version: LANGUAGE_VERSION },
          redeemer: { data: "" },
          assets: { [tokenNameHex]: p.totalSupply },
        }),
        output({
          address: scripts.saleAddress,
          value: { lovelace: 5_000_000n, [scripts.unit]: p.totalSupply },
          datum: {
            type: "inline",
            data: saleDatumData(0n, p.allowed),
          },
          label: "sale",
        }),
      ],
      { payer: this.wallet },
    );
    return { built, scripts };
  }

  /**
   * Create the sale by locking already-minted supply (genesis allocation)
   * held in `sourceUtxo`. Used when the token policy must pre-exist (e.g.
   * governance bootstrapped from the same genesis mint).
   */
  async createSaleFromExisting(
    sourceUtxo: UTxO,
    amount: bigint,
  ): Promise<{ built: BuiltTx; scripts: SaleScripts }> {
    const scripts = this.saleScriptsFor(sourceUtxo);
    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: sourceUtxo, label: "supply" }),
        output({
          address: scripts.saleAddress,
          value: { lovelace: 5_000_000n, [scripts.unit]: amount },
          datum: { type: "inline", data: saleDatumData(0n, this.params.allowed) },
          label: "sale",
        }),
      ],
      { payer: this.wallet },
    );
    return { built, scripts };
  }

  /** The vesting datum a buy of `amount` for `buyerPkh` must create. */
  vestingDatumFor(
    scripts: SaleScripts,
    buyerPkh: string,
    amount: bigint,
  ): VestingDatum {
    const p = this.params;
    return {
      beneficiary: { kind: "key", hash: buyerPkh },
      locker: { kind: "script", hash: p.treasuryHash },
      vesting: [
        {
          policyId: scripts.policyId,
          assetName: stringToHex(p.tokenName),
          total: amount,
        },
      ],
      startTime: p.vestingStart,
      endTime: p.vestingEnd,
      recoveryTime: p.vestingRecovery,
    };
  }

  /**
   * Buy `amount` tokens: spends the sale UTxO, advances `sold`, banks
   * `amount * price` in the sale, and locks the allocation in library
   * vesting for the buyer — atomically. Returns the UNSIGNED tx; the buyer
   * wallet is the payer and must be allowlisted. `nowMs` is the chain time
   * the validity range starts from (must be <= deadline).
   */
  async buy(
    saleUtxo: UTxO,
    amount: bigint,
    buyerWallet: TxWallet,
    buyerPkh: string,
    nowMs: number,
  ): Promise<BuiltTx> {
    const p = this.params;
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (settingsUtxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.settings.address}. Launch the protocol Settings first.`,
      );
    }
    const scripts = this.saleScriptsFor(saleUtxo);
    if (!p.allowed.includes(buyerPkh)) {
      throw new Error("Buyer is not on the sale allowlist");
    }
    const current = decodeSaleDatum(saleUtxo.output.plutusData!);
    const locked = this.lockedTokens(saleUtxo, scripts.unit);
    const inputLovelace = BigInt(
      saleUtxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0,
    );
    const vestingDatum = this.vestingDatumFor(scripts, buyerPkh, amount);
    const networkId = 0;

    const parts: PartEntry[] = [
      spend.plutus({
        utxo: saleUtxo,
        script: { code: scripts.saleScript, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr0([amount]) },
        label: "saleBuy",
      }),
      output({
        address: scripts.saleAddress,
        value: {
          lovelace: inputLovelace + amount * p.priceLovelace,
          [scripts.unit]: locked - amount,
        },
        datum: {
          type: "inline",
          data: saleDatumData(current.sold + amount, p.allowed),
        },
        label: "saleContinuation",
      }),
      ...lockParts({ datum: vestingDatum, networkId, minUtxoLovelace: 3_000_000n }),
      referenceInput({ utxo: settingsUtxo, label: "protocolSettings" }),
      validity({ from: nowMs }),
      guard.pubKey({ keyHash: buyerPkh }),
    ];
    return this.builder.build(parts, { payer: buyerWallet });
  }

  /**
   * Settle after the deadline: proceeds (minus fee) to the treasury, fee to
   * the fee address, unsold tokens back to the seller. UNSIGNED tx.
   */
  async settle(saleUtxo: UTxO, nowMs: number): Promise<BuiltTx> {
    const p = this.params;
    const scripts = this.saleScriptsFor(saleUtxo);
    const locked = this.lockedTokens(saleUtxo, scripts.unit);
    const inputLovelace = BigInt(
      saleUtxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0,
    );
    const fee = (inputLovelace * BigInt(p.feeBps)) / 10_000n;
    const parts: PartEntry[] = [
      spend.plutus({
        utxo: saleUtxo,
        script: { code: scripts.saleScript, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr1([]) },
        label: "saleSettle",
      }),
      output({
        address: p.treasuryAddress,
        value: { lovelace: inputLovelace - fee },
        label: "treasuryProceeds",
      }),
      // Lower bound doubles as the validator's "now": it must be >= deadline
      // when the tx lands, but nodes refuse future lower bounds at submit.
      // Callers wait until the deadline has passed, then build with nowMs.
      validity({ from: Math.max(nowMs, p.deadline) }),
      guard.pubKey({ keyHash: p.sellerPkh }),
    ];
    if (p.feeBps > 0) {
      parts.push(
        output({
          address: p.feeAddress,
          // Floor at 2 ADA so the output clears min-UTxO even for tiny fees;
          // the validator accepts any fee output >= the computed fee.
          value: { lovelace: fee > 2_000_000n ? fee : 2_000_000n },
          label: "launchFee",
        }),
      );
    }
    if (locked > 0n) {
      parts.push(
        output({
          address: p.sellerAddress,
          value: { lovelace: 2_000_000n, [scripts.unit]: locked },
          label: "unsoldReturn",
        }),
      );
    }
    return this.builder.build(parts, { payer: this.wallet });
  }

  /**
   * Buy/settle need this sale's scripts; the seed that parameterised the mint
   * policy is recoverable only from the create tx, so callers that created the
   * sale keep `getScripts(seed)` (and the sale UTxO). This helper rebuilds the
   * sale script from parameters already fixed in this instance + the policy
   * id read off the locked asset unit present in the UTxO.
   */
  private saleScriptsFor(saleUtxo: UTxO): SaleScripts {
    const p = this.params;
    const tokenNameHex = stringToHex(p.tokenName);
    const tokenAsset =
      (this.params.tokenPolicy
        ? saleUtxo.output.amount.find(
            (a) => a.unit === this.params.tokenPolicy + tokenNameHex,
          )
        : undefined) ??
      saleUtxo.output.amount.find(
        (a) => a.unit.endsWith(tokenNameHex) && a.unit !== "lovelace",
      );
    if (!tokenAsset) throw new Error("Sale UTxO carries no launch token");
    const policyId = tokenAsset.unit.slice(0, 56);
    const vestingHash = this.vestingHash();
    const saleScript = applyParamsToScript(
      this.saleCode,
      [
        policyId,
        tokenNameHex,
        p.priceLovelace,
        p.cap,
        BigInt(p.deadline),
        p.sellerPkh,
        p.treasuryHash,
        vestingHash,
        BigInt(p.vestingStart),
        BigInt(p.vestingEnd),
        BigInt(p.vestingRecovery),
        BigInt(p.feeBps),
        p.feePkh,
        this.settings.policyId,
        this.settings.tokenName,
      ],
      "Mesh",
    );
    return {
      mintScript: "",
      policyId,
      saleScript,
      saleAddress: this.builder.scriptAddress({
        code: saleScript,
        version: LANGUAGE_VERSION,
      }),
      unit: tokenAsset.unit,
      vestingHash,
    };
  }

  /** Find the sale UTxO produced by a create transaction. */
  async getSaleUtxo(txHash: string): Promise<UTxO | undefined> {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find((u) => u.output.plutusData !== undefined);
  }
}
