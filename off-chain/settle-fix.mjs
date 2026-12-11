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
const voterAddr = JSON.parse(readFileSync('../frontend/public/deployment.json','utf8')).voter;
const addr = await w.getChangeAddress();
const pkh = deserializeAddress(addr).pubKeyHash;
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const waitForTx = async (hash) => { for (let i=0;i<90;i++){ try{ if((await provider.fetchUTxOs(hash)).length>0) return; }catch{} await wait(10000);} throw new Error('not confirmed '+hash); };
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

// 1) Split: send 50 ADA to voter so deployer ends with >=2 pure utxos (collateral disjointness).
console.log('splitting funds...');
const splitBuilt = await builder.build(
  [output({ address: voterAddr, value: { lovelace: 50_000_000n } })],
  { payer: w },
);
console.log('split built', splitBuilt.txHash);
const splitHash = await signSubmit(splitBuilt);
console.log('STEP_OK split', splitHash);
const us = await provider.fetchAddressUTxOs(addr);
console.log('deployer utxos now:', us.length);

// 2) Settle with exact params (delta -28 matched script 0926ce47).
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
  console.log('treasuryDelta', (treasuryAfter-treasuryBefore).toString());
  const remaining = await provider.fetchAddressUTxOs(saleAddr).catch(()=>[]);
  console.log('saleUtxosLeft', remaining.length);
  d.txs.settleDemoSettleRetry = hash;
  d.settleDemo = { saleAddress: saleAddr, deadline: nowCand+5400000, sold: decodeSaleDatum(su.output.plutusData).sold.toString(), treasuryDeltaLovelace: (treasuryAfter-treasuryBefore).toString(), settleTx: hash, splitTx: splitHash };
  writeFileSync('../frontend/public/deployment.json', JSON.stringify(d, null, 2) + '\n');
  console.log('SETTLE_COMPLETE deployment.json updated');
} catch(e) {
  console.log('SETTLE ERR', e?.constructor?.name, String(e?.message ?? JSON.stringify(e)).slice(0,500));
  console.log('CAUSE', JSON.stringify(e?.cause ?? null).slice(0,700));
}
