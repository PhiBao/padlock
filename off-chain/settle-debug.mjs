import { KoiosProvider, MeshWallet, TxBuilder, deserializeAddress, Transaction } from '@meshsdk/core';
import { SETTINGS_TOKEN_NAME } from '@contracts-library/meshjs';
import { SaleContract } from './dist/sale.js';
import { readFileSync } from 'node:fs';
const env = Object.fromEntries(readFileSync('.env.local','utf8').trim().split('\n').filter(l=>l.includes('=')).map(l=>{const i=l.indexOf('=');return [l.slice(0,i),l.slice(i+1)];}));
const d = JSON.parse(readFileSync('../frontend/public/deployment.json','utf8'));
const provider = new KoiosProvider('preprod', (env.KOIOS_API_KEY||'').trim());
const stub = { acceptsKnownUtxos: true, async evaluateTx(txHex) {
  return [{ index: 0, tag: "SPEND", budget: { mem: 2000000, steps: 200000000 } }];
}};
const builder = new TxBuilder({ network: 'preprod', provider, evaluator: stub });
const w = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: 'mnemonic', words: env.MNEMONIC.trim().split(/\s+/) } });
await w.init();
const addr = await w.getChangeAddress();
const pkh = deserializeAddress(addr).pubKeyHash;
const saleAddr = 'addr_test1wqyjdnj8dv0hkp8per4r53d5dxutmvu8erwjmmc35w0ur7szf8npg';
const su = (await provider.fetchAddressUTxOs(saleAddr)).find(u=>u.output.plutusData);
const nowCand = 1797015058000;
const sale = new SaleContract({ provider, network: 'preprod', wallet: w, evaluator: stub, settings: { policyId: d.protocolSettings.policyId, tokenName: SETTINGS_TOKEN_NAME, address: d.protocolSettings.address }, params: {
  tokenName:'PAD', totalSupply:1000000n, priceLovelace:150000n, cap:1000n, deadline: nowCand+5400000,
  sellerPkh: pkh, sellerAddress: addr, treasuryHash: d.treasury.walletHash, treasuryAddress: d.treasury.address,
  vestingStart: nowCand, vestingEnd: nowCand+30*86400000, vestingRecovery: nowCand+37*86400000,
  feeBps:200, feePkh:pkh, feeAddress:addr, allowed:[pkh], tokenPolicy: d.padPolicy,
}});
const now = Number((await provider.fetchLatestBlock()).time)*1000;
try {
  const built = await sale.settle(su, now);
  console.log('BUILT', built.txHash, 'len', built.tx.length);
  const proto = built.prototype;
  console.log('proto keys:', Object.keys(proto ?? {}));
  console.log('proto.body keys:', Object.keys(proto?.body ?? {}));
  console.log('validity_start_interval:', JSON.stringify(proto?.body?.validity_start_interval));
  console.log('validity_end_interval:', JSON.stringify(proto?.body?.validity_end_interval));
  const tip = await provider.fetchLatestBlock();
  console.log('tip time/slot:', tip.time, tip.slot);
  const lb = proto?.body?.validity_start_interval;
  if (lb !== undefined && lb !== null) {
    const truePosix = Number(tip.time) + (Number(lb) - Number(tip.slot));
    console.log('lower bound true POSIX (s):', truePosix, 'deadline (s):', (nowCand+5400000)/1000, 'pass:', truePosix*1000 >= nowCand+5400000);
  }
  const outs = proto?.body?.outputs ? [...proto.body.outputs.values()] : [];
  for (const o of outs) {
    console.log('OUT', JSON.stringify(o).slice(0,260));
  }
  console.log('required_signers:', JSON.stringify(proto?.body?.required_signers));
  console.log('inputs:', JSON.stringify(proto?.body?.inputs)?.slice(0,400));
  console.log('collateral:', JSON.stringify(proto?.body?.collateral)?.slice(0,200));
  const wit = built.prototype?.witnessSet ?? built.prototype?.body?.witnessSet;
  console.log('witness keys:', wit ? Object.keys(wit) : 'none');
  console.log('redeemers:', JSON.stringify(proto?.body?.redeemers ?? (built.prototype?.witnessSet?.redeemers)).slice(0,400));
} catch(e) {
  console.log('ERR', e?.constructor?.name, String(e?.message ?? JSON.stringify(e)).slice(0,600));
  console.log('CAUSE', JSON.stringify(e?.cause ?? null).slice(0,500));
}
