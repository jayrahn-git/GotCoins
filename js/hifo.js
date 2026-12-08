// HIFO lot engine: highest cost per unit is disposed of first.
//
// Modes
//   pooled  HIFO picks from every lot you own, whatever wallet it sits in.
//   wallet  HIFO picks only from lots in the wallet the coins leave.
//   hybrid  pooled before `switchDate`, per wallet from then on (US rules from 1 Jan 2025).
//           On the switch date, remaining lots are allocated to wallets to match the
//           units each wallet holds (oldest lots first, wallets in alphabetical order).
//
// Lots always carry a wallet tag and move with transfers, so balances and lots agree.

export const UNMATCHED = 'Unmatched transfers';
const EPS = 1e-12;

export function runHIFO(txs, opts = {}) {
  const mode = opts.mode || 'hybrid';
  const switchDate = opts.switchDate ?? Date.UTC(2025, 0, 1);
  const warnings = [];
  const lots = {};          // asset -> [{ id, wallet, qty, unitCost, acquired, source }]
  const balances = {};      // wallet -> asset -> qty
  const disposals = [];
  const income = [];
  const snapshots = [];
  let lotSeq = 0;
  let realized = 0;
  let switched = mode !== 'hybrid';

  const bal = (w, a, d) => {
    balances[w] ??= {};
    balances[w][a] = (balances[w][a] || 0) + d;
    if (Math.abs(balances[w][a]) < 1e-10) balances[w][a] = 0;
  };
  const addLot = (asset, wallet, qty, cost, acquired, source) => {
    if (qty <= EPS) return;
    (lots[asset] ??= []).push({ id: `L${++lotSeq}`, wallet, qty, unitCost: cost / qty, acquired, source });
  };
  const perWallet = date => mode === 'wallet' || (mode === 'hybrid' && date >= switchDate);

  // Take `qty` of `asset` out of lots, highest unit cost first.
  function take(asset, wallet, qty, date, why) {
    const list = lots[asset] ??= [];
    const restrict = perWallet(date);
    const order = (a, b) => b.unitCost - a.unitCost || a.acquired - b.acquired;
    const tiers = restrict
      ? [list.filter(l => l.wallet === wallet).sort(order), list.filter(l => l.wallet === UNMATCHED).sort(order)]
      : [list.slice().sort(order)];
    const pieces = [];
    let need = qty;
    for (const tier of tiers) {
      for (const lot of tier) {
        if (need <= EPS) break;
        const q = Math.min(lot.qty, need);
        pieces.push({ lotId: lot.id, qty: q, cost: q * lot.unitCost, acquired: lot.acquired, unitCost: lot.unitCost, source: lot.source });
        lot.qty -= q;
        need -= q;
      }
    }
    lots[asset] = list.filter(l => l.qty > EPS);
    if (need > 1e-9) {
      warnings.push({ date, asset, wallet, message: `${why}: ${fmtQty(need)} ${asset} had no purchase record in ${restrict ? wallet : 'any wallet'}. Counted with $0 cost basis.` });
      pieces.push({ lotId: null, qty: need, cost: 0, acquired: date, unitCost: 0, source: 'missing' });
    }
    return pieces;
  }

  function dispose(t, qty, proceeds, kind) {
    const pieces = take(t.asset, t.wallet, qty, t.date, kind === 'fee' ? 'Network fee' : 'Sale');
    const cost = pieces.reduce((s, p) => s + p.cost, 0);
    let st = 0, lt = 0, stCost = 0, ltCost = 0;
    for (const p of pieces) {
      const share = qty > 0 ? p.qty / qty * proceeds : 0;
      if (isLongTerm(p.acquired, t.date)) { lt += share - p.cost; ltCost += p.cost; }
      else { st += share - p.cost; stCost += p.cost; }
    }
    const d = { id: t.id, date: t.date, asset: t.asset, wallet: t.wallet, qty, proceeds, cost,
      gain: proceeds - cost, shortTerm: st, longTerm: lt, kind, pieces, note: t.note || '' };
    disposals.push(d);
    realized += d.gain;
  }

  function allocateToWallets(date) {
    for (const asset of Object.keys(lots)) {
      const list = lots[asset].sort((a, b) => a.acquired - b.acquired);
      const pool = [];
      for (const l of list) pool.push({ ...l });
      const out = [];
      const wallets = Object.keys(balances).filter(w => (balances[w][asset] || 0) > EPS).sort();
      for (const w of wallets) {
        let need = balances[w][asset];
        while (need > EPS && pool.length) {
          const l = pool[0];
          const q = Math.min(l.qty, need);
          out.push({ ...l, id: `L${++lotSeq}`, wallet: w, qty: q });
          l.qty -= q; need -= q;
          if (l.qty <= EPS) pool.shift();
        }
        if (need > 1e-9) warnings.push({ date, asset, wallet: w, message: `On the switch to per-wallet tracking, ${fmtQty(need)} ${asset} in ${w} had no lots to assign.` });
      }
      for (const l of pool) if (l.qty > EPS) out.push({ ...l, id: `L${++lotSeq}`, wallet: UNMATCHED });
      lots[asset] = out;
    }
  }

  const byId = new Map(txs.map(t => [t.id, t]));

  for (const t of txs) {
    if (!switched && t.date >= switchDate) { allocateToWallets(switchDate); switched = true; }
    const usd = t.usd ?? 0;
    switch (t.kind) {
      case 'buy':
        addLot(t.asset, t.wallet, t.qty, usd, t.date, t.source);
        bal(t.wallet, t.asset, t.qty);
        break;
      case 'income':
        addLot(t.asset, t.wallet, t.qty, usd, t.date, 'income');
        income.push({ date: t.date, asset: t.asset, wallet: t.wallet, qty: t.qty, usd });
        bal(t.wallet, t.asset, t.qty);
        break;
      case 'sell':
        dispose(t, t.qty, usd, 'sell');
        bal(t.wallet, t.asset, -t.qty);
        break;
      case 'fee':
        dispose(t, t.qty, 0, 'fee');
        bal(t.wallet, t.asset, -t.qty);
        break;
      case 'send': {
        const recv = t.transferTo ? byId.get(t.transferTo) : null;
        const dest = recv ? recv.wallet : UNMATCHED;
        const moved = recv ? Math.min(recv.qty, t.qty) : t.qty;
        const pieces = take(t.asset, t.wallet, moved, t.date, 'Transfer');
        for (const p of pieces) addLot(t.asset, dest, p.qty, p.cost, p.acquired, p.source);
        if (t.qty - moved > 1e-12) dispose({ ...t, note: 'Transfer fee' }, t.qty - moved, 0, 'fee');
        bal(t.wallet, t.asset, -t.qty);
        if (!recv) bal(UNMATCHED, t.asset, t.qty);
        break;
      }
      case 'receive': {
        if (t.transferFrom) { bal(t.wallet, t.asset, t.qty); break; }
        // Unmatched receive: first reclaim coins from earlier unmatched sends,
        // otherwise it's new to you and starts a lot at its value on receipt.
        const pending = balances[UNMATCHED]?.[t.asset] || 0;
        const reclaim = Math.min(pending, t.qty);
        if (reclaim > EPS) {
          const pieces = take(t.asset, UNMATCHED, reclaim, t.date, 'Transfer');
          for (const p of pieces) addLot(t.asset, t.wallet, p.qty, p.cost, p.acquired, p.source);
          bal(UNMATCHED, t.asset, -reclaim);
        }
        const fresh = t.qty - reclaim;
        if (fresh > 1e-12) {
          const cost = t.qty > 0 ? usd * fresh / t.qty : 0;
          addLot(t.asset, t.wallet, fresh, cost, t.date, 'receive');
          warnings.push({ date: t.date, asset: t.asset, wallet: t.wallet,
            message: `Received ${fmtQty(fresh)} ${t.asset} with no matching send. Using its value on arrival ($${cost.toFixed(2)}) as cost basis.` });
        }
        bal(t.wallet, t.asset, t.qty);
        break;
      }
    }
    snapshots.push({ date: t.date, balances: cloneBalances(balances), openBasis: openBasis(lots), realized });
  }
  if (!switched && opts.asOf && opts.asOf >= switchDate) allocateToWallets(switchDate);

  return { lots, balances, disposals, income, snapshots, warnings, realized, mode };
}

export function isLongTerm(acquired, disposed) {
  const a = new Date(acquired);
  const oneYear = Date.UTC(a.getUTCFullYear() + 1, a.getUTCMonth(), a.getUTCDate(), a.getUTCHours(), a.getUTCMinutes(), a.getUTCSeconds());
  return disposed > oneYear;
}

function openBasis(lots) {
  const out = {};
  for (const [a, list] of Object.entries(lots)) {
    out[a] = list.reduce((s, l) => s + (l.wallet === UNMATCHED ? 0 : l.qty * l.unitCost), 0);
  }
  return out;
}

function cloneBalances(b) {
  const o = {};
  for (const [w, m] of Object.entries(b)) o[w] = { ...m };
  return o;
}

export const fmtQty = q => Number(q.toPrecision(8)).toString();

// Realized gains grouped by calendar year (UTC).
export function gainsByYear(disposals) {
  const years = {};
  for (const d of disposals) {
    const y = new Date(d.date).getUTCFullYear();
    const r = years[y] ??= { year: y, shortTerm: 0, longTerm: 0, proceeds: 0, cost: 0 };
    r.shortTerm += d.shortTerm; r.longTerm += d.longTerm; r.proceeds += d.proceeds; r.cost += d.cost;
  }
  return Object.values(years).sort((a, b) => a.year - b.year);
}
