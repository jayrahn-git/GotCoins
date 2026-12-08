// Daily USD closing prices, cached in localStorage.
// Source order: manual prices (prices.csv in the data repo) > Coinbase Exchange candles > CoinGecko.

import { STABLES } from './parsers.js';

const DAY = 86400e3;
const CACHE_KEY = 'gotcoins.prices.v1';
export const dayKey = ms => new Date(ms).toISOString().slice(0, 10);

// Tickers that changed name, or trade under another product on Coinbase.
const ALIASES = { MATIC: ['MATIC', 'POL'], POL: ['POL', 'MATIC'] };
const COINGECKO_IDS = {
  BTC: 'bitcoin', ETH: 'ethereum', SOL: 'solana', MATIC: 'matic-network', POL: 'polygon-ecosystem-token',
  ADA: 'cardano', DOT: 'polkadot', AVAX: 'avalanche-2', LINK: 'chainlink', DOGE: 'dogecoin', XRP: 'ripple',
  LTC: 'litecoin', ATOM: 'cosmos', XLM: 'stellar', SHIB: 'shiba-inu', UNI: 'uniswap', ALGO: 'algorand',
};

export class PriceBook {
  constructor() {
    this.series = {}; // asset -> { 'YYYY-MM-DD': close }
    this.manual = {};
    this.errors = [];
    try { this.series = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); } catch { this.series = {}; }
  }

  save() {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(this.series)); } catch { /* quota: skip cache */ }
  }

  addManual(rows) {
    for (const r of rows) (this.manual[r.asset] ??= {})[r.day] = r.usd;
  }

  // Close on a day, or the nearest earlier day (up to 7 days back).
  price(asset, ms) {
    if (STABLES.has(asset) || asset === 'USD') return 1;
    for (let i = 0; i < 7; i++) {
      const k = dayKey(ms - i * DAY);
      const v = this.manual[asset]?.[k] ?? this.series[asset]?.[k];
      if (v !== undefined) return v;
    }
    return null;
  }

  latest(asset) {
    if (STABLES.has(asset)) return 1;
    return this.price(asset, Date.now());
  }

  async load(assets, fromMs, onProgress = () => {}) {
    const today = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
    for (const asset of assets) {
      if (STABLES.has(asset) || asset === 'USD') continue;
      const have = this.series[asset] || {};
      const keys = Object.keys(have).sort();
      // Re-fetch from the last cached day (it may have been a partial candle) or from the start.
      let start = fromMs;
      if (keys.length && keys[0] <= dayKey(fromMs)) start = Date.parse(keys[keys.length - 1]);
      if (start > today) continue;
      onProgress(`Loading ${asset} prices…`);
      try {
        const got = await fetchCoinbase(asset, start, today + DAY);
        if (!Object.keys(got).length) throw new Error('no Coinbase data');
        this.series[asset] = { ...have, ...got };
      } catch (e) {
        try {
          const got = await fetchCoinGecko(asset);
          this.series[asset] = { ...have, ...got };
          if (Object.keys(got)[0] > dayKey(fromMs)) {
            this.errors.push(`${asset}: Coinbase has no price history, and CoinGecko's free API only covers the last year. Add older prices to prices.csv.`);
          }
        } catch (e2) {
          this.errors.push(`${asset}: no price source worked (${e2.message}). Add prices to prices.csv in your data repo.`);
        }
      }
    }
    this.save();
  }
}

async function fetchCoinbase(asset, startMs, endMs) {
  const out = {};
  for (const ticker of ALIASES[asset] || [asset]) {
    let found = false;
    for (let s = startMs; s < endMs; s += 300 * DAY) {
      const e = Math.min(endMs, s + 300 * DAY);
      const url = `https://api.exchange.coinbase.com/products/${ticker}-USD/candles?granularity=86400` +
        `&start=${new Date(s).toISOString()}&end=${new Date(e).toISOString()}`;
      const res = await fetch(url);
      if (res.status === 404) break;
      if (res.status === 429) { await sleep(1000); s -= 300 * DAY; continue; }
      if (!res.ok) throw new Error(`Coinbase ${res.status}`);
      const rows = await res.json();
      for (const [t, , , , close] of rows) { out[dayKey(t * 1000)] ??= close; found = true; }
      await sleep(150);
    }
    if (found) break;
  }
  return out;
}

async function fetchCoinGecko(asset) {
  const id = COINGECKO_IDS[asset];
  if (!id) throw new Error('unknown CoinGecko id');
  const res = await fetch(`https://api.coingecko.com/api/v3/coins/${id}/market_chart?vs_currency=usd&days=365&interval=daily`);
  if (!res.ok) throw new Error(`CoinGecko ${res.status}`);
  const data = await res.json();
  const out = {};
  for (const [t, p] of data.prices || []) out[dayKey(t)] = p;
  return out;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Fill missing USD values (crypto-to-crypto trades, Ledger rows without countervalue).
// Both legs of a trade get the same value, taken from whichever coin has a price.
export function fillValues(txs, prices, warn) {
  const pairs = new Map();
  for (const t of txs) if (t.pair) (pairs.get(t.pair) ?? pairs.set(t.pair, []).get(t.pair)).push(t);
  for (const legs of pairs.values()) {
    if (legs.every(l => l.usd !== null)) continue;
    let value = null;
    for (const l of legs) {
      const p = prices.price(l.asset, l.date);
      if (p !== null) { value = p * l.qty; break; }
    }
    for (const l of legs) l.usd = value;
  }
  for (const t of txs) {
    if (t.usd !== null && t.usd !== undefined) continue;
    const p = prices.price(t.asset, t.date);
    if (p === null) {
      if (t.kind !== 'send' && t.kind !== 'receive') warn(`No ${t.asset} price on ${dayKey(t.date)}; valued at $0.`);
      t.usd = 0;
    } else t.usd = p * t.qty;
  }
}
