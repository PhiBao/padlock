import { KoiosProvider, MeshWallet, TxBuilder, deserializeAddress, output } from '@meshsdk/core';
import { OfflineEvaluatorScalus } from '@meshsdk/core-cst';
import { SETTINGS_TOKEN_NAME } from '@contracts-library/meshjs';
import { SaleContract, decodeSaleDatum } from './dist/sale.js';
import { readFileSync, writeFileSync } from 'node:fs';
const env = Object.fromEntries(readFileSync('.env.local','utf8').trim().split('\n').filter(l=>l.includes('=')).map(l=>{const i=l.indexOf('=');return [l.slice(0,i),l.slice(i+1)];}));
const d = JSON.parse(readFileSync('../frontend/public/deployment.json','utf8'));
const provider = new KoiosProvider('preprod', (env.KOIOS_API_KEY||'').trim());
const evaluator = new OfflineEvaluatorScalus(provider, 'preprod', undefined, await provider.fetchCostModels());
const builder = new TxBuilder({ network: 'preprod', provider, evaluator });
const mk = async (m) => { const w = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: 'mnemonic', words: m.trim().split(/\s+/) } }); await w.init(); return w; };
const w = await mk(env.MNEMONIC);
const voterAddr = d.voter;
const addr = await w.getChangeAddress();
const pkh = deserializeAddress(addr).pubKeyHash;
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const waitForTx = async (hash, maxPolls=90) => { for (let i=0;i<maxPolls;i++){ try{ if((await provider.fetchUTxOs(hash)).length>0) return; }catch{} await wait(10000);} throw new Error('not confirmed '+hash); };
const signSubmit = async (built) => {
  await built.sign();
  let lastErr;
  for (let a=1;a<=4;a++){
    try { await built.submit(); lastErr=undefined; break; }
    catch(e){ const c=JSON.stringify(e?.cause ?? e); if(/already been included|All inputs are spent/i.test(c)){lastErr=undefined;break;} lastErr=e; console.log('submit attempt',a,'failed',c.slice(0,200)); await wait(30000*a); }
  }
  if (lastErr) throw lastErr;
  try { await waitForTx(built.txHash, 18); } catch { console.log('resubmit same tx'); try{ await built.submit(); }catch(e){ const c=JSON.stringify(e?.cause ?? e); if(!/already been included|All inputs are spent/i.test(c)) throw e; } await waitForTx(built.txHash); }
  return built.txHash;
};

// 1) Sink deployer PAD (899800) to voter so settle change carries 0 padUnit.
const mega = (await provider.fetchAddressUTxOs(addr)).find(u => u.output.amount.some(a=>a.unit===d.padUnit && BigInt(a.quantity)>=1n));
if (!mega) throw new Error('mega utxo with PAD not found');
const padQty = mega.output.amount.find(a=>a.unit===d.padUnit).quantity;
console.log('sinking pad qty', padQty, 'from', mega.input.txHash.slice(0,10));
const sinkBuilt = await builder.build(
  [output({ address: voterAddr, value: { lovelace: 2_000_000n, [d.padUnit]: BigInt(padQty) } })],
  { payer: w },
);
const sinkHash = await signSubmit(sinkBuilt);
console.log('STEP_OK padSink', sinkHash);

// 2) Settle with exact params (delta -28).
const saleAddr = 'addr_test1wqyjdnj8dv0hkp8per4r53d5dxutmvu8erwjmmc35w0ur7szf8npg';
const su = (await provider.fetchAddressUTxOs(saleAddr)).find(u=>u.output.plutusData);
const nowCand = 1797015058000;
const sale = new SaleContract({ provider, network: 'preprod', wallet: w, settings: { policyId: d.protocolSettings.policyId, tokenName: SETTINGS_TOKEN_NAME, address: d.protocolSettings.address }, params: {
  tokenName:'PAD', totalSupply:1000000n, priceLovelace:150000n, cap:1000n, deadline: nowCand+5400000,
  sellerPkh: pkh, sellerAddress: addr, treasuryHash: d.treasury.walletHash, treasuryAddress: d.treasury.address,
  vestingStart: nowCand, vestingEnd: nowCand+30*86400000, vestingRecovery: nowCand+37*86400000,
  feeBps:200, feePkh:pkh, feeAddress:addr, allowed:[pkh], tokenPolicy: d.padPolicy,
}});
const treasuryBefore = (await provider.fetchAddressUTxOs(d.treasury.address)).reduce((s,u)=>s+BigInt(u.output.amount.find(a=>a.unit==='lovelace')?.quantity??'0'),0n);
const now = Number((await provider.fetchLatestBlock()).time)*1000;
try {
  const built = await sale.settle(su, now);
  console.log('SETTLE BUILT', built.txHash);
  const hash = await signSubmit(built);
  console.log('STEP_OK settle', hash);
  const treasuryAfter = (await provider.fetchAddressUTxOs(d.treasury.address)).reduce((s,u)=>s+BigInt(u.output.amount.find(a=>a.unit==='lovelace')?.quantity??'0'),0n);
  const remaining = await provider.fetchAddressUTxOs(saleAddr).catch(()=>[]);
  console.log('treasuryDelta', (treasuryAfter-treasuryBefore).toString(), 'saleUtxosLeft', remaining.length);
  d.txs.settleDemoSettleRetry = hash;
  d.settleDemo = { saleAddress: saleAddr, deadline: nowCand+5400000, sold: decodeSaleDatum(su.output.plutusData).sold.toString(), treasuryDeltaLovelace: (treasuryAfter-treasuryBefore).toString(), settleTx: hash, sinkTx: sinkHash };
  writeFileSync('../frontend/public/deployment.json', JSON.stringify(d, null, 2) + '\n');
  console.log('SETTLE_COMPLETE deployment.json updated');
} catch(e) {
  console.log('SETTLE ERR', e?.constructor?.name, String(e?.message ?? JSON.stringify(e)).slice(0,500));
  console.log('CAUSE', JSON.stringify(e?.cause ?? null).slice(0,700));
}
