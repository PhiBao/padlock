import {
  BlockfrostProvider,
  KoiosProvider,
  type IFetcher,
  type ISubmitter,
} from "@meshsdk/core";

export type ProviderKind = "koios" | "blockfrost";
export type ChainProvider = IFetcher & ISubmitter;

export function makeProvider(kind: ProviderKind, apiKey: string): ChainProvider {
  if (kind === "blockfrost") {
    // Hosted Blockfrost keys are network-scoped by their prefix; a preprod
    // project id selects the preprod API.
    return new BlockfrostProvider(apiKey) as ChainProvider;
  }
  return new KoiosProvider("preprod", apiKey) as ChainProvider;
}

/** Current chain time in POSIX ms (never the local clock for money flows). */
export async function chainTimeMs(
  kind: ProviderKind,
  apiKey: string,
): Promise<number> {
  if (kind === "koios") {
    const res = await fetch("https://preprod.koios.rest/api/v1/tip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const [tip] = (await res.json()) as { block_time: number }[];
    return tip.block_time * 1000;
  }
  const res = await fetch(
    "https://cardano-preprod.blockfrost.io/api/v0/blocks/latest",
    { headers: { project_id: apiKey } },
  );
  const block = (await res.json()) as { time: number };
  return block.time * 1000;
}

export const explorerTx = (hash: string) =>
  `https://preprod.cardanoscan.io/transaction/${hash}`;
export const explorerAddress = (addr: string) =>
  `https://preprod.cardanoscan.io/address/${addr}`;

export type Deployment = {
  network: string;
  deployer: string;
  voter: string;
  padPolicy: string;
  padUnit: string;
  daoSettings: {
    address: string;
    policyId: string;
    seedUtxo: { txHash: string; outputIndex: number };
    proposerPkh: string;
    applyDelay: number;
    stakeValidator: string;
    proposalValidator: string;
    voteValidator: string;
    pollEffectHash: string;
  };
  protocolSettings: {
    address: string;
    policyId: string;
    seedUtxo: { txHash: string; outputIndex: number };
    proposerPkh: string;
    applyDelay: number;
  };
  walletConfigSettings: {
    address: string;
    policyId: string;
    seedUtxo: { txHash: string; outputIndex: number };
    proposerPkh: string;
    config: { members: string[]; threshold: number };
  };
  treasury: {
    address: string;
    walletHash: string;
    limitHash: string;
    walletSeed: { txHash: string; outputIndex: number };
    adminPkh: string;
    walletTokenNameHex: string;
    spendingLimit: number;
  };
  sale: {
    address: string;
    policyId: string;
    saleScriptHash: string;
    params: {
      tokenName: string;
      totalSupply: string;
      priceLovelace: string;
      cap: string;
      deadline: number;
      vestingStart: number;
      vestingEnd: number;
      vestingRecovery: number;
      feeBps: number;
    };
  };
  txs: Record<string, string>;
};

export async function loadDeployment(): Promise<Deployment | null> {
  try {
    const res = await fetch("./deployment.json");
    if (!res.ok) return null;
    return (await res.json()) as Deployment;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------ PlutusJSON walk

export type Plu = {
  constructor?: number | bigint;
  fields?: Plu[];
  int?: number | bigint;
  bytes?: string;
  list?: Plu[];
};

export const constrIdx = (v: Plu | undefined) =>
  typeof v?.constructor === "number" || typeof v?.constructor === "bigint"
    ? Number(v.constructor)
    : -1;

export function listOf(v: Plu | undefined): Plu[] {
  if (!v) return [];
  if (Array.isArray(v)) return v as unknown as Plu[];
  return v.list ?? [];
}

export type Cred = { kind: "key" | "script"; hash: string };
export function credOf(v: Plu): Cred {
  return {
    kind: constrIdx(v) === 0 ? "key" : "script",
    hash: v.fields?.[0]?.bytes ?? "",
  };
}

export type VestingPosition = {
  beneficiary: Cred;
  locker: Cred;
  assets: { policyId: string; assetName: string; total: bigint }[];
  startTime: number;
  endTime: number;
  recoveryTime: number;
};

export function decodeVestingDatum(j: Plu): VestingPosition {
  const [beneficiaryF, lockerF, vestingF, startF, endF, recoveryF] =
    j.fields ?? [];
  return {
    beneficiary: credOf(beneficiaryF!),
    locker: credOf(lockerF!),
    assets: listOf(vestingF).map((a) => ({
      policyId: a.fields?.[0]?.bytes ?? "",
      assetName: a.fields?.[1]?.bytes ?? "",
      total: BigInt(a.fields?.[2]?.int ?? 0),
    })),
    startTime: Number(startF?.int ?? 0),
    endTime: Number(endF?.int ?? 0),
    recoveryTime: Number(recoveryF?.int ?? 0),
  };
}

/** ProtocolSettings pause flag from a settings datum's `current` field. */
export function decodePaused(settingsDatumJson: Plu): boolean | null {
  const current = settingsDatumJson.fields?.[0];
  if (!current || constrIdx(current) !== 0) return null;
  return constrIdx(current.fields?.[0]) === 1;
}

export function fmtAda(lovelace: bigint): string {
  const whole = lovelace / 1_000_000n;
  const frac = (lovelace % 1_000_000n).toString().padStart(6, "0");
  return `${whole.toString()}.${frac.replace(/0+$/, "") || "0"}`;
}

export function fmtTime(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

export function shortHash(h: string): string {
  return h.length > 14 ? `${h.slice(0, 7)}…${h.slice(-4)}` : h;
}
