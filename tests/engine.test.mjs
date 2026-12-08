import test from 'node:test';
import assert from 'node:assert/strict';
import { runHIFO, isLongTerm, gainsByYear, UNMATCHED } from '../js/hifo.js';
import { matchTransfers } from '../js/transfers.js';
import { parseFile, combine, parseCoinbaseDate } from '../js/parsers.js';

const D = s => Date.parse(s);
let n = 0;
const tx = (date, kind, asset, qty, usd, wallet = 'Coinbase', extra = {}) =>
  ({ id: `t${++n}`, date: D(date), kind, asset, qty, usd, feeUsd: 0, wallet, source: 'test', hash: null, ...extra });
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} != ${b}`);

test('HIFO sells the highest-cost lot first', () => {
  const r = runHIFO([
    tx('2021-01-01', 'buy', 'BTC', 1, 30000),
    tx('2021-02-01', 'buy', 'BTC', 1, 50000),
    tx('2021-03-01', 'buy', 'BTC', 1, 40000),
    tx('2021-06-01', 'sell', 'BTC', 1.5, 60000),
  ], { mode: 'pooled' });
  const d = r.disposals[0];
  close(d.cost, 50000 + 0.5 * 40000, 'cost');
  close(d.gain, 60000 - 70000, 'gain');
  const left = r.lots.BTC.reduce((s, l) => s + l.qty * l.unitCost, 0);
  close(left, 30000 + 20000, 'remaining basis');
});

test('short vs long term split by lot', () => {
  assert.equal(isLongTerm(D('2020-01-01T00:00:00Z'), D('2021-01-01T00:00:00Z')), false);
  assert.equal(isLongTerm(D('2020-01-01T00:00:00Z'), D('2021-01-02T00:00:00Z')), true);
  const r = runHIFO([
    tx('2020-01-01', 'buy', 'ETH', 1, 100),
    tx('2021-06-01', 'buy', 'ETH', 1, 3000),
    tx('2021-07-01', 'sell', 'ETH', 2, 4000),
  ], { mode: 'pooled' });
  const d = r.disposals[0];
  close(d.shortTerm, 2000 - 3000, 'short');
  close(d.longTerm, 2000 - 100, 'long');
  const y = gainsByYear(r.disposals);
  assert.equal(y[0].year, 2021);
});

test('transfers keep basis and network fee is a zero-proceeds disposal', () => {
  const send = tx('2021-03-01T10:00:00Z', 'send', 'BTC', 1, null);
  const recv = tx('2021-03-01T10:30:00Z', 'receive', 'BTC', 0.999, null, 'Ledger: Bitcoin 1');
  const txs = [tx('2021-01-01', 'buy', 'BTC', 1, 30000), send, recv];
  const m = matchTransfers(txs);
  assert.equal(m.pairs, 1);
  const r = runHIFO(txs, { mode: 'wallet' });
  assert.equal(r.disposals.length, 1);
  assert.equal(r.disposals[0].kind, 'fee');
  close(r.disposals[0].cost, 30, 'fee basis');
  const ledgerLots = r.lots.BTC.filter(l => l.wallet === 'Ledger: Bitcoin 1');
  close(ledgerLots.reduce((s, l) => s + l.qty, 0), 0.999, 'ledger qty');
  close(ledgerLots[0].unitCost, 30000, 'unit cost carried');
  close(r.balances.Coinbase.BTC, 0, 'coinbase empty');
});

test('per-wallet HIFO only uses lots in the selling wallet', () => {
  const s = tx('2021-02-02', 'send', 'ETH', 1, null);
  const rcv = tx('2021-02-02T01:00:00Z', 'receive', 'ETH', 1, null, 'Ledger: Ethereum 1');
  const txs = [
    tx('2021-01-01', 'buy', 'ETH', 1, 1000),
    tx('2021-02-01', 'buy', 'ETH', 1, 3000),
    s, rcv,
    tx('2021-03-01', 'sell', 'ETH', 1, 2000),
  ];
  matchTransfers(txs);
  // The transfer takes the $3000 lot (HIFO) to Ledger, so the Coinbase sale uses the $1000 lot.
  const w = runHIFO(txs, { mode: 'wallet' });
  close(w.disposals[0].cost, 1000, 'per-wallet cost');
  // Pooled: the sale can use the $3000 lot even though it sits in Ledger.
  const p = runHIFO(txs, { mode: 'pooled' });
  close(p.disposals[0].cost, 3000, 'pooled cost');
});

test('hybrid switches to per-wallet on 2025-01-01 and allocates lots to wallets', () => {
  const s = tx('2024-06-01', 'send', 'SOL', 10, null);
  const rcv = tx('2024-06-01T00:10:00Z', 'receive', 'SOL', 10, null, 'Ledger: Solana 1');
  const txs = [
    tx('2024-01-01', 'buy', 'SOL', 10, 1000),   // $100
    tx('2024-02-01', 'buy', 'SOL', 10, 2000),   // $200
    s, rcv,
    tx('2025-03-01', 'sell', 'SOL', 5, 1500),
  ];
  matchTransfers(txs);
  const r = runHIFO(txs, { mode: 'hybrid' });
  // Allocation: oldest lots fill wallets alphabetically -> Coinbase gets the $100 lot.
  close(r.disposals[0].cost, 500, 'hybrid cost');
  assert.equal(r.warnings.length, 0);
});

test('unmatched send then unmatched receive reclaims the original lots', () => {
  const txs = [
    tx('2021-01-01', 'buy', 'BTC', 1, 20000),
    tx('2021-02-01', 'send', 'BTC', 1, 40000),
    tx('2021-04-01', 'receive', 'BTC', 1, 55000, 'BlockFi'),
    tx('2021-05-01', 'sell', 'BTC', 1, 60000, 'BlockFi'),
  ];
  matchTransfers(txs); // 2 months apart: not paired
  const r = runHIFO(txs, { mode: 'wallet' });
  close(r.disposals[0].cost, 20000, 'basis reclaimed');
  assert.equal(r.balances[UNMATCHED].BTC, 0);
});

test('selling more than you bought warns and uses zero basis', () => {
  const r = runHIFO([tx('2021-01-01', 'sell', 'ETH', 1, 2000)], { mode: 'pooled' });
  close(r.disposals[0].gain, 2000, 'gain');
  assert.equal(r.warnings.length, 1);
});

// ---------- parsers ----------
const warn = () => {};

test('Coinbase transaction history', () => {
  const csv = [
    'You can use this transaction report to inform your likely tax obligations.',
    'Timestamp,Transaction Type,Asset,Quantity Transacted,Spot Price Currency,Spot Price at Transaction,Subtotal,Total (inclusive of fees and/or spread),Fees and/or Spread,Notes',
    '2021-05-10T09:36:08Z,Buy,ETH,0.5,USD,4000,2000,2030,30,Bought 0.5 ETH for $2030 USD',
    '2021-06-10T09:36:08Z,Sell,ETH,0.1,USD,2500,250,245,5,Sold',
    '2021-07-10T09:36:08Z,Convert,ETH,0.1,USD,2000,200,202,2,"Converted 0.1 ETH to 199.5 USDC"',
    '2021-08-10T09:36:08Z,Send,ETH,0.2,USD,3000,600,600,0,Sent to Ledger',
    '2021-09-10T09:36:08Z,Rewards Income,ETH,0.01,USD,3000,30,30,0,Staking',
  ].join('\n');
  const p = parseFile(csv, { fileName: 'cb.csv', warn });
  assert.equal(p.format, 'Coinbase transaction history');
  const k = p.rows.map(r => `${r.kind}:${r.asset}:${r.usd}`);
  assert.deepEqual(k, ['buy:ETH:2030', 'sell:ETH:245', 'sell:ETH:200', 'buy:USDC:200', 'send:ETH:600', 'income:ETH:30']);
});

test('Coinbase order history fills', () => {
  const csv = 'portfolio,trade id,product,side,created at,size,size unit,price,fee,total,price/fee/total unit\n' +
    'default,123,BTC-USD,BUY,2022-01-01T00:00:00.000Z,0.1,BTC,40000,10,-4010,USD\n' +
    'default,124,ETH-BTC,SELL,2022-01-02T00:00:00.000Z,1,ETH,0.07,0.0001,0.0699,BTC';
  const p = parseFile(csv, { fileName: 'fills.csv', warn });
  assert.equal(p.format, 'Coinbase order history');
  assert.equal(p.rows[0].kind, 'buy'); assert.equal(p.rows[0].usd, 4010);
  assert.equal(p.rows[1].kind, 'sell'); assert.equal(p.rows[1].asset, 'ETH'); assert.equal(p.rows[1].usd, null);
  assert.equal(p.rows[2].kind, 'buy'); assert.equal(p.rows[2].asset, 'BTC'); assert.equal(p.rows[1].pair, p.rows[2].pair);
});

test('Ledger Live, old and new layouts', () => {
  const oldCsv = 'Operation Date,Currency Ticker,Operation Type,Operation Amount,Operation Fees,Operation Hash,Account Name,Account xpub,Countervalue Ticker,Countervalue at Operation Date,Countervalue at CSV Export\n' +
    '2022-01-19T02:46:45.000Z,SOL,IN,0.05,0,abc,Solana 1,xpub,USD,7.08,0.9\n' +
    '2022-02-19T02:46:45.000Z,SOL,OUT,1.00001,0.00001,def,Solana 1,xpub,USD,100,90';
  const p = parseFile(oldCsv, { fileName: 'ledger.csv', warn });
  assert.equal(p.format, 'Ledger Live operations');
  assert.deepEqual(p.rows.map(r => r.kind), ['receive', 'send', 'fee']);
  close(p.rows[1].qty, 1, 'sent excludes fee');
  assert.equal(p.rows[0].wallet, 'Ledger: Solana 1');
  const newCsv = 'Operation Date,Status,Currency Ticker,Operation Type,Operation Amount,Operation Fees,Operation Hash,Account Name,Account xpub,Countervalue Ticker,Countervalue at Operation Date,Countervalue at CSV Export\n' +
    '2022-01-19T02:46:45.000Z,Confirmed,SOL,IN,0.05,0,abc,Solana 1,xpub,USD,7.08,9.63\n' +
    '2022-01-20T02:46:45.000Z,Failed,SOL,OUT,0.05,0,abc2,Solana 1,xpub,USD,7.08,9.63';
  const q = parseFile(newCsv, { fileName: 'ledger.csv', warn });
  assert.equal(q.rows.length, 1);
});

test('BlockFi and Voyager (CoinTracker format)', () => {
  const b = parseFile('Trade ID,Date,Buy Quantity,Buy Currency,Sold Quantity,Sold Currency,Rate Amount,Rate Currency,Type,Frequency,Destination\n' +
    'x1,2022-07-01 04:26:38,0.0002119,btc,4.21,usdc,19867.92,usdc,Trade,One Time,Wallet', { fileName: 'blockfi.csv', warn });
  assert.equal(b.format, 'BlockFi trading history');
  assert.deepEqual(b.rows.map(r => `${r.kind}:${r.asset}:${r.usd}`), ['sell:USDC:4.21', 'buy:BTC:4.21']);
  const v = parseFile('Date,Received Quantity,Received Currency,Sent Quantity,Sent Currency,Fee Amount,Fee Currency,Tag\n' +
    '11/05/2021,2000,USDC,2000,USD,0,USD,Bought Crypto\n11/06/2021,0.5,ETH,,,,,staking', { fileName: 'Voyager.csv', warn });
  assert.equal(v.format, 'CoinTracker format');
  assert.equal(v.rows[0].wallet, 'Voyager');
  assert.deepEqual(v.rows.map(r => `${r.kind}:${r.asset}:${r.usd}`), ['buy:USDC:2000', 'income:ETH:null']);
});

test('Coinbase deposit date with time zone', () => {
  assert.equal(parseCoinbaseDate('Aug 07, 2022 - 01:01:59 pm PDT'), Date.UTC(2022, 7, 7, 20, 1, 59));
  assert.equal(parseCoinbaseDate('Dec 01, 2022 - 11:47:49 pm PST'), Date.UTC(2022, 11, 2, 7, 47, 49));
});

test('combine dedupes overlapping exports', () => {
  const csv = 'Timestamp,Transaction Type,Asset,Quantity Transacted,Spot Price Currency,Spot Price at Transaction,Subtotal,Total (inclusive of fees and/or spread),Fees and/or Spread,Notes\n' +
    '2021-05-10T09:36:08Z,Buy,ETH,0.5,USD,4000,2000,2030,30,x';
  const a = parseFile(csv, { fileName: 'a.csv', warn });
  const b = parseFile(csv, { fileName: 'b.csv', warn });
  assert.equal(combine([a, b], warn).txs.length, 1);
});
