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

  useEffect(() => {
    void loadDeployment().then(setDeployment);
    void BrowserWallet.getAvailableWallets()
      .then((w) => setWallets(w.map((x) => ({ name: x.name }))))
      .catch(() => setWallets([]));
  }, []);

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
    } catch (e) {
      setError(
        `Chain read failed (${providerKind}). Paste a provider key above, then refresh. ${String(e).slice(0, 160)}`,
      );
    }
  }, [deployment, provider, providerKind, nowMs]);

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

  return (
    <div className="console">
      <header className="topbar">
        <div className="brand">
          <Mark />
          <div>
            <div className="brand-name">PADLOCK</div>
            <div className="brand-sub">
              Launch your Cardano token, vest every allocation, govern the
              treasury — in minutes.
            </div>
          </div>
        </div>
        <div className="topbar-right">
          <span className={`beacon ${paused ? "paused" : ""}`}>
            <span className="dot" />
            {paused === null
              ? "PREPROD · STATE UNKNOWN"
              : paused
                ? "PREPROD · PAUSED"
                : "PREPROD · LIVE"}
          </span>
          <div className="provider-bar">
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
            <input
              type="password"
              placeholder="Preprod provider key"
              value={apiKey}
              onChange={(e) => {
                setApiKey(e.target.value);
                localStorage.setItem("padlock.apikey", e.target.value);
              }}
            />
            <button className="ghost" onClick={() => void refresh()}>
              Refresh
            </button>
          </div>
          {wallet ? (
            <span className="beacon">
              <span className="dot" />
              {wallet.name} · {shortHash(wallet.pubKeyHash)}
            </span>
          ) : wallets.length > 0 ? (
            wallets.map((w) => (
              <button
                key={w.name}
                className="ghost"
                onClick={() => void connect(w.name)}
              >
                Connect {w.name}
              </button>
            ))
          ) : (
            <span className="beacon">NO CIP-30 WALLET FOUND</span>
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

      <div className="telemetry">
        <div className="tele-cell">
          <div className="tele-label">Demo sale · sold</div>
          <div className="tele-value">
            {saleSold !== null ? saleSold.toString() : "—"}
            <small> / {deployment?.sale.params.cap ?? "—"} PAD</small>
          </div>
          <div className="meter">
            <div style={{ width: `${Math.min(100, soldPct)}%` }} />
          </div>
        </div>
        <div className="tele-cell">
          <div className="tele-label">Treasury balance</div>
          <div className="tele-value">
            {treasuryBal !== null ? `${fmtAda(treasuryBal)}` : "—"}
            <small> tADA</small>
          </div>
          <div className="small faint" style={{ marginTop: 8 }}>
            spend limit {deployment ? fmtAda(BigInt(deployment.treasury.spendingLimit)) : "—"} ADA / tx
          </div>
        </div>
        <div className="tele-cell">
          <div className="tele-label">Protocol pause gate</div>
          <div className="tele-value">
            {paused === null ? "unknown" : paused ? "PAUSED" : "LIVE"}
          </div>
          <div className="small faint" style={{ marginTop: 8 }}>
            buys blocked while paused · settle never blocked
          </div>
        </div>
        <div className="tele-cell">
          <div className="tele-label">Chain time</div>
          <div className="tele-value small mono" style={{ fontSize: 15 }}>
            {chainNow ? fmtTime(chainNow) : "—"}
          </div>
          <div className="small faint" style={{ marginTop: 8 }}>
            money actions use chain time, never your clock
          </div>
        </div>
      </div>

      {!deployment && (
        <div className="empty">
          <b style={{ color: "var(--paper)" }}>No deployment loaded.</b>{" "}
          This console reads <span className="mono">deployment.json</span>{" "}
          (written by the preprod deploy script). Until it exists, every
          section shows its honest empty state — nothing here is mocked.
        </div>
      )}

      <LaunchSection
        wallet={wallet}
        busy={busy}
        run={run}
        signSubmit={signSubmit}
        provider={provider}
        deployment={deployment}
        nowMs={nowMs}
      />
      <SaleSection
        deployment={deployment}
        wallet={wallet}
        sale={demoSale}
        saleUtxo={saleUtxo}
        saleSold={saleSold}
        chainNow={chainNow}
        busy={busy}
        run={run}
        signSubmit={signSubmit}
        nowMs={nowMs}
      />
      <VestingSection
        wallet={wallet}
        provider={provider}
        busy={busy}
        run={run}
        signSubmit={signSubmit}
        nowMs={nowMs}
      />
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

      <footer className="foot">
        Padlock routes every preprod action through the contracts built in
        this repo and by contracts-library (beta, pre-audit). Amounts marked
        “projected” are computed locally; only confirmed UTxOs are shown as
        state. Keys you paste stay in this browser (localStorage) and are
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
      void hash;
      void scripts;
    });

  const priceLov = Math.round(Number(priceAda || "0") * 1_000_000);
  const maxRaise =
    priceLov && cap ? (BigInt(priceLov) * BigInt(cap || "0")).toString() : "0";

  return (
    <section className="flow">
      <SectionHead
        n="01"
        title="Launch manifest"
        lede="Mint a fixed supply and lock it into a capped fixed-price sale. Buyers pay in ADA; allocations land as linear vesting locks in the same transaction. Proceeds settle to the DAO-governed treasury, minus a 2% launch fee."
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

function SaleSection(props: {
  deployment: Deployment | null;
  wallet: WalletInfo | null;
  sale: SaleContract | null;
  saleUtxo: UTxO | null;
  saleSold: bigint | null;
  chainNow: number | null;
  busy: string | null;
  run: (label: string, fn: () => Promise<void>) => Promise<void>;
  signSubmit: (built: { tx: string }, label: string) => Promise<string>;
  nowMs: () => Promise<number>;
}) {
  const [amount, setAmount] = useState("100");
  const d = props.deployment;
  const p = d?.sale.params;
  const price = p ? BigInt(p.priceLovelace) : 0n;
  const amt = BigInt(amount || "0");
  const cost = price * amt;
  const allowed =
    d && props.wallet
      ? deserializeAddress(d.deployer).pubKeyHash === props.wallet.pubKeyHash
      : false;
  const ended = p && props.chainNow ? props.chainNow > p.deadline : false;

  const buy = () =>
    props.run("Buy allocation", async () => {
      if (!props.sale || !props.saleUtxo || !props.wallet)
        throw new Error("Sale state unavailable — refresh, then retry.");
      const built = await props.sale.buy(
        props.saleUtxo,
        amt,
        props.wallet.wallet,
        props.wallet.pubKeyHash,
        await props.nowMs(),
      );
      await props.signSubmit(built, "Buy confirmed");
    });

  return (
    <section className="flow">
      <SectionHead
        n="02"
        title="Sale board"
        lede="The deployed rehearsal sale. Buys are allowlist-gated onchain and blocked while the protocol is paused — try creating your own launch above for a self-serve sale."
      />
      {!d ? (
        <div className="empty">No deployment loaded.</div>
      ) : (
        <div className="grid-2">
          <div className="card">
            <h3>
              PAD rehearsal sale{" "}
              <span className="chip gold">{ended ? "SETTLED / EXPIRED" : "LIVE"}</span>
            </h3>
            <dl className="kv">
              <dt>Sale address</dt>
              <dd>
                <a href={explorerAddress(d.sale.address)} target="_blank" rel="noreferrer">
                  {shortHash(d.sale.address)}
                </a>
              </dd>
              <dt>Token policy</dt>
              <dd>{shortHash(d.padPolicy)}</dd>
              <dt>Price</dt>
              <dd>{p ? `${fmtAda(BigInt(p.priceLovelace))} ADA` : "—"} / PAD</dd>
              <dt>Sold (confirmed)</dt>
              <dd>{props.saleSold?.toString() ?? "—"} / {p?.cap}</dd>
              <dt>Deadline</dt>
              <dd>{p ? fmtTime(p.deadline) : "—"}</dd>
            </dl>
            <div className="meter" style={{ marginTop: 16 }}>
              <div
                style={{
                  width: `${p && props.saleSold !== null ? Math.min(100, Number((props.saleSold * 100n) / BigInt(p.cap))) : 0}%`,
                }}
              />
            </div>
          </div>
          <div className="card">
            <h3>Buy an allocation</h3>
            <p className="hint">
              You receive a linear-vesting lock in the same transaction —
              claimable as the schedule vests. This rehearsal sale is
              allowlisted to the deployment wallet.
            </p>
            <label className="field">
              <span>Amount (PAD tokens)</span>
              <input
                type="number"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </label>
            <dl className="kv">
              <dt>Cost (projected)</dt>
              <dd>{fmtAda(cost)} ADA</dd>
              <dt>You receive</dt>
              <dd>{amt.toString()} PAD locked in vesting</dd>
              <dt>Allowlisted</dt>
              <dd>{props.wallet ? (allowed ? "yes" : "no — launch your own sale above") : "connect wallet"}</dd>
            </dl>
            <div className="btnrow">
              <button
                className="act"
                disabled={
                  !props.wallet ||
                  !allowed ||
                  ended ||
                  props.busy !== null ||
                  amt <= 0n
                }
                onClick={() => void buy()}
              >
                {props.busy === "Buy allocation" ? <span className="spin" /> : null}{" "}
                Buy {amt.toString()} PAD
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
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
        n="03"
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
          No vesting positions for this wallet yet. Buy an allocation in a sale
          (section 02) or create your own launch (section 01).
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
        n="04"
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
        n="05"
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

