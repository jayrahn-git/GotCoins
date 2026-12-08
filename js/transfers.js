// Pair sends with receives between your own wallets so they are treated as
// transfers (lots keep their basis) instead of sales.

const HOUR = 3600e3;
const DAY = 24 * HOUR;

export const TRANSFER_RULES = {
  before: 1 * HOUR,      // receive may be stamped up to 1h before the send (clock skew)
  after: 3 * DAY,        // and arrive up to 3 days after it
  minRatio: 0.97,        // receive qty >= 97% of sent (network fee taken from amount)
  maxRatio: 1.0001,      // and never more than was sent
};

export function matchTransfers(txs, rules = TRANSFER_RULES) {
  const sends = txs.filter(t => t.kind === 'send');
  const receives = txs.filter(t => t.kind === 'receive');
  const used = new Set();

  // 1. Same on-chain hash in two different wallets.
  const byHash = new Map();
  for (const r of receives) if (r.hash) byHash.set(`${r.asset}|${r.hash}`, r);
  for (const s of sends) {
    if (!s.hash) continue;
    const r = byHash.get(`${s.asset}|${s.hash}`);
    if (r && r.wallet !== s.wallet && !used.has(r.id)) link(s, r, used);
  }

  // 2. Same coin, similar amount, close in time: closest in time wins.
  for (const s of sends) {
    if (s.transferTo) continue;
    let best = null;
    for (const r of receives) {
      if (used.has(r.id) || r.asset !== s.asset || r.wallet === s.wallet) continue;
      const dt = r.date - s.date;
      if (dt < -rules.before || dt > rules.after) continue;
      const ratio = r.qty / s.qty;
      if (ratio < rules.minRatio || ratio > rules.maxRatio) continue;
      if (!best || Math.abs(dt) < Math.abs(best.date - s.date)) best = r;
    }
    if (best) link(s, best, used);
  }

  return {
    pairs: sends.filter(s => s.transferTo).length,
    unmatchedSends: sends.filter(s => !s.transferTo),
    unmatchedReceives: receives.filter(r => !r.transferFrom),
  };
}

function link(s, r, used) {
  s.transferTo = r.id;
  r.transferFrom = s.id;
  s.transferWallet = r.wallet;
  r.transferWallet = s.wallet;
  s.receivedQty = r.qty;
  used.add(r.id);
}
