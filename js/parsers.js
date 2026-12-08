// Parsers turn each exchange/wallet export into a common transaction list.
//
// Common transaction:
//   { id, date (ms UTC), source, wallet, kind, asset, qty, usd, feeUsd, hash, note, group }
// kind:
//   buy     acquire `qty` for `usd` total cost (fees included)
//   sell    dispose `qty` for `usd` net proceeds (fees already deducted)
//   income  reward/interest/airdrop: acquire at fair value `usd`
//   send    coins leave `wallet` (paired with a receive when it's your own wallet)
//   receive coins arrive in `wallet`
//   fee     coins spent on a network fee
// usd may be null when an export has no USD value (crypto-to-crypto); prices fill it later.

import { parseCSV, toRecords, num } from './csv.js';

export const FIAT = new Set(['USD']);
export const STABLES = new Set(['USDC', 'USDT', 'GUSD', 'PAX', 'USDP', 'BUSD', 'DAI', 'PYUSD']);
const upper = s => String(s || '').trim().toUpperCase();
const isUsdLike = a => FIAT.has(a) || STABLES.has(a);

let seq = 0;
const nextId = prefix => `${prefix}-${++seq}`;

// Build a crypto-to-crypto or fiat trade from its two legs.
function tradeLegs(base, give, giveQty, get, getQty, feeUsd = 0) {
  const out = [];
  base = { ...base, pair: nextId('pair') };
  let usd = null;
  if (isUsdLike(give)) usd = giveQty;
  else if (isUsdLike(get)) usd = getQty;
  if (!FIAT.has(give) && giveQty > 0) {
    out.push({ ...base, id: nextId(base.source), kind: 'sell', asset: give, qty: giveQty,
      usd: usd === null ? null : Math.max(0, usd - feeUsd), feeUsd });
  }
  if (!FIAT.has(get) && getQty > 0) {
    out.push({ ...base, id: nextId(base.source), kind: 'buy', asset: get, qty: getQty,
      usd: usd === null ? null : usd + (FIAT.has(give) ? feeUsd : 0),
      feeUsd: FIAT.has(give) ? feeUsd : 0 });
  }
  return out;
}

// ---------- Coinbase transaction history ----------
const CB_TX_HEADERS = ['Timestamp', 'Transaction Type', 'Asset', 'Quantity Transacted'];
const CB_INCOME = /reward|staking income|interest|earn|airdrop|income|inflation/i;

function coinbaseTransactions(records, ctx) {
  const out = [];
  for (const r of records) {
    const type = r['transaction type'];
    const asset = upper(r['asset']);
    const qty = Math.abs(num(r['quantity transacted']));
    const date = Date.parse(r['timestamp']);
    if (!type || !asset || !Number.isFinite(date)) continue;
    const spotCcy = upper(r['spot price currency'] || r['price currency'] || 'USD');
    const spot = num(r['spot price at transaction'] || r['price at transaction']);
    const subtotal = Math.abs(num(r['subtotal']));
    const total = Math.abs(num(r['total (inclusive of fees and/or spread)'] || r['total (inclusive of fees)']));
    const fees = Math.abs(num(r['fees and/or spread'] || r['fees']));
    const usdOk = spotCcy === 'USD';
    const base = { date, source: 'coinbase', wallet: ctx.wallet || 'Coinbase', hash: null,
      note: r['notes'] || '', group: r['id'] || null, cbType: type };
    const t = type.toLowerCase();

    if (FIAT.has(asset)) continue; // fiat deposits/withdrawals
    if (t === 'buy' || t === 'advanced trade buy' || t === 'advance trade buy') {
      out.push({ ...base, id: nextId('coinbase'), kind: 'buy', asset, qty,
        usd: usdOk ? (total || subtotal + fees || qty * spot) : null, feeUsd: usdOk ? fees : 0 });
    } else if (t === 'sell' || t === 'advanced trade sell' || t === 'advance trade sell') {
      out.push({ ...base, id: nextId('coinbase'), kind: 'sell', asset, qty,
        usd: usdOk ? (total || subtotal - fees || qty * spot) : null, feeUsd: usdOk ? fees : 0 });
    } else if (t === 'convert') {
      const m = (r['notes'] || '').match(/converted\s+([\d.,]+)\s+(\S+)\s+to\s+([\d.,]+)\s+(\S+)/i);
      if (m) {
        const proceeds = usdOk ? (subtotal || qty * spot) : null;
        const pair = nextId('pair');
        out.push({ ...base, pair, id: nextId('coinbase'), kind: 'sell', asset: upper(m[2]), qty: num(m[1]), usd: proceeds, feeUsd: fees });
        out.push({ ...base, pair, id: nextId('coinbase'), kind: 'buy', asset: upper(m[4]), qty: num(m[3]), usd: proceeds, feeUsd: 0 });
      } else ctx.warn(`Coinbase Convert row on ${r['timestamp']} has notes I can't read: "${r['notes']}"`);
    } else if (t === 'send' || t === 'withdrawal') {
      out.push({ ...base, id: nextId('coinbase'), kind: 'send', asset, qty, usd: usdOk ? qty * spot : null, feeUsd: fees });
    } else if (t === 'receive') {
      out.push({ ...base, id: nextId('coinbase'), kind: 'receive', asset, qty, usd: usdOk ? qty * spot : null, feeUsd: 0 });
    } else if (CB_INCOME.test(t)) {
      out.push({ ...base, id: nextId('coinbase'), kind: 'income', asset, qty, usd: usdOk ? (subtotal || qty * spot) : null, feeUsd: 0 });
    } else if (/pro |exchange |staking transfer|unstaking transfer|retail/i.test(t)) {
      // Moves between Coinbase sub-accounts: same wallet, no effect.
    } else {
      ctx.warn(`Skipped Coinbase row type "${type}" (${asset}) on ${r['timestamp']}`);
    }
  }
  return out;
}

// ---------- Coinbase order history (Advanced Trade / Pro fills) ----------
const CB_FILLS_HEADERS = ['trade id', 'product', 'side', 'created at', 'size'];

function coinbaseFills(records, ctx) {
  const out = [];
  for (const r of records) {
    const [baseAsset, quote] = (r['product'] || '').split('-').map(upper);
    const date = Date.parse(r['created at']);
    if (!baseAsset || !quote || !Number.isFinite(date)) continue;
    const size = Math.abs(num(r['size']));
    const total = Math.abs(num(r['total']));
    const side = upper(r['side']);
    const base = { date, source: 'coinbase-fills', wallet: ctx.wallet || 'Coinbase', hash: null,
      note: `${side} ${r['product']} @ ${r['price']}`, group: r['trade id'] };
    // total = price*size +/- fee, in the quote currency.
    // total already includes the fee, so no separate fee adjustment.
    if (side === 'BUY') out.push(...tradeLegs(base, quote, total, baseAsset, size, 0));
    else if (side === 'SELL') out.push(...tradeLegs(base, baseAsset, size, quote, total, 0));
  }
  return out;
}

// ---------- Coinbase deposits / withdrawals (cross-check only) ----------
const CB_DW_HEADERS = ['Date', 'Asset', 'Quantity', 'Amount', 'Status'];
const TZ = { PST: -8, PDT: -7, MST: -7, MDT: -6, CST: -6, CDT: -5, EST: -5, EDT: -4, UTC: 0, GMT: 0 };

export function parseCoinbaseDate(s) {
  const m = String(s).replace(/ /g, ' ')
    .match(/(\w{3}) (\d{1,2}), (\d{4}) - (\d{1,2}):(\d{2}):(\d{2}) (am|pm)\s*(\w+)?/i);
  if (!m) return Date.parse(s);
  const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
  let h = Number(m[4]) % 12 + (m[7].toLowerCase() === 'pm' ? 12 : 0);
  const off = TZ[upper(m[8])] ?? 0;
  return Date.UTC(Number(m[3]), months.indexOf(m[1].toLowerCase()), Number(m[2]), h - off, Number(m[5]), Number(m[6]));
}

function coinbaseDepositsWithdrawals(records, ctx) {
  const dir = /withdraw/i.test(ctx.fileName) ? 'out' : 'in';
  return records.filter(r => upper(r['status']) === 'COMPLETED').map(r => ({
    date: parseCoinbaseDate(r['date']), asset: upper(r['asset']), qty: Math.abs(num(r['quantity'])),
    usd: num(r['amount']), dir, wallet: ctx.wallet || 'Coinbase',
  }));
}

// ---------- Ledger Live operations ----------
const LEDGER_HEADERS = ['Operation Date', 'Currency Ticker', 'Operation Type', 'Operation Amount'];

function ledger(records, ctx) {
  const out = [];
  for (const r of records) {
    if (r['status'] && !/confirmed/i.test(r['status'])) continue;
    const date = Date.parse(r['operation date']);
    const asset = upper(r['currency ticker']);
    const type = upper(r['operation type']);
    const amount = Math.abs(num(r['operation amount']));
    const fee = Math.abs(num(r['operation fees']));
    const cv = num(r['countervalue at operation date']);
    const cvUsd = upper(r['countervalue ticker'] || 'USD') === 'USD';
    const unit = amount > 0 && cvUsd ? cv / amount : null;
    const account = r['account name'] || 'Ledger';
    const wallet = (ctx.walletMap && ctx.walletMap[account]) || `Ledger: ${account}`;
    const base = { date, source: 'ledger', wallet, hash: r['operation hash'] || null, note: type, group: null };
    if (!Number.isFinite(date) || !asset) continue;
    // Ledger reports OUT amount as the total balance change (amount sent + network fee).
    if (type === 'OUT') {
      const sent = ctx.ledgerOutIncludesFee === false ? amount : Math.max(0, amount - fee);
      if (sent > 0) out.push({ ...base, id: nextId('ledger'), kind: 'send', asset, qty: sent, usd: unit !== null ? unit * sent : null, feeUsd: 0 });
      if (fee > 0) out.push({ ...base, id: nextId('ledger'), kind: 'fee', asset, qty: fee, usd: unit !== null ? unit * fee : null, feeUsd: 0 });
    } else if (type === 'IN') {
      out.push({ ...base, id: nextId('ledger'), kind: 'receive', asset, qty: amount, usd: cvUsd ? cv : null, feeUsd: 0 });
    } else if (/REWARD/.test(type)) {
      out.push({ ...base, id: nextId('ledger'), kind: 'income', asset, qty: amount, usd: cvUsd ? cv : null, feeUsd: 0 });
    } else if (fee > 0) {
      // FEES, DELEGATE, UNDELEGATE, OPT_IN, approvals: only the fee leaves the wallet.
      out.push({ ...base, id: nextId('ledger'), kind: 'fee', asset, qty: fee, usd: null, feeUsd: 0 });
    }
  }
  return out;
}

// ---------- BlockFi trading history ----------
const BLOCKFI_HEADERS = ['Trade ID', 'Buy Quantity', 'Buy Currency', 'Sold Quantity', 'Sold Currency'];

function blockfi(records, ctx) {
  const out = [];
  for (const r of records) {
    const date = Date.parse(r['date'].includes('T') ? r['date'] : r['date'].replace(' ', 'T') + 'Z');
    if (!Number.isFinite(date)) continue;
    const base = { date, source: 'blockfi', wallet: ctx.wallet || 'BlockFi', hash: null,
      note: `${r['type'] || 'Trade'} ${r['frequency'] || ''}`.trim(), group: r['trade id'] };
    out.push(...tradeLegs(base, upper(r['sold currency']), Math.abs(num(r['sold quantity'])),
      upper(r['buy currency']), Math.abs(num(r['buy quantity']))));
  }
  return out;
}

// ---------- CoinTracker import format (used for Voyager) ----------
const COINTRACKER_HEADERS = ['Date', 'Received Quantity', 'Received Currency', 'Sent Quantity', 'Sent Currency'];

function parseUSDate(s) {
  const m = String(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return Date.parse(s);
  return Date.UTC(+m[3], +m[1] - 1, +m[2], +(m[4] || 12), +(m[5] || 0), +(m[6] || 0));
}

function cointracker(records, ctx) {
  const out = [];
  records.forEach((r, i) => {
    const date = parseUSDate(r['date']) + i; // keep file order within a day
    const recvQ = Math.abs(num(r['received quantity'])), recvC = upper(r['received currency']);
    const sentQ = Math.abs(num(r['sent quantity'])), sentC = upper(r['sent currency']);
    const feeQ = Math.abs(num(r['fee amount'])), feeC = upper(r['fee currency']);
    const tag = (r['tag'] || '').toLowerCase();
    const base = { date, source: ctx.source || 'cointracker', wallet: ctx.wallet || 'Voyager', hash: null, note: r['tag'] || '', group: null };
    if (recvQ && sentQ) {
      out.push(...tradeLegs(base, sentC, sentQ, recvC, recvQ, isUsdLike(feeC) ? feeQ : 0));
    } else if (recvQ && !FIAT.has(recvC)) {
      const kind = /reward|interest|airdrop|income|staking|mining|fork|payment/.test(tag) ? 'income' : 'receive';
      out.push({ ...base, id: nextId(base.source), kind, asset: recvC, qty: recvQ, usd: isUsdLike(recvC) ? recvQ : null, feeUsd: 0 });
    } else if (sentQ && !FIAT.has(sentC)) {
      const kind = /gift|donation|lost|payment|spend/.test(tag) ? 'sell' : 'send';
      out.push({ ...base, id: nextId(base.source), kind, asset: sentC, qty: sentQ,
        usd: kind === 'sell' ? 0 : (isUsdLike(sentC) ? sentQ : null), feeUsd: 0 });
    }
    if (feeQ && !FIAT.has(feeC) && !(recvQ && sentQ && isUsdLike(feeC))) {
      out.push({ ...base, id: nextId(base.source), kind: 'fee', asset: feeC, qty: feeQ, usd: null, feeUsd: 0 });
    }
  });
  return out;
}

// ---------- Format detection ----------
export const FORMATS = [
  { name: 'Coinbase transaction history', headers: CB_TX_HEADERS, parse: coinbaseTransactions },
  { name: 'Coinbase order history', headers: CB_FILLS_HEADERS, parse: coinbaseFills },
  { name: 'Ledger Live operations', headers: LEDGER_HEADERS, parse: ledger },
  { name: 'BlockFi trading history', headers: BLOCKFI_HEADERS, parse: blockfi },
  { name: 'CoinTracker format', headers: COINTRACKER_HEADERS, parse: cointracker },
  { name: 'Coinbase deposits/withdrawals', headers: CB_DW_HEADERS, parse: coinbaseDepositsWithdrawals, crossCheck: true },
];

// Parse one file's text. ctx: { fileName, wallet?, walletMap?, warn() }
export function parseFile(text, ctx) {
  const rows = parseCSV(text);
  for (const f of FORMATS) {
    const records = toRecords(rows, f.headers);
    if (records) {
      const lower = (ctx.fileName || '').toLowerCase();
      const c = { ...ctx };
      if (f.parse === cointracker && !c.wallet) {
        c.wallet = lower.includes('voyager') ? 'Voyager' : 'CoinTracker import';
        c.source = lower.includes('voyager') ? 'voyager' : 'cointracker';
      }
      const result = f.parse(records, c);
      return { format: f.name, crossCheck: !!f.crossCheck, rows: result };
    }
  }
  return { format: null, crossCheck: false, rows: [] };
}

// Coinbase order history and transaction history overlap for Advanced Trade fills.
// When transaction history already has Advanced Trade rows, order history is skipped.
export function combine(parsed, warn) {
  const hasAdvanced = parsed.some(p => p.format === 'Coinbase transaction history'
    && p.rows.some(t => /advance/i.test(t.cbType || '')));
  const txs = [];
  const checks = [];
  const seen = new Set();
  for (const p of parsed) {
    if (p.crossCheck) { checks.push(...p.rows); continue; }
    if (p.format === 'Coinbase order history' && hasAdvanced) {
      warn('Skipped Coinbase order history: transaction history already includes Advanced Trade rows.');
      continue;
    }
    for (const t of p.rows) {
      // Drop exact duplicates from overlapping exports.
      const key = [t.source, t.group || t.hash || '', t.kind, t.asset, t.qty.toFixed(10), t.date].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      txs.push(t);
    }
  }
  txs.sort((a, b) => a.date - b.date || kindOrder(a.kind) - kindOrder(b.kind));
  return { txs, checks };
}

// Within the same timestamp, acquisitions come before disposals.
const kindOrder = k => ({ buy: 0, income: 0, receive: 1, send: 2, fee: 3, sell: 4 }[k] ?? 5);
