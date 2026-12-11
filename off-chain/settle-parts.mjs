import { KoiosProvider, MeshWallet, deserializeAddress, output, spend, validity, guard, mConStr1, TxBuilder } from '@meshsdk/core';
import { OfflineEvaluatorScalus } from '@meshsdk/core-cst';
import { SETTINGS_TOKEN_NAME } from '@contracts-library/meshjs';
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
const sale = new SaleContract({ provider, network: 'preprod', wallet: w, settings: { policyId: d.protocolSettings.policyId, tokenName: SETTINGS_TOKEN_NAME, address: d.protocolSettings.address }, params: {
  tokenName:'PAD', totalSupply:1000000n, priceLovelace:150000n, cap:1000n, deadline: nowCand+5400000,
  sellerPkh: pkh, sellerAddress: addr, treasuryHash: d.treasury.walletHash, treasuryAddress: d.treasury.address,
  vestingStart: nowCand, vestingEnd: nowCand+30*86400000, vestingRecovery: nowCand+37*86400000,
  feeBps:200, feePkh:pkh, feeAddress:addr, allowed:[pkh], tokenPolicy: d.padPolicy,
}});
// replicate settle parts via internal builder access pattern: call settle but intercept by printing parts from a monkeypatched builder.build
const origBuild = builder.build.bind(builder);
sale.builder = builder;
const inputLovelace = BigInt(su.output.amount.find(a=>a.unit==='lovelace').quantity);
const locked = BigInt(su.output.amount.find(a=>a.unit===d.padUnit).quantity);
console.log('inputLovelace', inputLovelace.toString(), 'locked', locked.toString());
console.log('treasury addr param:', d.treasury.address.slice(0,30), 'hash:', d.treasury.walletHash.slice(0,16));
console.log('seller addr:', addr.slice(0,30), 'pkh:', pkh.slice(0,16));
console.log('treasury cred from addr:', deserializeAddress(d.treasury.address).scriptHash?.slice(0,16));
try {
  const built = await sale.settle(su, Number((await provider.fetchLatestBlock()).time)*1000);
  console.log('BUILT', built.txHash);
} catch(e) {
  console.log('ERR', String(e?.message ?? e).slice(0,400));
}
