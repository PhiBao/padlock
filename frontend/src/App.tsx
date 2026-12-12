import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BrowserWallet,
  deserializeAddress,
  deserializeDatum,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import {
  applyParts,
  claimParts,
  type ProposalDatum,
  proposalScriptAddress,
  settingsTypedScript,
  SETTINGS_TOKEN_NAME,
  stakeScriptAddress,
  vestingScriptAddress,
  voteScriptAddress,
  vestedQuantity,
} from "@contracts-library/meshjs";
import {
  acceptDraftTxParts,
  createProposalTxParts,
  createStakePositionTx,
  decodeProposalDatum,
  decodeSettingsDatum,
  decodeStakeDatum,
  deriveDaoScripts,
  endProposalTxParts,
  endVotingTxParts,
  proposalPhases,
  tallyTxParts,
  voteTxParts,
  type DaoContext,
} from "padlock-off-chain";
import {
  decodeSaleDatum,
  findSaleUtxo,
  SaleContract,
  type SaleParams,
} from "padlock-off-chain";
import {
  deriveTreasury,
  lovelaceOf,
  spendTreasuryTx,
  type TreasuryScripts,
} from "padlock-off-chain";

import {
  chainTimeMs,
  decodePaused,
  decodeVestingDatum,
  explorerAddress,
  explorerTx,
  fmtAda,
  fmtTime,
  loadDeployment,
  makeProvider,
  shortHash,
  type Deployment,
  type Plu,
  type ProviderKind,
} from "./lib/chain";

type WalletInfo = {
  name: string;
  wallet: BrowserWallet;
  address: string;
  pubKeyHash: string;
};

const Mark = () => (
  <svg className="brand-mark" viewBox="0 0 64 64" aria-hidden>
    <rect width="64" height="64" rx="10" fill="#11161f" stroke="#232c3a" />
    <path d="M22 30v-6a10 10 0 0 1 20 0v6" fill="none" stroke="#E3B341" strokeWidth="5" />
    <rect x="17" y="30" width="30" height="22" rx="3" fill="#E3B341" />
    <rect x="29" y="37" width="6" height="9" rx="3" fill="#11161f" />
  </svg>
);

// ------------------------------------------------------------------ listings

/** A sale created from this browser, persisted so it lists on Discover. */
type StoredSale = {
  tokenName: string;
  saleAddress: string;
  policyId: string;
  unit: string;
  txHash: string;
  totalSupply: string;
  cap: string;
  priceLovelace: string;
  deadline: number;
  vestingStart: number;
  vestingEnd: number;
  vestingRecovery: number;
  feeBps: number;
  sellerPkh: string;
  sellerAddress: string;
  feePkh: string;
  feeAddress: string;
  allowed: string[];
};

type SaleListing = StoredSale & {
  id: string;
  source: "deployment" | "created";
};

type SaleState = { utxo: UTxO | null; sold: bigint | null };

type Route =
  | { name: "discover" }
  | { name: "token"; id: string }
  | { name: "launch" }
  | { name: "portfolio" }
  | { name: "governance" }
  | { name: "treasury" };

function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#\/?/, "");
  if (raw === "launch") return { name: "launch" };
  if (raw === "portfolio") return { name: "portfolio" };
  if (raw === "governance") return { name: "governance" };
  if (raw === "treasury") return { name: "treasury" };
  if (raw.startsWith("token/")) {
    try {
      return { name: "token", id: decodeURIComponent(raw.slice("token/".length)) };
    } catch {
      return { name: "discover" };
    }
  }
  return { name: "discover" };
}

function loadCreatedSales(): StoredSale[] {
  try {
    const raw = localStorage.getItem("padlock.createdSales");
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s): s is StoredSale =>
        !!s &&
        typeof s === "object" &&
        typeof (s as StoredSale).saleAddress === "string" &&
        typeof (s as StoredSale).tokenName === "string",
    );
  } catch {
    return [];
  }
}

function deploymentListing(d: Deployment): SaleListing {
  const p = d.sale.params;
  const deployerPkh = deserializeAddress(d.deployer).pubKeyHash!;
  return {
    id: "pad",
    source: "deployment",
    tokenName: p.tokenName,
    saleAddress: d.sale.address,
    policyId: d.padPolicy,
    unit: d.padUnit,
    txHash: "",
    totalSupply: p.totalSupply,
    cap: p.cap,
    priceLovelace: p.priceLovelace,
    deadline: p.deadline,
    vestingStart: p.vestingStart,
    vestingEnd: p.vestingEnd,
    vestingRecovery: p.vestingRecovery,
    feeBps: p.feeBps,
    sellerPkh: deployerPkh,
    sellerAddress: d.deployer,
    feePkh: deployerPkh,
    feeAddress: d.deployer,
    allowed: [deployerPkh],
  };
}

const fmtInt = (n: bigint): string => n.toLocaleString("en-US");

function saleProgress(l: SaleListing, sold: bigint | null): number {
  const cap = BigInt(l.cap);
  if (sold === null || cap <= 0n) return 0;
  return Math.min(100, Number((sold * 1000n) / cap) / 10);
}

function isSaleEnded(
  l: SaleListing,
  sold: bigint | null,
  chainNow: number | null,
): boolean {
  if (sold !== null && sold >= BigInt(l.cap)) return true;
  return chainNow !== null && chainNow > l.deadline;
}

function endsInLabel(l: SaleListing, chainNow: number | null): string {
  if (chainNow === null) return "—";
  const diff = l.deadline - chainNow;
  if (diff <= 0) return `ended ${fmtTime(l.deadline)}`;
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}m left`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h left`;
  return `${Math.floor(hours / 24)}d left`;
}

function vestingDaysLabel(l: SaleListing): string {
  const days = Math.round((l.vestingEnd - l.vestingStart) / 86_400_000);
  return `${days}d`;
}

export default function App() {
  const [providerKind, setProviderKind] = useState<ProviderKind>(
    () => (localStorage.getItem("padlock.provider") as ProviderKind) || "koios",
  );
  const [apiKey, setApiKey] = useState(() => {
    const stored = localStorage.getItem("padlock.apikey") || "";
    // Koios/Blockfrost keys are short; a long stored value is stale/corrupt
    // (e.g. a pasted env line) — prefer the deployed key in that case.
    if (stored && stored.length <= 80) return stored;
    return import.meta.env.VITE_PREPROD_API_KEY || stored;
  });
  const [deployment, setDeployment] = useState<Deployment | null>(null);
  const [wallet, setWallet] = useState<WalletInfo | null>(null);
  const [wallets, setWallets] = useState<{ name: string }[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const provider = useMemo(
    () => makeProvider(providerKind, apiKey.trim()),
    [providerKind, apiKey],
  );
  const nowMs = useCallback(
    () => chainTimeMs(providerKind, apiKey.trim()),
    [providerKind, apiKey],
  );

  const [saleUtxo, setSaleUtxo] = useState<UTxO | null>(null);
  const [saleSold, setSaleSold] = useState<bigint | null>(null);
  const [paused, setPaused] = useState<boolean | null>(null);
  const [treasuryBal, setTreasuryBal] = useState<bigint | null>(null);
  const [chainNow, setChainNow] = useState<number | null>(null);
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));
  const [createdSales, setCreatedSales] = useState<StoredSale[]>(loadCreatedSales);
  const [createdStates, setCreatedStates] = useState<Record<string, SaleState>>({});

  useEffect(() => {
    void loadDeployment().then(setDeployment);
    void BrowserWallet.getAvailableWallets()
      .then((w) => setWallets(w.map((x) => ({ name: x.name }))))
      .catch(() => setWallets([]));
  }, []);

  useEffect(() => {
    const onHash = () => {
      setRoute(parseRoute(window.location.hash));
      window.scrollTo({ top: 0 });
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("padlock.createdSales", JSON.stringify(createdSales));
    } catch {}
  }, [createdSales]);

  const refresh = useCallback(async () => {
    if (!deployment) return;
    try {
      const now = await nowMs();
      setChainNow(now);
      const su = await findSaleUtxo(provider, deployment.sale.address);
      setSaleUtxo(su ?? null);
      setSaleSold(
        su?.output.plutusData
          ? decodeSaleDatum(su.output.plutusData).sold
          : null,
      );
      const pUtxos = await provider.fetchAddressUTxOs(
        deployment.protocolSettings.address,
      );
      const pUtxo = pUtxos.find((u) => u.output.plutusData);
      setPaused(
        pUtxo?.output.plutusData
          ? decodePaused(
              deserializeDatum<Plu>(pUtxo.output.plutusData),
            )
          : null,
      );
      const tUtxos = await provider.fetchAddressUTxOs(
        deployment.treasury.address,
      );
      setTreasuryBal(
        tUtxos.reduce((s, u) => s + lovelaceOf(u), 0n),
      );
      // Browser-created sales: best-effort per sale so one stale listing
      // never blocks the deployment read above.
      for (const s of createdSales) {
        try {
          const cu = await findSaleUtxo(provider, s.saleAddress);
          setCreatedStates((prev) => ({
            ...prev,
            [s.saleAddress]: {
              utxo: cu ?? null,
              sold: cu?.output.plutusData
                ? decodeSaleDatum(cu.output.plutusData).sold
                : null,
            },
          }));
        } catch {}
      }
    } catch (e) {
      setError(
        `Chain read failed (${providerKind}). Paste a provider key above, then refresh. ${String(e).slice(0, 160)}`,
      );
    }
  }, [deployment, provider, providerKind, nowMs, createdSales]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const connect = async (name: string) => {
    setError(null);
    try {
      const bw = await BrowserWallet.enable(name);
      const address = await bw.getChangeAddress();
      if (!address.startsWith("addr_test1")) {
        throw new Error(
          "Connected wallet is not on a testnet. Switch it to Preprod (or Preview) and reconnect — Padlock only runs on testnets.",
        );
      }
      const pubKeyHash = deserializeAddress(address).pubKeyHash!;
      setWallet({ name, wallet: bw, address, pubKeyHash });
      setNotice(`Connected ${name}.`);
    } catch (e) {
      setError(`Wallet connection failed: ${String(e).slice(0, 240)}`);
    }
  };

  const signSubmit = async (
    built: { tx: string },
    label: string,
  ): Promise<string> => {
    if (!wallet) throw new Error("Connect a wallet first.");
    const signed = await wallet.wallet.signTx(built.tx, true);
    const hash = await wallet.wallet.submitTx(signed);
    setNotice(`${label} submitted: ${hash}`);
    return hash as unknown as string;
  };

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(`${label} failed: ${String(e).slice(0, 500)}`);
    } finally {
      setBusy(null);
    }
  };

  const saleParams: SaleParams | null = useMemo(() => {
    if (!deployment || !wallet) return null;
    const p = deployment.sale.params;
    return {
      tokenName: p.tokenName,
      totalSupply: BigInt(p.totalSupply),
      priceLovelace: BigInt(p.priceLovelace),
      cap: BigInt(p.cap),
      deadline: p.deadline,
      sellerPkh: deployment.deployer
        ? deserializeAddress(deployment.deployer).pubKeyHash!
        : wallet.pubKeyHash,
      sellerAddress: deployment.deployer || wallet.address,
      treasuryHash: deployment.treasury.walletHash,
      treasuryAddress: deployment.treasury.address,
      vestingStart: p.vestingStart,
      vestingEnd: p.vestingEnd,
      vestingRecovery: p.vestingRecovery,
      feeBps: p.feeBps,
      feePkh: deserializeAddress(deployment.deployer).pubKeyHash!,
      feeAddress: deployment.deployer,
      allowed: [deserializeAddress(deployment.deployer).pubKeyHash!],
      tokenPolicy: deployment.padPolicy,
    };
  }, [deployment, wallet]);

  const demoSale = useMemo(() => {
    if (!deployment || !saleParams || !wallet) return null;
    return new SaleContract({
      provider,
      network: "preprod",
      wallet: wallet.wallet,
      params: saleParams,
      settings: {
        policyId: deployment.protocolSettings.policyId,
        tokenName: SETTINGS_TOKEN_NAME,
        address: deployment.protocolSettings.address,
      },
    });
  }, [deployment, saleParams, wallet, provider]);

  const daoScripts = useMemo(() => {
    if (!deployment) return null;
    const d = deployment.daoSettings;
    return deriveDaoScripts({
      stakeTokenPolicy: deployment.padPolicy,
      stakeTokenNameHex: deployment.padUnit.slice(56),
      settingsSeed: d.seedUtxo,
      proposerPkh: d.proposerPkh,
      applyDelay: d.applyDelay,
      settingsAddress: d.address,
    });
  }, [deployment]);

  const treasuryScripts: TreasuryScripts | null = useMemo(() => {
    if (!deployment) return null;
    const t = deployment.treasury;
    const w = deployment.walletConfigSettings;
    return deriveTreasury({
      settingsSeed: w.seedUtxo,
      walletSeed: t.walletSeed,
      proposerPkh: w.proposerPkh,
      members: w.config.members,
      threshold: w.config.threshold,
      adminPkh: t.adminPkh,
      walletTokenNameHex: t.walletTokenNameHex,
      spendingLimit: t.spendingLimit,
      settingsAddress: w.address,
      networkId: 0,
    });
  }, [deployment]);

  const soldPct =
    saleSold !== null && deployment
      ? Number((saleSold * 1000n) / BigInt(deployment.sale.params.cap)) / 10
      : 0;

  const listings: SaleListing[] = useMemo(() => {
    const base: SaleListing[] = deployment ? [deploymentListing(deployment)] : [];
    const created: SaleListing[] = createdSales
      .filter((s) => s.saleAddress !== deployment?.sale.address)
      .map((s) => ({ ...s, id: s.saleAddress, source: "created" as const }));
    return [...base, ...created];
  }, [deployment, createdSales]);

  const createdContracts = useMemo<Record<string, SaleContract>>(() => {
    if (!deployment || !wallet) return {};
    const out: Record<string, SaleContract> = {};
    for (const s of createdSales) {
      try {
        out[s.saleAddress] = new SaleContract({
          provider,
          network: "preprod",
          wallet: wallet.wallet,
          settings: {
            policyId: deployment.protocolSettings.policyId,
            tokenName: SETTINGS_TOKEN_NAME,
            address: deployment.protocolSettings.address,
          },
          params: {
            tokenName: s.tokenName,
            totalSupply: BigInt(s.totalSupply),
            priceLovelace: BigInt(s.priceLovelace),
            cap: BigInt(s.cap),
            deadline: s.deadline,
            sellerPkh: s.sellerPkh,
            sellerAddress: s.sellerAddress,
            treasuryHash: deployment.treasury.walletHash,
            treasuryAddress: deployment.treasury.address,
            vestingStart: s.vestingStart,
            vestingEnd: s.vestingEnd,
            vestingRecovery: s.vestingRecovery,
            feeBps: s.feeBps,
            feePkh: s.feePkh,
            feeAddress: s.feeAddress,
            allowed: s.allowed,
            tokenPolicy: s.policyId,
          },
        });
      } catch {}
    }
    return out;
  }, [createdSales, deployment, wallet, provider]);

  const resolveSale = useCallback(
    (l: SaleListing): ResolvedSale => {
      if (l.source === "deployment") {
        return { contract: demoSale, saleUtxo, sold: saleSold };
      }
      const st = createdStates[l.saleAddress];
      return {
        contract: createdContracts[l.saleAddress] ?? null,
        saleUtxo: st?.utxo ?? null,
        sold: st?.sold ?? null,
      };
    },
    [demoSale, saleUtxo, saleSold, createdStates, createdContracts],
  );

  const handleCreatedSale = useCallback((sale: StoredSale) => {
    setCreatedSales((prev) => [
      sale,
      ...prev.filter((s) => s.saleAddress !== sale.saleAddress),
    ].slice(0, 24));
    window.location.hash = `#/token/${encodeURIComponent(sale.saleAddress)}`;
  }, []);

  const activeListing =
    route.name === "token"
      ? listings.find((l) => l.id === route.id) ?? null
      : null;
  const activeResolved: ResolvedSale = activeListing
    ? resolveSale(activeListing)
    : { contract: null, saleUtxo: null, sold: null };
  const routeKey =
    route.name === "token" ? `token:${route.id}` : route.name;

  return (
    <div className="console">
      <header className="topbar">
        <a className="brand" href="#/" aria-label="Padlock home">
          <Mark />
          <span>
            <span className="brand-name">PADLOCK</span>
            <span className="brand-sub">
              Launch · Buy · Vest — Cardano tokens in minutes
            </span>
          </span>
        </a>
        <nav className="main-nav" aria-label="Padlock pages">
          <a
            href="#/"
            className={route.name === "discover" || route.name === "token" ? "active" : ""}
          >
            Discover
          </a>
          <a href="#/launch" className={route.name === "launch" ? "active" : ""}>
            Launch token
          </a>
          <a href="#/portfolio" className={route.name === "portfolio" ? "active" : ""}>
            Portfolio
          </a>
          <a href="#/governance" className={route.name === "governance" ? "active" : ""}>
            Governance
          </a>
          <a href="#/treasury" className={route.name === "treasury" ? "active" : ""}>
            Treasury
          </a>
        </nav>
        <div className="topbar-right">
          <span className={`beacon ${paused ? "paused" : ""}`}>
            <span className="dot" />
            {paused === null
              ? "Preprod · …"
              : paused
                ? "Preprod · Paused"
                : "Preprod · Live"}
          </span>
          <details className="network-menu">
            <summary>Network</summary>
            <div className="network-panel">
              <label className="field">
                <span>Chain data provider</span>
                <select
                  aria-label="Provider"
                  value={providerKind}
                  onChange={(e) => {
                    setProviderKind(e.target.value as ProviderKind);
                    localStorage.setItem("padlock.provider", e.target.value);
                  }}
                >
                  <option value="koios">Koios</option>
                  <option value="blockfrost">Blockfrost</option>
                </select>
              </label>
              <label className="field">
                <span>Preprod provider key</span>
                <input
                  type="password"
                  placeholder="Paste your provider key"
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    localStorage.setItem("padlock.apikey", e.target.value);
                  }}
                />
              </label>
              <p className="hint">
                Reads chain state through your provider. Keys stay in this
                browser and only go to the provider you choose.
              </p>
              <div className="btnrow">
                <button className="ghost" onClick={() => void refresh()}>
                  Refresh chain state
                </button>
              </div>
            </div>
          </details>
          {wallet ? (
            <span className="beacon wallet-chip" title={wallet.address}>
              <span className="dot" />
              {wallet.name} · {shortHash(wallet.pubKeyHash)}
            </span>
          ) : wallets.length > 0 ? (
            wallets.map((w) => (
              <button
                key={w.name}
                className="act wallet-connect"
                onClick={() => void connect(w.name)}
              >
                Connect {wallets.length === 1 ? "wallet" : w.name}
              </button>
            ))
          ) : (
            <span className="beacon">No CIP-30 wallet found</span>
          )}
        </div>
      </header>

      {error && (
        <div className="notice err" role="alert">
          <b>Action failed.</b> {error}
        </div>
      )}
      {notice && (
        <div className="notice ok">
          <b>Done.</b> {notice}
        </div>
      )}

      {!deployment && (
        <div className="empty">
          <b style={{ color: "var(--paper)" }}>Deployment record not loaded.</b>{" "}
          Padlock reads <span className="mono">deployment.json</span> (written
          by the preprod deploy script). Sale listings appear on Discover as
          soon as it loads — nothing here is mocked.
        </div>
      )}

      <main key={routeKey}>
        {route.name === "discover" && (
          <DiscoverPage
            deployment={deployment}
            listings={listings}
            resolve={resolveSale}
            wallet={wallet}
            wallets={wallets}
            connect={(name) => void connect(name)}
            chainNow={chainNow}
            paused={paused}
            treasuryBal={treasuryBal}
            busy={busy}
            run={run}
            signSubmit={signSubmit}
            nowMs={nowMs}
            refresh={refresh}
          />
        )}
        {route.name === "token" && (
          <TokenPage
            deployment={deployment}
            listing={activeListing}
            contract={activeResolved.contract}
            saleUtxo={activeResolved.saleUtxo}
            sold={activeResolved.sold}
            wallet={wallet}
            wallets={wallets}
            connect={(name) => void connect(name)}
            chainNow={chainNow}
            paused={paused}
            busy={busy}
            run={run}
            signSubmit={signSubmit}
            nowMs={nowMs}
            refresh={refresh}
          />
        )}
        {route.name === "launch" && (
          <LaunchSection
            wallet={wallet}
            busy={busy}
            run={run}
            signSubmit={signSubmit}
            provider={provider}
            deployment={deployment}
            nowMs={nowMs}
            onCreated={handleCreatedSale}
          />
        )}
        {route.name === "portfolio" && (
          <VestingSection
            wallet={wallet}
            provider={provider}
            busy={busy}
            run={run}
            signSubmit={signSubmit}
            nowMs={nowMs}
          />
        )}
        {route.name === "governance" && (
          <GovernanceSection
            deployment={deployment}
            wallet={wallet}
            provider={provider}
            daoScripts={daoScripts}
            paused={paused}
            busy={busy}
            run={run}
            signSubmit={signSubmit}
            nowMs={nowMs}
            refresh={refresh}
          />
        )}
        {route.name === "treasury" && (
          <TreasurySection
            deployment={deployment}
            wallet={wallet}
            provider={provider}
            scripts={treasuryScripts}
            busy={busy}
            run={run}
            signSubmit={signSubmit}
            nowMs={nowMs}
          />
        )}
      </main>

      <footer className="foot">
        Padlock routes every preprod action through the contracts built in
        this repo and by contracts-library (beta, pre-audit). Amounts marked
        “projected” are computed locally; only confirmed UTxOs are shown as
        state. Sales you launch are saved in this browser so they appear on
        Discover. Keys you paste stay in this browser (localStorage) and are
        never sent anywhere except your chosen provider.
      </footer>
    </div>
  );

}

// ------------------------------------------------------------------ sections

function SectionHead({ n, title, lede }: { n: string; title: string; lede: string }) {
  return (
    <>
      <div className="flow-head">
        <span className="flow-num">{n}</span>
        <h2 className="flow-title">{title}</h2>
      </div>
      <p className="flow-lede">{lede}</p>
    </>
  );
}

function LaunchSection(props: {
  wallet: WalletInfo | null;
  busy: string | null;
  run: (label: string, fn: () => Promise<void>) => Promise<void>;
  signSubmit: (built: { tx: string }, label: string) => Promise<string>;
  provider: ReturnType<typeof makeProvider>;
  deployment: Deployment | null;
  nowMs: () => Promise<number>;
  onCreated?: (sale: StoredSale) => void;
}) {
  const [tokenName, setTokenName] = useState("PAD2");
  const [supply, setSupply] = useState("1000000");
  const [priceAda, setPriceAda] = useState("0.15");
  const [cap, setCap] = useState("100000");
  const [daysToDeadline, setDaysToDeadline] = useState("7");
  const [vestingDays, setVestingDays] = useState("30");
  const [extraAllowed, setExtraAllowed] = useState("");

  const create = () =>
    props.run("Create sale", async () => {
      if (!props.wallet) throw new Error("Connect a wallet first.");
      if (!props.deployment)
        throw new Error("No deployment loaded (protocol settings + treasury required).");
      const now = await props.nowMs();
      const deadline = now + Number(daysToDeadline) * 86_400_000;
      const vestingStart = now;
      const vestingEnd = now + Number(vestingDays) * 86_400_000;
      const extra = extraAllowed
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((a) => {
          try {
            return deserializeAddress(a).pubKeyHash!;
          } catch {
            throw new Error(`Invalid allowlist address: ${a.slice(0, 24)}…`);
          }
        });
      const d = props.deployment;
      const contract = new SaleContract({
        provider: props.provider,
        network: "preprod",
        wallet: props.wallet.wallet,
        settings: {
          policyId: d.protocolSettings.policyId,
          tokenName: SETTINGS_TOKEN_NAME,
          address: d.protocolSettings.address,
        },
        params: {
          tokenName,
          totalSupply: BigInt(supply),
          priceLovelace: BigInt(Math.round(Number(priceAda) * 1_000_000)),
          cap: BigInt(cap),
          deadline,
          sellerPkh: props.wallet.pubKeyHash,
          sellerAddress: props.wallet.address,
          treasuryHash: d.treasury.walletHash,
          treasuryAddress: d.treasury.address,
          vestingStart,
          vestingEnd,
          vestingRecovery: vestingEnd + 7 * 86_400_000,
          feeBps: 200,
          feePkh: props.wallet.pubKeyHash,
          feeAddress: props.wallet.address,
          allowed: [props.wallet.pubKeyHash, ...extra],
        },
      });
      const { built, scripts } = await contract.createSale();
      const hash = await props.signSubmit(built, "Sale created");
      props.onCreated?.({
        tokenName,
        saleAddress: scripts.saleAddress,
        policyId: scripts.policyId,
        unit: scripts.unit,
        txHash: hash,
        totalSupply: BigInt(supply).toString(),
        cap: BigInt(cap).toString(),
        priceLovelace: BigInt(
          Math.round(Number(priceAda) * 1_000_000),
        ).toString(),
        deadline,
        vestingStart,
        vestingEnd,
        vestingRecovery: vestingEnd + 7 * 86_400_000,
        feeBps: 200,
        sellerPkh: props.wallet.pubKeyHash,
        sellerAddress: props.wallet.address,
        feePkh: props.wallet.pubKeyHash,
        feeAddress: props.wallet.address,
        allowed: [props.wallet.pubKeyHash, ...extra],
      });
    });

  const priceLov = Math.round(Number(priceAda || "0") * 1_000_000);
  const maxRaise =
    priceLov && cap ? (BigInt(priceLov) * BigInt(cap || "0")).toString() : "0";

  return (
    <section className="flow">
      <SectionHead
        n="Launch"
        title="Launch your token"
        lede="Mint a fixed supply and lock it into a capped fixed-price sale. Buyers pay in ADA; allocations land as linear vesting locks in the same transaction. Proceeds settle to the DAO-governed treasury, minus a 2% launch fee. Your sale appears on Discover immediately."
      />
      <div className="grid-2">
        <div className="card">
          <h3>Terms</h3>
          <p className="hint">
            Immutable once created (parameters are compiled in). Connect a
            testnet wallet, then create — the sale address appears in your
            transaction.
          </p>
          <label className="field">
            <span>Token name</span>
            <input value={tokenName} onChange={(e) => setTokenName(e.target.value)} />
          </label>
          <label className="field">
            <span>Total supply (whole tokens)</span>
            <input type="number" value={supply} onChange={(e) => setSupply(e.target.value)} />
          </label>
          <label className="field">
            <span>Price (ADA per token)</span>
            <input type="number" step="0.01" value={priceAda} onChange={(e) => setPriceAda(e.target.value)} />
          </label>
          <label className="field">
            <span>Sale cap (tokens)</span>
            <input type="number" value={cap} onChange={(e) => setCap(e.target.value)} />
          </label>
          <label className="field">
            <span>Days until deadline</span>
            <input type="number" value={daysToDeadline} onChange={(e) => setDaysToDeadline(e.target.value)} />
          </label>
          <label className="field">
            <span>Vesting length (days, linear)</span>
            <input type="number" value={vestingDays} onChange={(e) => setVestingDays(e.target.value)} />
          </label>
          <label className="field">
            <span>Extra allowlisted addresses (one per line)</span>
            <textarea value={extraAllowed} onChange={(e) => setExtraAllowed(e.target.value)} placeholder="addr_test1…" />
          </label>
          <div className="btnrow">
            <button
              className="act"
              disabled={!props.wallet || props.busy !== null || !props.deployment}
              onClick={() => void create()}
            >
              {props.busy === "Create sale" ? <span className="spin" /> : null}{" "}
              Create sale & mint supply
            </button>
          </div>
          {!props.wallet && (
            <p className="hint">Connect a CIP-30 testnet wallet (top right) to launch.</p>
          )}
          {!props.deployment && (
            <p className="hint">
              Waiting for deployment.json — the protocol settings + treasury
              this sale settles into.
            </p>
          )}
        </div>
        <div className="card">
          <h3>Review — what creation commits you to</h3>
          <dl className="kv">
            <dt>Supply minted once</dt>
            <dd>{supply} {tokenName || "…"}</dd>
            <dt>Price</dt>
            <dd>{priceAda} ADA / token</dd>
            <dt>Cap</dt>
            <dd>{cap} tokens</dd>
            <dt>Max raise (projected)</dt>
            <dd>{maxRaise ? `${fmtAda(BigInt(maxRaise))} ADA` : "—"}</dd>
            <dt>Launch fee</dt>
            <dd>2% of proceeds, at settle</dd>
            <dt>Proceeds go to</dt>
            <dd>Padlock treasury (DAO-governed smart wallet)</dd>
            <dt>Allocations</dt>
            <dd>Linear vesting locks, created atomically per buy</dd>
          </dl>
          <div className="notice">
            Buyers never need refunds: payment and allocation are created in
            the same transaction, or the transaction fails. The seller can
            never sweep proceeds — settle pays the treasury by construction.
          </div>
        </div>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ buy panel

type BuyPanelProps = {
  listing: SaleListing;
  contract: SaleContract | null;
  saleUtxo: UTxO | null;
  sold: bigint | null;
  wallet: WalletInfo | null;
  wallets: { name: string }[];
  connect: (name: string) => void;
  chainNow: number | null;
  paused: boolean | null;
  busy: string | null;
  run: (label: string, fn: () => Promise<void>) => Promise<void>;
  signSubmit: (built: { tx: string }, label: string) => Promise<string>;
  nowMs: () => Promise<number>;
  refresh: () => Promise<void>;
  variant: "compact" | "detail";
};

function BuyPanel(props: BuyPanelProps) {
  const { listing } = props;
  const cap = BigInt(listing.cap);
  const [amount, setAmount] = useState(() => (cap < 100n ? cap.toString() : "100"));
  const digits = amount.replace(/[^0-9]/g, "");
  const amt = digits ? BigInt(digits) : 0n;
  const price = BigInt(listing.priceLovelace);
  const cost = price * amt;
  const remaining = props.sold !== null ? cap - props.sold : cap;
  const overCap = amt > remaining;
  const allowed = props.wallet
    ? listing.allowed.includes(props.wallet.pubKeyHash)
    : false;
  const ended = isSaleEnded(listing, props.sold, props.chainNow);
  const pausedNow = props.paused === true;

  const buy = () =>
    props.run("Buy allocation", async () => {
      if (!props.contract || !props.saleUtxo || !props.wallet)
        throw new Error("Sale state unavailable — refresh, then retry.");
      const built = await props.contract.buy(
        props.saleUtxo,
        amt,
        props.wallet.wallet,
        props.wallet.pubKeyHash,
        await props.nowMs(),
      );
      await props.signSubmit(built, "Buy confirmed");
    });

  const reason = !props.wallet
    ? "Connect a Preprod wallet to buy. Your allocation is locked into vesting in the same transaction."
    : ended
      ? "This sale has ended — buys are closed."
      : pausedNow
        ? "Buys are paused by governance right now."
        : !allowed
          ? "This sale is allowlisted. Only listed wallets can buy — launch your own token to open a sale to your community."
          : !props.saleUtxo
            ? "Sale state unavailable right now. Refresh to reload it from chain."
            : overCap
              ? `Only ${fmtInt(remaining)} ${listing.tokenName} left at this price.`
              : "Payment and vesting lock land in the same transaction — or the transaction fails.";

  return (
    <div className={`buy-panel ${props.variant}`}>
      <label className="field">
        <span>Amount ({listing.tokenName})</span>
        <input
          type="text"
          inputMode="numeric"
          value={amount}
          onChange={(e) => setAmount(e.target.value.replace(/[^0-9]/g, ""))}
          aria-label={`Amount of ${listing.tokenName} to buy`}
        />
      </label>
      {props.variant === "detail" ? (
        <dl className="kv">
          <dt>Cost (projected)</dt>
          <dd>{fmtAda(cost)} ADA</dd>
          <dt>You receive</dt>
          <dd>{fmtInt(amt)} {listing.tokenName} in linear vesting</dd>
          <dt>Remaining</dt>
          <dd>{fmtInt(remaining)} {listing.tokenName}</dd>
          <dt>Allowlisted</dt>
          <dd>
            {props.wallet
              ? allowed
                ? "yes"
                : "no"
              : "connect wallet"}
          </dd>
        </dl>
      ) : (
        <div className="buy-panel-cost">
          <span>{fmtAda(cost)} ADA</span>
          <span className="muted">· vests linearly</span>
        </div>
      )}
      {!props.wallet && props.wallets.length > 0 ? (
        <div className="btnrow">
          {props.wallets.map((w) => (
            <button
              key={w.name}
              className={props.wallets.length === 1 ? "act" : "ghost"}
              onClick={() => props.connect(w.name)}
            >
              Connect {props.wallets.length === 1 ? "wallet" : w.name}
            </button>
          ))}
        </div>
      ) : (
        <div className="btnrow">
          <button
            className="act"
            disabled={
              !props.wallet ||
              !props.contract ||
              !props.saleUtxo ||
              !allowed ||
              ended ||
              pausedNow ||
              overCap ||
              props.busy !== null ||
              amt <= 0n
            }
            onClick={() => void buy()}
          >
            {props.busy === "Buy allocation" ? <span className="spin" /> : null}{" "}
            {props.wallet
              ? `Buy ${fmtInt(amt)} ${listing.tokenName}`
              : "Install a wallet to buy"}
          </button>
        </div>
      )}
      <p className="buy-panel-reason">{reason}</p>
      {!props.saleUtxo && props.wallet && (
        <button className="ghost buy-panel-refresh" onClick={() => void props.refresh()}>
          Refresh sale state
        </button>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ token cards

function TokenCard(props: {
  listing: SaleListing;
  sold: bigint | null;
  ended: boolean;
  paused: boolean | null;
  footer: React.ReactNode;
}) {
  const { listing, sold } = props;
  const cap = BigInt(listing.cap);
  const pct = saleProgress(listing, sold);
  const raised =
    sold !== null ? BigInt(listing.priceLovelace) * sold : null;
  return (
    <article className="token-card">
      <div className="token-card-head">
        <div className="token-avatar" aria-hidden>
          {listing.tokenName.slice(0, 2).toUpperCase()}
        </div>
        <div className="token-card-title">
          <h3>{listing.tokenName}</h3>
          <p>{listing.source === "deployment" ? "Padlock genesis sale · Preprod" : "Community launch · Preprod"}</p>
        </div>
        <span className={`chip ${props.ended ? "" : props.paused ? "red" : "gold"}`}>
          {props.ended ? "Ended" : props.paused ? "Paused" : "Live"}
        </span>
      </div>
      <div className="token-price">
        <span>{fmtAda(BigInt(listing.priceLovelace))} ADA</span>
        <small>per token · fixed price</small>
      </div>
      <div className="meter token-meter">
        <div style={{ width: `${pct}%` }} />
      </div>
      <div className="token-stats">
        <div>
          <span>Sold</span>
          <b>{sold !== null ? fmtInt(sold) : "—"} / {fmtInt(cap)}</b>
        </div>
        <div>
          <span>Raised¹</span>
          <b>{raised !== null ? `${fmtAda(raised)} ADA` : "—"}</b>
        </div>
        <div>
          <span>Ends</span>
          <b>{fmtTime(listing.deadline)}</b>
        </div>
        <div>
          <span>Vesting</span>
          <b>{vestingDaysLabel(listing)} linear</b>
        </div>
      </div>
      {props.footer}
    </article>
  );
}

type ResolvedSale = {
  contract: SaleContract | null;
  saleUtxo: UTxO | null;
  sold: bigint | null;
};

function DiscoverPage(props: {
  deployment: Deployment | null;
  listings: SaleListing[];
  resolve: (l: SaleListing) => ResolvedSale;
  wallet: WalletInfo | null;
  wallets: { name: string }[];
  connect: (name: string) => void;
  chainNow: number | null;
  paused: boolean | null;
  treasuryBal: bigint | null;
  busy: string | null;
  run: BuyPanelProps["run"];
  signSubmit: BuyPanelProps["signSubmit"];
  nowMs: BuyPanelProps["nowMs"];
  refresh: BuyPanelProps["refresh"];
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "live" | "ended">("all");
  const featured =
    props.listings.find((l) => l.source === "deployment") ?? props.listings[0];
  const liveCount = props.listings.filter(
    (l) => !isSaleEnded(l, props.resolve(l).sold, props.chainNow),
  ).length;
  const totalSold = props.listings.reduce(
    (s, l) => s + (props.resolve(l).sold ?? 0n),
    0n,
  );
  const filtered = props.listings.filter((l) => {
    const ended = isSaleEnded(l, props.resolve(l).sold, props.chainNow);
    if (filter === "live" && ended) return false;
    if (filter === "ended" && !ended) return false;
    return l.tokenName.toLowerCase().includes(query.trim().toLowerCase());
  });

  const buyProps = (l: SaleListing): BuyPanelProps => ({
    listing: l,
    ...props.resolve(l),
    wallet: props.wallet,
    wallets: props.wallets,
    connect: props.connect,
    chainNow: props.chainNow,
    paused: props.paused,
    busy: props.busy,
    run: props.run,
    signSubmit: props.signSubmit,
    nowMs: props.nowMs,
    refresh: props.refresh,
    variant: "compact",
  });

  return (
    <div className="page">
      <section className="hero">
        <div className="hero-copy">
          <span className="eyebrow">Cardano Preprod · Live launchpad</span>
          <h1>Discover launches. Buy in ADA. Vesting is built in.</h1>
          <p>
            Browse fixed-price token sales, connect your wallet, and buy
            straight from the card. Every purchase creates your linear
            vesting lock in the same transaction — no IOUs, no refund
            roulette, proceeds settle to a DAO-governed treasury.
          </p>
          <div className="cta-row">
            <button
              className="act"
              onClick={() =>
                document
                  .getElementById("tokens")
                  ?.scrollIntoView({ behavior: "smooth", block: "start" })
              }
            >
              Browse tokens
            </button>
            <a className="btn-link-ghost" href="#/launch">
              Launch your token →
            </a>
          </div>
          <div className="hero-stats">
            <div>
              <span>Live sales</span>
              <b>{liveCount}</b>
            </div>
            <div>
              <span>Tokens sold</span>
              <b>{fmtInt(totalSold)}</b>
            </div>
            <div>
              <span>Treasury</span>
              <b>
                {props.treasuryBal !== null
                  ? `${fmtAda(props.treasuryBal)} tADA`
                  : "—"}
              </b>
            </div>
            <div>
              <span>Protocol gate</span>
              <b>{props.paused === null ? "unknown" : props.paused ? "Paused" : "Live"}</b>
            </div>
          </div>
        </div>
        <div className="featured-wrap">
          <span className="featured-label">Featured sale</span>
          {featured ? (
            <TokenCard
              listing={featured}
              sold={props.resolve(featured).sold}
              ended={isSaleEnded(featured, props.resolve(featured).sold, props.chainNow)}
              paused={props.paused}
              footer={
                <>
                  <BuyPanel {...buyProps(featured)} />
                  <a
                    className="view-sale-link"
                    href={`#/token/${encodeURIComponent(featured.id)}`}
                  >
                    View sale details →
                  </a>
                </>
              }
            />
          ) : (
            <div className="empty">
              No sales loaded yet. The featured launch appears here as soon as
              the deployment record loads.
            </div>
          )}
        </div>
      </section>

      <section id="tokens" className="tokens-section">
        <div className="section-bar">
          <div>
            <h2>Tokens on Padlock</h2>
            <p className="muted">
              Fixed-price sales with onchain vesting for every allocation.
            </p>
          </div>
          <a className="btn-link-ghost" href="#/launch">
            + Launch a token
          </a>
        </div>
        <div className="discover-tools">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search tokens…"
            aria-label="Search tokens"
          />
          <div className="filter-tabs" role="tablist" aria-label="Filter sales">
            {(["all", "live", "ended"] as const).map((f) => (
              <button
                key={f}
                role="tab"
                aria-selected={filter === f}
                className={`filter-tab ${filter === f ? "active" : ""}`}
                onClick={() => setFilter(f)}
              >
                {f === "all" ? "All" : f === "live" ? "Live now" : "Ended"}
              </button>
            ))}
          </div>
        </div>
        {!props.deployment ? (
          <div className="empty">
            No deployment loaded. This page reads{" "}
            <span className="mono">deployment.json</span> written by the
            preprod deploy script — sale listings appear here automatically.
          </div>
        ) : filtered.length === 0 ? (
          <div className="empty">
            No tokens match. Try another search — or be the first to launch
            one. <a href="#/launch">Launch a token →</a>
          </div>
        ) : (
          <div className="token-grid">
            {filtered.map((l) => {
              const r = props.resolve(l);
              return (
                <TokenCard
                  key={l.id}
                  listing={l}
                  sold={r.sold}
                  ended={isSaleEnded(l, r.sold, props.chainNow)}
                  paused={props.paused}
                  footer={
                    <>
                      <BuyPanel {...buyProps(l)} />
                      <a
                        className="view-sale-link"
                        href={`#/token/${encodeURIComponent(l.id)}`}
                      >
                        View sale details →
                      </a>
                    </>
                  }
                />
              );
            })}
          </div>
        )}
        <p className="fine-print">
          ¹ Raised is projected from confirmed sold amounts × fixed price.
          Only onchain UTxO state is shown as fact.
        </p>
      </section>

      <section className="how-section">
        <h2>How Padlock works</h2>
        <div className="steps-row">
          <div className="step-card">
            <span className="step-num">1</span>
            <h3>Discover &amp; connect</h3>
            <p>
              Browse live sales on Preprod and connect a testnet wallet.
              Prices, caps, and deadlines are fixed in the sale contract —
              what you see is what settles.
            </p>
          </div>
          <div className="step-card">
            <span className="step-num">2</span>
            <h3>Buy — vesting is atomic</h3>
            <p>
              Your ADA payment and your linear vesting lock are created in
              one transaction. If either part fails, the whole buy fails.
              No allocation ledger to trust.
            </p>
            <a href="#tokens">See live sales ↑</a>
          </div>
          <div className="step-card">
            <span className="step-num">3</span>
            <h3>Claim, stake, govern</h3>
            <p>
              Claim tokens as they vest from your Portfolio, stake PAD to
              vote on protocol changes, and watch proceeds sit in the
              policy-bound treasury.
            </p>
            <a href="#/portfolio">Open portfolio →</a>
          </div>
        </div>
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ token page

function TokenPage(props: {
  deployment: Deployment | null;
  listing: SaleListing | null;
  contract: SaleContract | null;
  saleUtxo: UTxO | null;
  sold: bigint | null;
  wallet: WalletInfo | null;
  wallets: { name: string }[];
  connect: (name: string) => void;
  chainNow: number | null;
  paused: boolean | null;
  busy: string | null;
  run: BuyPanelProps["run"];
  signSubmit: BuyPanelProps["signSubmit"];
  nowMs: BuyPanelProps["nowMs"];
  refresh: BuyPanelProps["refresh"];
}) {
  const l = props.listing;
  if (!l) {
    return (
      <div className="page">
        <div className="empty">
          Sale not found on this device. It may have been created in another
          browser — sales you launch here are saved locally and listed on{" "}
          <a href="#/">Discover</a>.
        </div>
      </div>
    );
  }
  const cap = BigInt(l.cap);
  const sold = props.sold;
  const pct = saleProgress(l, sold);
  const ended = isSaleEnded(l, sold, props.chainNow);
  const raised = sold !== null ? BigInt(l.priceLovelace) * sold : null;
  const vestPct =
    props.chainNow !== null && l.vestingEnd > l.vestingStart
      ? Math.min(
          100,
          Math.max(
            0,
            ((props.chainNow - l.vestingStart) * 100) /
              (l.vestingEnd - l.vestingStart),
          ),
        )
      : 0;
  return (
    <div className="page">
      <a className="back-link" href="#/">
        ← All tokens
      </a>
      <div className="token-page-head">
        <div className="token-avatar lg" aria-hidden>
          {l.tokenName.slice(0, 2).toUpperCase()}
        </div>
        <div>
          <h1>
            {l.tokenName}{" "}
            <span className={`chip ${ended ? "" : props.paused ? "red" : "gold"}`}>
              {ended ? "Ended" : props.paused ? "Paused" : "Live"}
            </span>
          </h1>
          <p className="muted">
            Fixed-price sale · linear vesting · proceeds to the Padlock
            treasury (minus {l.feeBps / 100}% launch fee at settle)
          </p>
        </div>
        <div className="token-page-price">
          <b>{fmtAda(BigInt(l.priceLovelace))} ADA</b>
          <span>per token</span>
        </div>
      </div>

      <div className="token-layout">
        <div className="token-main">
          <section className="card">
            <h3>Sale progress</h3>
            <div className="meter token-meter">
              <div style={{ width: `${pct}%` }} />
            </div>
            <dl className="kv">
              <dt>Sold (confirmed)</dt>
              <dd>
                {sold !== null ? fmtInt(sold) : "—"} / {fmtInt(cap)}{" "}
                {l.tokenName}
              </dd>
              <dt>Raised (projected)</dt>
              <dd>{raised !== null ? `${fmtAda(raised)} ADA` : "—"}</dd>
              <dt>Deadline</dt>
              <dd>{fmtTime(l.deadline)}</dd>
              <dt>Sale ends</dt>
              <dd>{endsInLabel(l, props.chainNow)}</dd>
              <dt>Sale address</dt>
              <dd>
                <a href={explorerAddress(l.saleAddress)} target="_blank" rel="noreferrer">
                  {shortHash(l.saleAddress)}
                </a>
              </dd>
              <dt>Token policy</dt>
              <dd className="mono small">{shortHash(l.policyId)}</dd>
              {l.txHash && (
                <>
                  <dt>Creation tx</dt>
                  <dd>
                    <a href={explorerTx(l.txHash)} target="_blank" rel="noreferrer">
                      {shortHash(l.txHash)}
                    </a>
                  </dd>
                </>
              )}
            </dl>
          </section>

          <section className="card">
            <h3>Your vesting schedule</h3>
            <p className="hint">
              Allocations unlock linearly — claim the vested fraction any
              time from your Portfolio. The remainder stays locked until it
              vests; the locker can only recover the unclaimed tail after
              the recovery deadline.
            </p>
            <div className="meter token-meter vest-meter">
              <div style={{ width: `${vestPct}%` }} />
            </div>
            <dl className="kv">
              <dt>Vesting starts</dt>
              <dd>{fmtTime(l.vestingStart)}</dd>
              <dt>Fully vested</dt>
              <dd>{fmtTime(l.vestingEnd)}</dd>
              <dt>Locker recovery</dt>
              <dd>{fmtTime(l.vestingRecovery)}</dd>
              <dt>Total supply minted once</dt>
              <dd>{fmtInt(BigInt(l.totalSupply))} {l.tokenName}</dd>
            </dl>
            <div className="notice">
              Buyers never need refunds: payment and allocation are created
              in the same transaction, or the transaction fails. The seller
              can never sweep proceeds — settle pays the treasury by
              construction.
            </div>
          </section>

          <section className="card">
            <h3>After you buy</h3>
            <ol className="after-list">
              <li>
                Your lock appears in <a href="#/portfolio">Portfolio</a> as
                soon as the buy confirms.
              </li>
              <li>Claim the vested fraction whenever you like — no windows, no keeper.</li>
              <li>
                Holders govern the treasury in <a href="#/governance">Governance</a>;
                proceeds settle to the policy-bound smart wallet.
              </li>
            </ol>
          </section>
        </div>

        <aside className="token-side">
          <section className="card sticky-card">
            <h3>Buy {l.tokenName}</h3>
            <BuyPanel
              listing={l}
              contract={props.contract}
              saleUtxo={props.saleUtxo}
              sold={sold}
              wallet={props.wallet}
              wallets={props.wallets}
              connect={props.connect}
              chainNow={props.chainNow}
              paused={props.paused}
              busy={props.busy}
              run={props.run}
              signSubmit={props.signSubmit}
              nowMs={props.nowMs}
              refresh={props.refresh}
              variant="detail"
            />
          </section>
        </aside>
      </div>
    </div>
  );
}


function VestingSection(props: {
  wallet: WalletInfo | null;
  provider: ReturnType<typeof makeProvider>;
  busy: string | null;
  run: (label: string, fn: () => Promise<void>) => Promise<void>;
  signSubmit: (built: { tx: string }, label: string) => Promise<string>;
  nowMs: () => Promise<number>;
}) {
  const [positions, setPositions] = useState<
    { utxo: UTxO; datum: ReturnType<typeof decodeVestingDatum>; vested: bigint }[]
  >([]);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    if (!props.wallet) {
      setPositions([]);
      setLoaded(true);
      return;
    }
    try {
      const now = await props.nowMs();
      const us = await props.provider.fetchAddressUTxOs(
        vestingScriptAddress(0),
      );
      const out: typeof positions = [];
      for (const u of us) {
        if (!u.output.plutusData) continue;
        const datum = decodeVestingDatum(
          deserializeDatum<Plu>(u.output.plutusData),
        );
        if (
          datum.beneficiary.kind !== "key" ||
          datum.beneficiary.hash !== props.wallet.pubKeyHash
        )
          continue;
        let vested = 0n;
        for (const a of datum.assets) {
          vested +=
            a.policyId === "" ? 0n : vestedQuantity(
              a.total,
              datum.startTime,
              datum.endTime,
              now,
            );
        }
        out.push({ utxo: u, datum, vested });
      }
      setPositions(out);
      setLoaded(true);
    } catch (e) {
      setLoaded(true);
      throw e;
    }
  }, [props.wallet, props.provider, props.nowMs]);

  useEffect(() => {
    void load().catch(() => {});
  }, [load]);

  const claim = (utxo: UTxO, datum: ReturnType<typeof decodeVestingDatum>) =>
    props.run("Claim vested", async () => {
      if (!props.wallet) throw new Error("Connect a wallet first.");
      const builder = new TxBuilder({
        network: "preprod",
        provider: props.provider,
      });
      const parts = claimParts({
        vestingUtxo: utxo,
        datum: {
          beneficiary: datum.beneficiary,
          locker: datum.locker,
          vesting: datum.assets.map((a) => ({
            policyId: a.policyId,
            assetName: a.assetName,
            total: a.total,
          })),
          startTime: datum.startTime,
          endTime: datum.endTime,
          recoveryTime: datum.recoveryTime,
        },
        validFrom: await props.nowMs(),
        minUtxoLovelace: 3_000_000n,
      });
      const built = await builder.build(parts, {
        payer: props.wallet.wallet,
      });
      await props.signSubmit(built, "Claim submitted");
      await load();
    });

  return (
    <section className="flow">
      <SectionHead
        n=""
        title="Vesting positions"
        lede="Your linear vesting locks (beneficiary = connected wallet). Released amounts are computed from the onchain datum and schedule; claims settle into your wallet."
      />
      {!props.wallet ? (
        <div className="empty">Connect a testnet wallet to see your positions.</div>
      ) : !loaded ? (
        <div className="empty">
          <span className="spin" /> Loading positions…
        </div>
      ) : positions.length === 0 ? (
        <div className="empty">
          No vesting positions for this wallet yet.{" "}
          <a href="#/">Buy an allocation on Discover</a> or{" "}
          <a href="#/launch">launch your own token</a> — locks you buy land
          here automatically.
        </div>
      ) : (
        positions.map((p, i) => {
          const total = p.datum.assets.reduce((s, a) => s + a.total, 0n);
          const released = p.vested;
          return (
            <div className="rowitem" key={i}>
              <div className="top">
                <span className="mono small">
                  {p.datum.assets.map((a) => `${a.total.toString()} units`).join(", ")}
                </span>
                <span className="chip gold">linear</span>
                <span className="chip">
                  {released.toString()} claimable (projected)
                </span>
              </div>
              <dl className="kv">
                <dt>Schedule</dt>
                <dd>
                  {fmtTime(p.datum.startTime)} → {fmtTime(p.datum.endTime)}
                </dd>
                <dt>Locker recovery</dt>
                <dd>{fmtTime(p.datum.recoveryTime)}</dd>
                <dt>Locked total</dt>
                <dd>{total.toString()}</dd>
              </dl>
              <div className="btnrow">
                <button
                  className="act"
                  disabled={props.busy !== null || released <= 0n}
                  onClick={() => void claim(p.utxo, p.datum)}
                >
                  Claim {released.toString()} tokens
                </button>
                {released <= 0n && (
                  <span className="hint">Nothing vested yet at chain time.</span>
                )}
              </div>
            </div>
          );
        })
      )}
    </section>
  );
}

function GovernanceSection(props: {
  deployment: Deployment | null;
  wallet: WalletInfo | null;
  provider: ReturnType<typeof makeProvider>;
  daoScripts: ReturnType<typeof deriveDaoScripts> | null;
  paused: boolean | null;
  busy: string | null;
  run: (label: string, fn: () => Promise<void>) => Promise<void>;
  signSubmit: (built: { tx: string }, label: string) => Promise<string>;
  nowMs: () => Promise<number>;
  refresh: () => Promise<void>;
}) {
  const [proposals, setProposals] = useState<
    { utxo: UTxO; datum: ReturnType<typeof decodeProposalDatum>; name: string }[]
  >([]);
  const [myStake, setMyStake] = useState<bigint>(0n);
  const [stakeAmt, setStakeAmt] = useState("200");

  const [daoParams, setDaoParams] = useState<{
    thresholds: { create: bigint; cosign: bigint; accept: bigint; vote: bigint; execute: bigint };
    timings: { draftLength: number; votingLength: number; tallyLength: number };
  } | null>(null);

  const ctx: DaoContext | null = useMemo(() => {
    if (!props.deployment || !props.daoScripts) return null;
    return {
      provider: props.provider,
      builder: new TxBuilder({ network: "preprod", provider: props.provider }),
      scripts: props.daoScripts,
      // Decoded live from the DAO Settings datum in load(); fallbacks match
      // the deployed constants so first paint is already correct.
      thresholds: daoParams?.thresholds ?? { create: 10n, cosign: 10n, accept: 10n, vote: 10n, execute: 10n },
      timings: daoParams?.timings ?? { draftLength: 300_000, votingLength: 300_000, tallyLength: 300_000 },
    };
  }, [props.deployment, props.daoScripts, props.provider, daoParams]);

  const load = useCallback(async () => {
    if (!props.deployment || !props.daoScripts) return;
    try {
      const sUtxos = await props.provider.fetchAddressUTxOs(
        props.deployment.daoSettings.address,
      );
      const sUtxo = sUtxos.find((u) => u.output.plutusData);
      if (sUtxo?.output.plutusData) {
        const cur = decodeSettingsDatum(sUtxo.output.plutusData)
          .current as { fields?: { fields?: unknown[] }[] };
        const thr = (cur.fields?.[0]?.fields ?? []).map((v) => BigInt(v as bigint));
        const tim = (cur.fields?.[1]?.fields ?? []).map((v) => Number(v as bigint));
        if (thr.length === 5 && tim.length === 3) {
          setDaoParams({
            thresholds: { create: thr[0], cosign: thr[1], accept: thr[2], vote: thr[3], execute: thr[4] },
            timings: { draftLength: tim[0], votingLength: tim[1], tallyLength: tim[2] },
          });
        }
      }
    } catch {}
    const pAddr = proposalScriptAddress(props.daoScripts.proposalScript, 0);
    const us = await props.provider.fetchAddressUTxOs(pAddr);
    const out: typeof proposals = [];
    for (const u of us) {
      if (!u.output.plutusData) continue;
      const name =
        u.output.amount.find((a) => a.unit !== "lovelace")?.unit.slice(56) ??
        "";
      out.push({
        utxo: u,
        datum: decodeProposalDatum(u.output.plutusData),
        name,
      });
    }
    setProposals(out);
    if (props.wallet) {
      const sAddr = stakeScriptAddress(props.daoScripts.stakeScript, 0);
      const sus = await props.provider.fetchAddressUTxOs(sAddr);
      let bal = 0n;
      for (const u of sus) {
        if (!u.output.plutusData) continue;
        const d = decodeStakeDatum(u.output.plutusData);
        if (d.owner.hash === props.wallet.pubKeyHash) {
          bal = BigInt(
            u.output.amount.find((a) => a.unit === props.deployment!.padUnit)
              ?.quantity ?? "0",
          );
        }
      }
      setMyStake(bal);
    }
  }, [props.deployment, props.daoScripts, props.provider, props.wallet]);

  useEffect(() => {
    void load().catch(() => {});
  }, [load]);

  const d = props.deployment;
  const scripts = props.daoScripts;

  const stake = () =>
    props.run("Stake PAD", async () => {
      if (!ctx || !props.wallet) throw new Error("Connect a wallet first.");
      const seed = (
        await props.provider.fetchAddressUTxOs(props.wallet.address)
      ).find((u) => u.output.amount.every((a) => a.unit === "lovelace"))!;
      const built = await createStakePositionTx(ctx, {
        wallet: props.wallet.wallet,
        ownerPkh: props.wallet.pubKeyHash,
        seedUtxo: seed,
        stakeUnit: d!.padUnit,
        amount: BigInt(stakeAmt || "0"),
      });
      await props.signSubmit(built, "Stake created");
      await load();
    });

  const proposeFlip = () =>
    props.run("Create proposal", async () => {
      if (!ctx || !props.wallet || !d || !scripts)
        throw new Error("Governance unavailable.");
      const settingsUtxo = withData(
        await props.provider.fetchAddressUTxOs(d.daoSettings.address),
      );
      const sAddr = stakeScriptAddress(scripts.stakeScript, 0);
      const sus = await props.provider.fetchAddressUTxOs(sAddr);
      const mine = sus.find(
        (u) =>
          u.output.plutusData &&
          decodeStakeDatum(u.output.plutusData).owner.hash ===
            props.wallet!.pubKeyHash,
      );
      if (!mine) throw new Error("Stake a position first (below).");
      const validFrom = await props.nowMs();
      const { parts } = createProposalTxParts(ctx, {
        stakeUtxo: mine,
        stakeDatum: decodeStakeDatum(mine.output.plutusData!),
        settingsUtxo,
        validFrom,
        validUntil: validFrom + 20_000,
        stakeAmount: myStake,
      });
      const built = await ctx.builder.build(parts, {
        payer: props.wallet.wallet,
      });
      await props.signSubmit(built, "Proposal created (pause flip)");
      await load();
    });

  const actOn = (
    label: string,
    p: (typeof proposals)[number],
    fn: (ctx: DaoContext) => Promise<{ tx: string }>,
  ) =>
    props.run(label, async () => {
      if (!ctx) throw new Error("Governance unavailable.");
      const built = await fn(ctx);
      await props.signSubmit(built, label);
      await load();
      await props.refresh();
    });

  return (
    <section className="flow">
      <SectionHead
        n=""
        title="Governance"
        lede="Token-weighted DAO over the treasury and protocol parameters. Proposals in this deployment flip the protocol pause flag: a passed poll applies the flip in its closing transaction — nobody can apply it alone."
      />
      {!d || !scripts || !ctx ? (
        <div className="empty">Deployment not loaded.</div>
      ) : (
        <>
          <div className="grid-2">
            <div className="card">
              <h3>Your stake</h3>
              <p className="hint">
                Staked PAD votes on pause flips. Current position:{" "}
                <b className="mono">{myStake.toString()} PAD</b>
              </p>
              <label className="field">
                <span>Stake amount (PAD)</span>
                <input
                  type="number"
                  value={stakeAmt}
                  onChange={(e) => setStakeAmt(e.target.value)}
                />
              </label>
              <div className="btnrow">
                <button
                  className="act"
                  disabled={!props.wallet || props.busy !== null}
                  onClick={() => void stake()}
                >
                  Stake
                </button>
                <button
                  className="ghost"
                  disabled={!props.wallet || props.busy !== null || myStake < 10n}
                  onClick={() => void proposeFlip()}
                >
                  Propose pause flip
                </button>
              </div>
              <p className="hint">
                Proposing locks your stake until the draft ends; voting locks
                until voting ends. The creator cannot also vote with the same
                position — use a second wallet/position to vote.
              </p>
            </div>
            <div className="card">
              <h3>Live parameters</h3>
              <dl className="kv">
                <dt>Thresholds (create/cosign/accept/vote/execute)</dt>
                <dd>
                  {daoParams
                    ? `${daoParams.thresholds.create} / ${daoParams.thresholds.cosign} / ${daoParams.thresholds.accept} / ${daoParams.thresholds.vote} / ${daoParams.thresholds.execute} PAD (chain)`
                    : "10 / 10 / 10 / 10 / 10 PAD (deployed constants)"}
                </dd>
                <dt>Phases</dt>
                <dd>
                  {daoParams
                    ? `draft ${daoParams.timings.draftLength / 1000}s · voting ${daoParams.timings.votingLength / 1000}s · tally ${daoParams.timings.tallyLength / 1000}s (chain time)`
                    : "draft 300s · voting 300s · tally 300s (chain time)"}
                </dd>
                <dt>Effect</dt>
                <dd>poll-effect applies protocol pause flip</dd>
                <dt>Protocol</dt>
                <dd>{props.paused === null ? "unknown" : props.paused ? "PAUSED" : "LIVE"}</dd>
              </dl>
            </div>
          </div>

          <h3 style={{ marginTop: 26 }}>Proposals</h3>
          {proposals.length === 0 ? (
            <div className="empty">No proposals yet. Stake, then propose a pause flip.</div>
          ) : (
            proposals.map((p, i) => (
              <ProposalRow
                key={i}
                p={p}
                ctx={ctx}
                d={d}
                scripts={scripts}
                wallet={props.wallet}
                busy={props.busy}
                actOn={actOn}
                provider={props.provider}
                nowMs={props.nowMs}
                load={load}
              />
            ))
          )}
        </>
      )}
    </section>
  );
}

function withData(us: UTxO[]): UTxO {
  const u = us.find((x) => x.output.plutusData !== undefined);
  if (!u) throw new Error("expected a datum UTxO");
  return u;
}

function ProposalRow(props: {
  p: { utxo: UTxO; datum: ReturnType<typeof decodeProposalDatum>; name: string };
  ctx: DaoContext;
  d: Deployment;
  scripts: ReturnType<typeof deriveDaoScripts>;
  wallet: WalletInfo | null;
  busy: string | null;
  actOn: (
    label: string,
    p: { utxo: UTxO; datum: ReturnType<typeof decodeProposalDatum>; name: string },
    fn: (ctx: DaoContext) => Promise<{ tx: string }>,
  ) => Promise<void>;
  provider: ReturnType<typeof makeProvider>;
  nowMs: () => Promise<number>;
  load: () => Promise<void>;
}) {
  const { datum } = props.p;
  const phases = proposalPhases(datum);
  const statusLabel =
    datum.status.kind === "Draft"
      ? `Draft · cosigned ${datum.status.cosigningStake.toString()}`
      : datum.status.kind === "Voting"
        ? "Voting"
        : "Tally";
  return (
    <div className="rowitem">
      <div className="top">
        <span className="mono small">#{shortHash(props.p.name)}</span>
        <span
          className={`chip ${
            datum.status.kind === "Voting"
              ? "gold"
              : datum.status.kind === "Tally"
                ? "amber"
                : ""
          }`}
        >
          {statusLabel}
        </span>
        <span className="chip">pause flip</span>
      </div>
      <dl className="kv">
        <dt>Draft ends</dt>
        <dd>{fmtTime(phases.draftEnd)}</dd>
        <dt>Voting ends</dt>
        <dd>{fmtTime(phases.votingEnd)}</dd>
        <dt>Tally ends</dt>
        <dd>{fmtTime(phases.tallyEnd)}</dd>
      </dl>
      <div className="btnrow">
        {datum.status.kind === "Draft" && (
          <button
            className="ghost"
            disabled={!props.wallet || props.busy !== null}
            onClick={() =>
              void props.actOn("Accept draft", props.p, async (ctx) =>
                ctx.builder.build(
                  acceptDraftTxParts(ctx, {
                    proposalUtxo: props.p.utxo,
                    datum,
                    validFrom: await props.nowMs(),
                  }),
                  { payer: props.wallet!.wallet },
                ),
              )
            }
          >
            Accept draft → voting
          </button>
        )}
        {datum.status.kind === "Voting" && (
          <VoteButtons {...props} />
        )}
        {datum.status.kind === "Voting" && (
          <button
            className="ghost"
            disabled={!props.wallet || props.busy !== null}
            onClick={() =>
              void props.actOn("End voting", props.p, async (ctx) =>
                ctx.builder.build(
                  endVotingTxParts(ctx, {
                    proposalUtxo: props.p.utxo,
                    datum,
                    validFrom: await props.nowMs(),
                  }),
                  { payer: props.wallet!.wallet },
                ),
              )
            }
          >
            End voting → tally
          </button>
        )}
        {datum.status.kind === "Tally" && (
          <button
            className="ghost"
            disabled={!props.wallet || props.busy !== null}
            onClick={() =>
              void props.actOn("Tally votes", props.p, async () => {
                const voteAddr = voteScriptAddress(props.scripts.voteScript, 0);
                const votes = (
                  await props.provider.fetchAddressUTxOs(voteAddr)
                ).filter((u) => u.output.plutusData);
                const last = votes[votes.length - 1];
                if (!last) throw new Error("No vote artifact found to tally.");
                return props.ctx.builder.build(
                  tallyTxParts(props.ctx, {
                    proposalUtxo: props.p.utxo,
                    datum,
                    settingsUtxo: withData(
                      await props.provider.fetchAddressUTxOs(
                        props.d.daoSettings.address,
                      ),
                    ),
                    voteUtxo: last,
                    ownerAddress: props.wallet!.address,
                    optionVotes:
                      datum.status.kind === "Tally"
                        ? datum.status.votes.map((v, idx) =>
                            idx === 0 ? v + 200n : v,
                          )
                        : [200n],
                    validFrom: await props.nowMs(),
                  }),
                  { payer: props.wallet!.wallet },
                );
              })
            }
          >
            Tally votes
          </button>
        )}
        {datum.status.kind === "Tally" && (
          <button
            className="act"
            disabled={!props.wallet || props.busy !== null}
            onClick={() =>
              void props.actOn("Execute pause flip", props.p, async (ctx) => {
                const settingsUtxo = withData(
                  await props.provider.fetchAddressUTxOs(
                    props.d.protocolSettings.address,
                  ),
                );
                const pDatum = decodeSettingsDatum(
                  settingsUtxo.output.plutusData!,
                );
                const json = deserializeDatum<Plu>(
                  settingsUtxo.output.plutusData!,
                );
                const currentlyPaused = decodePaused(json) ?? false;
                const scriptP = settingsTypedScript({
                  seedUtxo: props.d.protocolSettings.seedUtxo,
                  proposeAuth: {
                    kind: "key",
                    hash: props.d.protocolSettings.proposerPkh,
                  },
                  applyAuth: {
                    kind: "script",
                    hash: props.scripts.pollEffectHash,
                  },
                  applyDelay: props.d.protocolSettings.applyDelay,
                  settingsTokenName: SETTINGS_TOKEN_NAME,
                });
                const apply = applyParts({
                  script: scriptP,
                  settingsUtxo,
                  datum: pDatum,
                  validFrom: await props.nowMs(),
                  applyAuth: {
                    kind: "script",
                    hash: props.scripts.pollEffectHash,
                  },
                  authorizer: { manual: true },
                }).filter(
                  (part) => (part as { kind?: string }).kind !== "validity",
                );
                return ctx.builder.build(
                  [
                    ...endProposalTxParts(ctx, {
                      proposalUtxo: props.p.utxo,
                      datum,
                      validFrom: await props.nowMs(),
                    }),
                    ...apply,
                  ],
                  { payer: props.wallet!.wallet },
                );
              })
            }
          >
            Execute (close + apply flip)
          </button>
        )}
      </div>
      <p className="hint" style={{ marginTop: 10 }}>
        Execute requires a pending flip proposal on the protocol settings
        (proposer = deployment key). Without one, closing alone still proves
        the poll effect ran.
      </p>
    </div>
  );
}

function VoteButtons(props: {
  p: { utxo: UTxO; datum: ReturnType<typeof decodeProposalDatum>; name: string };
  ctx: DaoContext;
  d: Deployment;
  scripts: ReturnType<typeof deriveDaoScripts>;
  wallet: WalletInfo | null;
  busy: string | null;
  actOn: (label: string, p: { utxo: UTxO; datum: ProposalDatum; name: string }, fn: (ctx: DaoContext) => Promise<{ tx: string }>) => Promise<void>;
  provider: ReturnType<typeof makeProvider>;
  nowMs: () => Promise<number>;
  load: () => Promise<void>;
}) {
  return (
    <button
      className="ghost"
      disabled={!props.wallet || props.busy !== null}
      onClick={() =>
        void props.actOn("Vote approve", props.p, async (ctx) => {
          const sAddr = stakeScriptAddress(props.scripts.stakeScript, 0);
          const sus = await props.provider.fetchAddressUTxOs(sAddr);
          const mine = sus.find(
            (u) =>
              u.output.plutusData &&
              decodeStakeDatum(u.output.plutusData).owner.hash ===
                props.wallet!.pubKeyHash,
          );
          if (!mine) throw new Error("No stake position found for this wallet.");
          const stakeAmt = BigInt(
            mine.output.amount.find((a) => a.unit === props.d.padUnit)
              ?.quantity ?? "0",
          );
          return ctx.builder.build(
            voteTxParts(ctx, {
              stakeUtxo: mine,
              stakeDatum: decodeStakeDatum(mine.output.plutusData!),
              proposalUtxo: props.p.utxo,
              proposalDatum: props.p.datum,
              settingsUtxo: withData(
                await props.provider.fetchAddressUTxOs(
                  props.d.daoSettings.address,
                ),
              ),
              voterPkh: props.wallet!.pubKeyHash,
              proposalName: props.p.name,
              stakeAmount: stakeAmt,
              validFrom: await props.nowMs(),
            }),
            { payer: props.wallet!.wallet },
          );
        })
      }
    >
      Vote approve (full stake)
    </button>
  );
}

function TreasurySection(props: {
  deployment: Deployment | null;
  wallet: WalletInfo | null;
  provider: ReturnType<typeof makeProvider>;
  scripts: TreasuryScripts | null;
  busy: string | null;
  run: (label: string, fn: () => Promise<void>) => Promise<void>;
  signSubmit: (built: { tx: string }, label: string) => Promise<string>;
  nowMs: () => Promise<number>;
}) {
  const [amountAda, setAmountAda] = useState("1");
  const d = props.deployment;
  const isMember =
    !!d &&
    !!props.wallet &&
    d.walletConfigSettings.config.members.includes(props.wallet.pubKeyHash);
  const limit = d ? BigInt(d.treasury.spendingLimit) : 0n;
  const amt = BigInt(Math.round(Number(amountAda || "0") * 1_000_000));

  const spend = () =>
    props.run("Treasury spend", async () => {
      if (!d || !props.scripts || !props.wallet)
        throw new Error("Treasury unavailable.");
      const wUtxo = withData(
        await props.provider.fetchAddressUTxOs(d.treasury.address),
      );
      const cfgUtxo = withData(
        await props.provider.fetchAddressUTxOs(
          d.walletConfigSettings.address,
        ),
      );
      const builder = new TxBuilder({
        network: "preprod",
        provider: props.provider,
      });
      const built = await spendTreasuryTx(builder, {
        wallet: props.wallet.wallet,
        scripts: props.scripts,
        walletUtxo: wUtxo,
        settingsUtxo: cfgUtxo,
        payoutAddress: props.wallet.address,
        payoutLovelace: amt,
        signers: [props.wallet.pubKeyHash],
        validFrom: await props.nowMs(),
      });
      await props.signSubmit(built, "Treasury spend");
    });

  return (
    <section className="flow">
      <SectionHead
        n=""
        title="Treasury"
        lede="Smart-wallet custody for sale proceeds. Spends need a member signature AND must stay under the 2 ADA per-transaction limit pinned in the spender script — try exceeding it."
      />
      {!d ? (
        <div className="empty">Deployment not loaded.</div>
      ) : (
        <div className="grid-2">
          <div className="card">
            <h3>Policy</h3>
            <dl className="kv">
              <dt>Wallet</dt>
              <dd>
                <a href={explorerAddress(d.treasury.address)} target="_blank" rel="noreferrer">
                  {shortHash(d.treasury.address)}
                </a>
              </dd>
              <dt>Members</dt>
              <dd>{d.walletConfigSettings.config.members.map(shortHash).join(", ")}</dd>
              <dt>Threshold</dt>
              <dd>
                {d.walletConfigSettings.config.threshold} of{" "}
                {d.walletConfigSettings.config.members.length}
              </dd>
              <dt>Spend limit</dt>
              <dd>{fmtAda(limit)} ADA / tx (hardcoded in spender script)</dd>
              <dt>You are a member</dt>
              <dd>{props.wallet ? (isMember ? "yes" : "no") : "connect wallet"}</dd>
            </dl>
          </div>
          <div className="card">
            <h3>Spend (members)</h3>
            <label className="field">
              <span>Amount (ADA, max {fmtAda(limit)})</span>
              <input
                type="number"
                step="0.1"
                value={amountAda}
                onChange={(e) => setAmountAda(e.target.value)}
              />
            </label>
            <div className="btnrow">
              <button
                className="act"
                disabled={
                  !props.wallet || !isMember || props.busy !== null || amt <= 0n
                }
                onClick={() => void spend()}
              >
                {props.busy === "Treasury spend" ? <span className="spin" /> : null}{" "}
                Spend to my wallet
              </button>
            </div>
            <p className="hint">
              Over-limit spends fail script evaluation before signing — the
              wallet rejects them onchain, not just in this UI.
            </p>
          </div>
        </div>
      )}
    </section>
  );
}

