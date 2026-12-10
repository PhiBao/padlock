import {
  launchParts,
  lovelaceSpendingLimitScript,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  type SettingsDatum,
  smartWalletScript,
  smartWalletScriptAddress,
  walletConfigToData,
  walletDepositParts,
  walletMintParts,
  walletSpendParts,
  type WalletConfig,
  type WalletDatum,
} from "@contracts-library/meshjs";
import {
  type BuiltTx,
  resolveScriptHash,
  toMeshUtxo,
  type TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";

// Padlock treasury: contracts-library smart wallet (M-of-N floor read from a
// Settings instance) with a lovelace-spending-limit spender policy. Proven
// end-to-end by the T04 spike: register-on-mint, deposit, spend-under-limit,
// reject-over-limit. The wallet's spenders map is part of its datum, so the
// limit cannot be raised without an admin UpdatePermissions transaction.

export type TreasuryScripts = {
  settingsScript: ReturnType<typeof settingsScript>;
  settingsPolicy: string;
  settingsAddress: string;
  walletScript: ReturnType<typeof smartWalletScript>;
  walletAddress: string;
  walletHash: string;
  limitScript: ReturnType<typeof lovelaceSpendingLimitScript>;
  limitHash: string;
  datum: WalletDatum;
};

export function deriveTreasury(input: {
  settingsSeed: { txHash: string; outputIndex: number };
  walletSeed: { txHash: string; outputIndex: number };
  proposerPkh: string;
  members: string[];
  threshold: number;
  adminPkh: string;
  walletTokenNameHex: string;
  spendingLimit: number;
  settingsAddress: string;
  networkId: number;
}): TreasuryScripts {
  const settingsScr = settingsScript({
    seedUtxo: input.settingsSeed,
    proposeAuth: { kind: "key", hash: input.proposerPkh },
    applyAuth: { kind: "key", hash: input.proposerPkh },
    applyDelay: 0,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const settingsPolicy = resolveScriptHash(
    settingsScr.code,
    settingsScr.version,
  );
  const walletScr = smartWalletScript({
    seedUtxo: input.walletSeed,
    settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: input.walletTokenNameHex,
    admin: { kind: "key", hash: input.adminPkh },
  });
  const walletHash = resolveScriptHash(walletScr.code, walletScr.version);
  const limitScr = lovelaceSpendingLimitScript({
    wallet: { kind: "script", hash: walletHash },
    walletTokenName: input.walletTokenNameHex,
    bound: input.spendingLimit,
  });
  const limitHash = resolveScriptHash(limitScr.code, limitScr.version);
  return {
    settingsScript: settingsScr,
    settingsPolicy,
    settingsAddress: input.settingsAddress,
    walletScript: walletScr,
    walletAddress: smartWalletScriptAddress(walletScr, input.networkId),
    walletHash,
    limitScript: limitScr,
    limitHash,
    datum: {
      // Stateless spender scripts carry datum 0 (library convention).
      spenders: [{ scriptHash: limitHash, data: 0 }],
      depositors: [],
    },
  };
}

export function walletConfigDatum(config: WalletConfig): SettingsDatum {
  return { current: walletConfigToData(config), next: null, nextApply: null };
}

export async function launchWalletConfigTx(
  builder: TxBuilder,
  input: {
    wallet: TxWallet;
    scripts: TreasuryScripts;
    seedUtxo: UTxO;
    config: WalletConfig;
    proposerPkh: string;
  },
): Promise<BuiltTx> {
  const parts = launchParts({
    script: input.scripts.settingsScript,
    seedUtxo: toMeshUtxo(input.seedUtxo),
    datum: walletConfigDatum(input.config),
    applyAuth: { kind: "key", hash: input.proposerPkh },
    minUtxoLovelace: 3_000_000n,
  });
  return builder.build(parts, { payer: input.wallet });
}

export async function mintTreasuryTx(
  builder: TxBuilder,
  input: {
    wallet: TxWallet;
    scripts: TreasuryScripts;
    seedUtxo: UTxO;
    adminPkh: string;
    walletTokenNameHex: string;
  },
): Promise<BuiltTx> {
  const parts = walletMintParts({
    script: input.scripts.walletScript,
    walletTokenName: input.walletTokenNameHex,
    seedUtxo: input.seedUtxo,
    datum: input.scripts.datum,
    admin: { kind: "key", hash: input.adminPkh },
    registerScripts: [input.scripts.limitScript],
  });
  return builder.build(parts, { payer: input.wallet });
}

export async function depositTreasuryTx(
  builder: TxBuilder,
  input: {
    wallet: TxWallet;
    scripts: TreasuryScripts;
    walletUtxo: UTxO;
    lovelace: bigint;
  },
): Promise<BuiltTx> {
  const parts = walletDepositParts({
    script: input.scripts.walletScript,
    walletUtxo: input.walletUtxo,
    datum: input.scripts.datum,
    deposit: [{ unit: "lovelace", quantity: input.lovelace.toString() }],
  });
  return builder.build(parts, { payer: input.wallet });
}

/**
 * Spend from the treasury. `changeAmount` keeps the wallet NFT and every
 * other asset (full amount minus the payout) — the continuation must be a
 * subset of the wallet UTxO's value and must carry the NFT.
 */
export async function spendTreasuryTx(
  builder: TxBuilder,
  input: {
    wallet: TxWallet;
    scripts: TreasuryScripts;
    walletUtxo: UTxO;
    settingsUtxo: UTxO;
    payoutAddress: string;
    payoutLovelace: bigint;
    signers: string[];
    validFrom: number;
  },
): Promise<BuiltTx> {
  const walletLovelace = BigInt(
    input.walletUtxo.output.amount.find((a) => a.unit === "lovelace")!
      .quantity,
  );
  const parts = walletSpendParts({
    script: input.scripts.walletScript,
    walletUtxo: input.walletUtxo,
    settingsUtxo: input.settingsUtxo,
    datum: input.scripts.datum,
    payoutAddress: input.payoutAddress,
    payoutAmount: [
      { unit: "lovelace", quantity: input.payoutLovelace.toString() },
    ],
    changeAmount: input.walletUtxo.output.amount.map((a) =>
      a.unit === "lovelace"
        ? { ...a, quantity: (walletLovelace - input.payoutLovelace).toString() }
        : a,
    ),
    signers: input.signers,
    spenderScripts: [input.scripts.limitScript],
    validFrom: input.validFrom,
  });
  return builder.build(parts, { payer: input.wallet });
}

export function lovelaceOf(utxo: UTxO): bigint {
  return BigInt(
    utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
  );
}
