import { KoiosProvider, MeshWallet, TxBuilder, deserializeAddress, output, spend, validity, guard, mConStr1 } from '@meshsdk/core';
import { OfflineEvaluatorScalus } from '@meshsdk/core-cst';
import { SaleContract } from './dist/sale.js';
import { readFileSync } from 'node:fs';
const env = Object.fromEntries(readFileSync('.env.local','utf8').trim().split('\n').filter(l=>l.includes('=')).map(l=>{const i=l.indexOf('=');return [l.slice(0,i),l.slice(i+1)];}));
const d = JSON.parse(readFileSync('../frontend/public/deployment.json','utf8'));
const provider = new KoiosProvider('preprod', (env.KOIOS_API_KEY||'').trim());
const evaluator = new OfflineEvaluatorScalus(provider, 'preprod', undefined, await provider.fetchCostModels());
const builder = new TxBuilder({ network: 'preprod', provider, evaluator });
const w = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: 'mnemonic', words: env.MNEMONIC.trim().split(/\s+/) } });
await w.init();
const addr = await w.getChangeAddress();
const pkh = deserializeAddress(addr).pubKeyHash;
const saleAddr = 'addr_test1wqyjdnj8dv0hkp8per4r53d5dxutmvu8erwjmmc35w0ur7szf8npg';
const su = (await provider.fetchAddressUTxOs(saleAddr)).find(u=>u.output.plutusData);
const nowCand = 1797015058000;
const deadline = nowCand + 5400000;
const sale = new SaleContract({ provider, network: 'preprod', wallet: w, evaluator, settings: { policyId: d.protocolSettings.policyId, tokenName: '73657474696e6773', address: d.protocolSettings.address }, params: {
  tokenName:'PAD', totalSupply:1000000n, priceLovelace:150000n, cap:1000n, deadline,
  sellerPkh: pkh, sellerAddress: addr, treasuryHash: d.treasury.walletHash, treasuryAddress: d.treasury.address,
  vestingStart: nowCand, vestingEnd: nowCand+30*86400000, vestingRecovery: nowCand+37*86400000,
  feeBps:200, feePkh:pkh, feeAddress:addr, allowed:[pkh], tokenPolicy: d.padPolicy,
}});
const now = Number((await provider.fetchLatestBlock()).time)*1000;
const scripts = sale.saleScriptsFor ? null : null;
void scripts;
// Build variants manually mirroring settle()
const inputLovelace = 6500000n, locked = 990n, fee = 130000n;
const saleScript = (await import('./dist/sale.js')).SaleContract;
// get script via a fresh contract's private derivation through settle attempt on variant parts:
async function tryVariant(name, transform) {
  const parts = [
    spend.plutus({ utxo: su, script: { code: saleScriptCode, version: 'V3' }, redeemer: { data: mConStr1([]) }, label: 'saleSettle' }),
    output({ address: d.treasury.address, value: { lovelace: inputLovelace - fee }, label: 'treasuryProceeds' }),
    validity({ from: Math.max(now, deadline) }),
    guard.pubKey({ keyHash: pkh }),
    output({ address: addr, value: { lovelace: 2000000n }, label: 'launchFee' }),
    output({ address: addr, value: { lovelace: 2000000n, [d.padUnit]: locked }, label: 'unsoldReturn' }),
  ];
  transform(parts);
  if (name === 'baseline') {
    for (const p of parts) console.log('PART', JSON.stringify(p,(k,v)=>typeof v==='bigint'?v.toString()+'n':v).slice(0,260));
  }
  try {
    const built = await builder.build(parts, { payer: w });
    console.log('VARIANT', name, 'BUILT OK', built.txHash);
  } catch(e) {
    console.log('VARIANT', name, 'FAIL', String(e?.message ?? e).slice(0,180));
  }
}
// derive sale script code via settle attempt capture: use contract internal via a probe build
let saleScriptCode;
try {
  await sale.settle(su, now);
} catch(e) {
  // extract code from error? fallback: re-derive via getScripts-like path: use saleScriptsFor via settle parts not accessible; use blueprint directly
}
const { bundledBlueprint, findValidator } = await import('./dist/contract.js');
const { applyParamsToScript, resolveScriptHash } = await import('@meshsdk/core');
const code0 = findValidator(bundledBlueprint, 'sale.spend');
saleScriptCode = applyParamsToScript(code0, [
  d.padPolicy, '504144', 150000n, 1000n, BigInt(deadline), pkh, d.treasury.walletHash,
  resolveScriptHash((await import('@contracts-library/meshjs')).vestingScript().code, 'V3'),
  BigInt(nowCand), BigInt(nowCand+30*86400000), BigInt(nowCand+37*86400000), 200n, pkh,
  d.protocolSettings.policyId, '73657474696e6773',
], 'Mesh');
console.log('derived script hash', resolveScriptHash(saleScriptCode, 'V3').slice(0,12), 'expected 0926ce47...');

await tryVariant('baseline', () => {});
await tryVariant('no-guard', (parts) => { const i = parts.findIndex(p => p && typeof p === 'object' && 'keyHash' in p); if (i>=0) parts.splice(i,1); });
await tryVariant('treasury+1', (parts) => { for (const p of parts) { try { if (p?.label==='treasuryProceeds') { const o = p.output ?? p; if (o.amount) o.amount = o.amount.map(a=>a.unit==='lovelace'?{...a,quantity:(inputLovelace-fee+1n).toString()}:a); else if (p.value) p.value.lovelace = inputLovelace-fee+1n; } } catch {} } });
await tryVariant('validity+1h', (parts) => { for (const p of parts) { if (p?.kind==='validity') p.from = now + 3600000; } });
