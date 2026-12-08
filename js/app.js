import { parseFile, combine, STABLES } from './parsers.js';
import { parseCSV, toRecords, num } from './csv.js';
import { matchTransfers } from './transfers.js';
import { runHIFO, gainsByYear, UNMATCHED, fmtQty } from './hifo.js';
import { PriceBook, fillValues, dayKey } from './prices.js';
import { loadConfig, saveConfig, clearConfig, fetchDataFiles } from './github.js';

const $ = s => document.querySelector(s);
const DAY = 86400e3;
const usd = (v, d = 0) => (v < 0 ? '−' : '') + '$' + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const usd2 = v => usd(v, 2);
const pct = v => (v >= 0 ? '+' : '−') + Math.abs(v * 100).toFixed(1) + '%';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sign = v => v > 0.005 ? 'pos' : v < -0.005 ? 'neg' : '';

const state = { files: [], parsed: null, prices: new PriceBook(), mode: localStorage.getItem('gotcoins.mode') || 'hybrid', charts: {} };

// ---------------- Loading ----------------

function status(msg, kind = '') {
  const el = $('#status');
  el.textContent = msg || '';
  el.className = `status ${kind}`;
}

async function xlsxToCsv(buffer) {
  if (!window.XLSX) {
    await new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';
      s.onload = res; s.onerror = () => rej(new Error('Could not load the Excel reader.'));
      document.head.appendChild(s);
    });
  }
  const wb = window.XLSX.read(buffer, { type: 'array', cellDates: true });
  return window.XLSX.utils.sheet_to_csv(wb.Sheets[wb.SheetNames[0]], { dateNF: 'yyyy-mm-dd"T"hh:mm:ss"Z"' });
}

async function ingest(files) {
  const warnings = [];
  const warn = m => warnings.push({ message: m });
  let config = { files: {}, ledgerAccounts: {} };
  const cfgFile = files.find(f => /(^|\/)wallets\.json$/i.test(f.path));
  if (cfgFile) {
    try { config = { ...config, ...JSON.parse(cfgFile.text) }; } catch { warn('wallets.json is not valid JSON; ignored.'); }
  }
  const parsed = [];
  const fileReport = [];
  for (const f of files) {
    if (/\.json$/i.test(f.path)) continue;
    const text = f.buffer ? await xlsxToCsv(f.buffer) : f.text;
    if (/(^|\/)prices\.csv$/i.test(f.path)) {
      const recs = toRecords(parseCSV(text), ['date', 'asset', 'usd']) || [];
      state.prices.addManual(recs.map(r => ({ day: dayKey(Date.parse(r.date)), asset: r.asset.toUpperCase(), usd: num(r.usd) })));
      fileReport.push({ path: f.path, format: 'Manual prices', rows: recs.length });
      continue;
    }
    const p = parseFile(text, { fileName: f.path, wallet: config.files[f.path], walletMap: config.ledgerAccounts, warn });
    fileReport.push({ path: f.path, format: p.format || 'Not recognised', rows: p.rows.length });
    if (!p.format) warn(`${f.path}: column headers didn't match any known export, so it was skipped.`);
    parsed.push(p);
  }
  const { txs, checks } = combine(parsed, warn);
  const transfers = matchTransfers(txs);
  const assets = [...new Set(txs.map(t => t.asset))];
  const first = txs.length ? txs[0].date : Date.now();
  await state.prices.load(assets, first, m => status(m));
  for (const e of state.prices.errors) warn(e);
  fillValues(txs, state.prices, warn);
  state.parsed = { txs, checks, transfers, warnings, fileReport, assets };
  compute();
}

function compute() {
  const p = state.parsed;
  if (!p) return;
  const result = runHIFO(p.txs, { mode: state.mode, asOf: Date.now() });
  state.result = result;
  render();
}

// ---------------- View model ----------------

function holdings(result) {
  const rows = {};
  for (const [wallet, m] of Object.entries(result.balances)) {
    if (wallet === UNMATCHED) continue;
    for (const [asset, qty] of Object.entries(m)) {
      if (Math.abs(qty) < 1e-9) continue;
      const r = rows[asset] ??= { asset, qty: 0, wallets: {}, basis: 0 };
      r.qty += qty;
      r.wallets[wallet] = qty;
    }
  }
  for (const [asset, list] of Object.entries(result.lots)) {
    const b = list.filter(l => l.wallet !== UNMATCHED).reduce((s, l) => s + l.qty * l.unitCost, 0);
    if (rows[asset]) rows[asset].basis = b;
  }
  for (const r of Object.values(rows)) {
    r.price = state.prices.latest(r.asset);
    r.value = r.price === null ? 0 : r.price * r.qty;
    r.unrealized = r.value - r.basis;
  }
  return Object.values(rows).sort((a, b) => b.value - a.value);
}

// Assets get a fixed color by alphabetical order across all your data.
const PALETTE_VARS = ['--series-1', '--series-2', '--series-3', '--series-4', '--series-5', '--series-6', '--series-7', '--series-8'];
function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
function colorMap(names) {
  const m = {};
  [...names].sort().forEach((n, i) => { m[n] = i < 7 ? cssVar(PALETTE_VARS[i]) : cssVar('--series-8'); });
  return m;
}

function dailySeries(result, txs) {
  if (!txs.length) return null;
  const start = Date.UTC(...ymd(txs[0].date));
  const end = Date.UTC(...ymd(Date.now()));
  const snaps = result.snapshots;
  const labels = [], byAsset = {}, basis = [], realized = [];
  const assets = [...new Set(txs.map(t => t.asset))];
  assets.forEach(a => { byAsset[a] = []; });
  let i = -1;
  for (let d = start; d <= end; d += DAY) {
    while (i + 1 < snaps.length && snaps[i + 1].date < d + DAY) i++;
    const s = snaps[i];
    labels.push(dayKey(d));
    let b = 0;
    for (const a of assets) {
      let q = 0;
      if (s) for (const [w, m] of Object.entries(s.balances)) if (w !== UNMATCHED) q += m[a] || 0;
      const p = state.prices.price(a, d);
      byAsset[a].push(p === null ? 0 : Math.max(0, q) * p);
      if (s) b += s.openBasis[a] || 0;
    }
    basis.push(b);
    realized.push(s ? s.realized : 0);
  }
  return { labels, byAsset, basis, realized };
}
const ymd = ms => { const d = new Date(ms); return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]; };

// ---------------- Rendering ----------------

function render() {
  const { txs, warnings, fileReport, transfers } = state.parsed;
  const r = state.result;
  $('#empty').hidden = true;
  $('#dashboard').hidden = false;

  const hold = holdings(r);
  const value = hold.reduce((s, h) => s + h.value, 0);
  const basis = hold.reduce((s, h) => s + h.basis, 0);
  const unrealized = value - basis;
  const realized = r.realized;
  const income = r.income.reduce((s, i) => s + i.usd, 0);
  const total = realized + unrealized;
  const years = gainsByYear(r.disposals);
  const assetsAll = [...new Set(txs.map(t => t.asset))];
  const colors = colorMap(assetsAll);

  $('#tiles').innerHTML = [
    tile('Portfolio value', usd(value), `${hold.length} coins`),
    tile('Cost basis held', usd(basis), 'what your current coins cost'),
    tile('Unrealized gain/loss', usd(unrealized), basis ? pct(unrealized / basis) : '', sign(unrealized)),
    tile('Realized gain/loss', usd(realized), `${r.disposals.filter(d => d.kind === 'sell').length} sales`, sign(realized)),
    tile('Total gain/loss', usd(total), 'realized + unrealized', sign(total)),
    tile('Rewards income', usd(income), 'staking, interest, airdrops'),
  ].join('');

  const series = dailySeries(r, txs);
  drawValueChart(series, colors);
  drawHoldingsChart(hold);
  drawYearsChart(years);
  fillCoinSelect(assetsAll.filter(a => !STABLES.has(a)));
  drawActivityChart(colors);

  $('#holdings-table').innerHTML = table(
    ['Coin', 'Units', 'Where', 'Price', 'Value', 'Cost basis', 'Unrealized'],
    hold.map(h => [h.asset, fmtQty(h.qty),
      Object.entries(h.wallets).map(([w, q]) => `${esc(w)}: ${fmtQty(q)}`).join('<br>'),
      h.price === null ? '—' : usd2(h.price), usd(h.value), usd(h.basis), `<span class="${sign(h.unrealized)}">${usd(h.unrealized)}</span>`]),
    [false, false, true]);

  $('#years-table').innerHTML = table(
    ['Year', 'Proceeds', 'Cost basis', 'Short-term', 'Long-term', 'Total realized', 'Rewards income'],
    years.map(y => {
      const inc = r.income.filter(i => new Date(i.date).getUTCFullYear() === y.year).reduce((s, i) => s + i.usd, 0);
      const t = y.shortTerm + y.longTerm;
      return [y.year, usd(y.proceeds), usd(y.cost), `<span class="${sign(y.shortTerm)}">${usd(y.shortTerm)}</span>`,
        `<span class="${sign(y.longTerm)}">${usd(y.longTerm)}</span>`, `<span class="${sign(t)}">${usd(t)}</span>`, usd(inc)];
    }));

  renderDisposals();
  renderTransactions();

  const recon = [];
  for (const [w, m] of Object.entries(r.balances).sort()) {
    for (const [a, q] of Object.entries(m).sort()) if (Math.abs(q) > 1e-9) recon.push([esc(w), a, fmtQty(q)]);
  }
  $('#recon-table').innerHTML = table(['Wallet', 'Coin', 'Units (computed)'], recon);

  const allWarn = [...warnings, ...r.warnings];
  const unmatched = transfers.unmatchedSends.map(s => ({ date: s.date,
    message: `Send of ${fmtQty(s.qty)} ${s.asset} from ${s.wallet} has no matching receive. If it went to a wallet you own, add that wallet's export; if it was a sale or payment, add it as one.` }));
  const list = [...unmatched, ...allWarn];
  $('#warn-count').textContent = list.length;
  $('#warnings').innerHTML = list.length
    ? list.map(w => `<li>${w.date ? `<span class="muted">${dayKey(w.date)}</span> ` : ''}${esc(w.message)}</li>`).join('')
    : '<li>No issues found.</li>';
  $('#files-table').innerHTML = table(['File', 'Recognised as', 'Rows'], fileReport.map(f => [esc(f.path), esc(f.format), f.rows]));
  $('#transfer-summary').textContent = `${transfers.pairs} transfers matched between your wallets, ${transfers.unmatchedSends.length} sends and ${transfers.unmatchedReceives.length} receives unmatched.`;
  status(`Loaded ${txs.length} transactions. HIFO mode: ${modeLabel(state.mode)}.`, 'ok');
}

const modeLabel = m => ({ hybrid: 'pooled before 2025, per wallet after', pooled: 'pooled across wallets', wallet: 'per wallet' }[m]);
const tile = (label, value, sub, cls = '') =>
  `<div class="tile"><div class="tile-label">${label}</div><div class="tile-value ${cls}">${value}</div><div class="tile-sub">${sub}</div></div>`;

function table(headers, rows, leftCols = []) {
  if (!rows.length) return '<p class="muted">Nothing yet.</p>';
  const align = i => (i === 0 || leftCols[i] ? '' : ' class="num"');
  return `<table><thead><tr>${headers.map((h, i) => `<th${align(i)}>${h}</th>`).join('')}</tr></thead><tbody>` +
    rows.map(r => `<tr>${r.map((c, i) => `<td${align(i)}>${c}</td>`).join('')}</tr>`).join('') + '</tbody></table>';
}

function renderDisposals() {
  const coin = $('#disp-coin').value;
  const list = state.result.disposals.filter(d => !coin || d.asset === coin).slice().reverse();
  $('#disp-table').innerHTML = table(
    ['Date', 'Coin', 'Wallet', 'Units', 'Proceeds', 'Cost basis', 'Gain/loss', 'Term', 'Lots used'],
    list.slice(0, 500).map(d => [dayKey(d.date), d.asset, esc(d.wallet) + (d.kind === 'fee' ? ' <span class="muted">(fee)</span>' : ''),
      fmtQty(d.qty), usd2(d.proceeds), usd2(d.cost), `<span class="${sign(d.gain)}">${usd2(d.gain)}</span>`,
      d.longTerm && d.shortTerm ? 'mixed' : (Math.abs(d.longTerm) > 0 ? 'long' : 'short'),
      `<details><summary>${d.pieces.length}</summary>${d.pieces.map(p =>
        `${fmtQty(p.qty)} bought ${dayKey(p.acquired)} @ ${usd2(p.unitCost)}${p.source === 'missing' ? ' (no record)' : ''}`).join('<br>')}</details>`]),
    [false, false, true, false, false, false, false, true, true]);
  const opts = ['', ...new Set(state.result.disposals.map(d => d.asset))];
  syncSelect($('#disp-coin'), opts, 'All coins');
}

function renderTransactions() {
  const coin = $('#tx-coin').value;
  const list = state.parsed.txs.filter(t => !coin || t.asset === coin).slice().reverse();
  $('#tx-table').innerHTML = table(['Date', 'Type', 'Coin', 'Units', 'USD', 'Wallet', 'Note'],
    list.slice(0, 1000).map(t => [dayKey(t.date), t.kind + (t.transferTo || t.transferFrom ? ` <span class="muted">↔ ${esc(t.transferWallet)}</span>` : ''),
      t.asset, fmtQty(t.qty), usd2(t.usd || 0), esc(t.wallet), esc(t.note)]),
    [false, true, false, false, false, true, true]);
  syncSelect($('#tx-coin'), ['', ...new Set(state.parsed.txs.map(t => t.asset))], 'All coins');
}

function syncSelect(sel, values, allLabel) {
  const cur = sel.value;
  const html = values.map(v => `<option value="${esc(v)}">${v ? esc(v) : allLabel}</option>`).join('');
  if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; sel.value = cur; }
}

function fillCoinSelect(coins) {
  const sel = $('#activity-coin');
  const cur = sel.value;
  syncSelect(sel, coins, '');
  if (!coins.includes(cur) && coins.length) sel.value = coins[0];
}

// ---------------- Charts ----------------

function baseOptions() {
  const text = cssVar('--text-secondary'), grid = cssVar('--grid');
  return {
    responsive: true, maintainAspectRatio: false, animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { position: 'top', align: 'start', labels: { color: text, boxWidth: 12, boxHeight: 12, usePointStyle: true } },
      tooltip: { callbacks: { label: c => `${c.dataset.label}: ${usd(c.parsed.y ?? c.parsed.x)}` } },
    },
    scales: {
      x: { ticks: { color: text, maxTicksLimit: 8, maxRotation: 0 }, grid: { display: false }, border: { color: grid } },
      y: { ticks: { color: text, callback: v => usd(v) }, grid: { color: grid }, border: { display: false } },
    },
  };
}

function chart(id, config) {
  state.charts[id]?.destroy();
  state.charts[id] = new window.Chart($(id), config);
}

function drawValueChart(s, colors) {
  if (!s) return;
  // Up to 7 coins by current value, rest folded into "Other".
  const ranked = Object.keys(s.byAsset).sort((a, b) => s.byAsset[b].at(-1) - s.byAsset[a].at(-1) || Math.max(...s.byAsset[b]) - Math.max(...s.byAsset[a]));
  const shown = ranked.slice(0, 7), rest = ranked.slice(7);
  const datasets = shown.map(a => ({ label: a, data: s.byAsset[a], fill: true, stack: 'v', borderColor: colors[a],
    backgroundColor: colors[a] + 'cc', borderWidth: 1, pointRadius: 0 }));
  if (rest.length) datasets.push({ label: 'Other', data: s.labels.map((_, i) => rest.reduce((t, a) => t + s.byAsset[a][i], 0)),
    fill: true, stack: 'v', borderColor: cssVar('--series-8'), backgroundColor: cssVar('--series-8') + 'cc', borderWidth: 1, pointRadius: 0 });
  datasets.push({ label: 'Cost basis held', data: s.basis, stack: 'b', fill: false, order: -1, borderColor: cssVar('--text-primary'),
    borderDash: [5, 4], borderWidth: 2, pointRadius: 0 });
  const o = baseOptions();
  o.scales.y.stacked = true;
  chart('#value-chart', { type: 'line', data: { labels: s.labels, datasets }, options: o });
}

function drawHoldingsChart(hold) {
  const wallets = [...new Set(hold.flatMap(h => Object.keys(h.wallets)))].sort();
  const wc = colorMap(wallets);
  const rows = hold.filter(h => h.value > 0.5);
  const datasets = wallets.map(w => ({ label: w, backgroundColor: wc[w], borderColor: cssVar('--surface-1'), borderWidth: 2, borderRadius: 4,
    data: rows.map(h => (h.wallets[w] || 0) * (h.price || 0)) }));
  const o = baseOptions();
  o.indexAxis = 'y';
  o.interaction = { mode: 'nearest', intersect: true };
  o.plugins.tooltip.callbacks.label = c => `${c.dataset.label}: ${usd(c.parsed.x)} (${fmtQty((rows[c.dataIndex].wallets[c.dataset.label] || 0))} ${rows[c.dataIndex].asset})`;
  o.scales = { x: { stacked: true, ticks: { color: cssVar('--text-secondary'), callback: v => usd(v) }, grid: { color: cssVar('--grid') } },
    y: { stacked: true, ticks: { color: cssVar('--text-primary') }, grid: { display: false } } };
  $('#holdings-chart').parentElement.style.height = `${Math.max(160, rows.length * 44 + 70)}px`;
  chart('#holdings-chart', { type: 'bar', data: { labels: rows.map(h => h.asset), datasets }, options: o });
}

function drawYearsChart(years) {
  const o = baseOptions();
  o.interaction = { mode: 'index', intersect: false };
  chart('#years-chart', { type: 'bar', data: { labels: years.map(y => y.year), datasets: [
    { label: 'Short-term realized', data: years.map(y => y.shortTerm), backgroundColor: cssVar('--series-1'), borderRadius: 4 },
    { label: 'Long-term realized', data: years.map(y => y.longTerm), backgroundColor: cssVar('--series-2'), borderRadius: 4 },
  ] }, options: o });
}

function drawActivityChart(colors) {
  const coin = $('#activity-coin').value;
  if (!coin || !state.parsed) return;
  const txs = state.parsed.txs.filter(t => t.asset === coin);
  if (!txs.length) return;
  const labels = [];
  const prices = [];
  for (let d = Date.UTC(...ymd(txs[0].date)); d <= Date.now(); d += DAY) { labels.push(dayKey(d)); prices.push(state.prices.price(coin, d)); }
  const pt = (t) => ({ x: dayKey(t.date), y: t.qty ? t.usd / t.qty : null, t });
  const buys = txs.filter(t => t.kind === 'buy' || t.kind === 'income').map(pt);
  const sells = txs.filter(t => t.kind === 'sell').map(pt);
  const ink = cssVar('--text-primary');
  const o = baseOptions();
  o.interaction = { mode: 'nearest', intersect: false, axis: 'x' };
  o.plugins.tooltip.callbacks.label = c => c.raw?.t
    ? `${c.dataset.label}: ${fmtQty(c.raw.t.qty)} ${coin} @ ${usd2(c.raw.y)} (${usd(c.raw.t.usd)}) in ${c.raw.t.wallet}`
    : `${coin} price: ${usd2(c.parsed.y)}`;
  chart('#activity-chart', { type: 'line', data: { labels, datasets: [
    { label: `${coin} price`, data: prices, borderColor: colors[coin], borderWidth: 2, pointRadius: 0, spanGaps: true },
    { label: 'Buys and rewards', data: buys, showLine: false, pointStyle: 'triangle', pointRadius: 7, pointHoverRadius: 9,
      backgroundColor: cssVar('--buy'), borderColor: cssVar('--surface-1'), borderWidth: 2 },
    { label: 'Sells', data: sells, showLine: false, pointStyle: 'triangle', rotation: 180, pointRadius: 7, pointHoverRadius: 9,
      backgroundColor: cssVar('--sell'), borderColor: cssVar('--surface-1'), borderWidth: 2 },
  ] }, options: o });
}

// ---------------- Wiring ----------------

async function loadFromGitHub() {
  const cfg = loadConfig();
  if (!cfg) return;
  try {
    status(`Connecting to ${cfg.owner}/${cfg.repo}…`);
    const files = await fetchDataFiles(cfg, m => status(m));
    if (!files.length) { status('The data repo has no .csv or .xlsx files yet.', 'warn'); return; }
    await ingest(files);
  } catch (e) { status(e.message, 'error'); }
}

async function loadLocalFiles(fileList) {
  const files = [];
  for (const f of fileList) {
    if (/\.xlsx$/i.test(f.name)) files.push({ path: f.name, buffer: await f.arrayBuffer() });
    else if (/\.(csv|json)$/i.test(f.name)) files.push({ path: f.name, text: await f.text() });
  }
  if (!files.length) { status('Drop .csv or .xlsx exports.', 'warn'); return; }
  try { await ingest(files); } catch (e) { status(e.message, 'error'); console.error(e); }
}

async function loadSample() {
  const names = ['coinbase-transactions.csv', 'ledger-operations.csv', 'blockfi-trades.csv', 'voyager-cointracker.csv'];
  const files = await Promise.all(names.map(async n => ({ path: `sample/${n}`, text: await (await fetch(`sample-data/${n}`)).text() })));
  $('#sample-banner').hidden = false;
  await ingest(files);
}

function init() {
  $('#mode').value = state.mode;
  $('#mode').addEventListener('change', e => { state.mode = e.target.value; localStorage.setItem('gotcoins.mode', state.mode); compute(); });
  $('#activity-coin').addEventListener('change', () => drawActivityChart(colorMap(state.parsed.assets)));
  $('#disp-coin').addEventListener('change', renderDisposals);
  $('#tx-coin').addEventListener('change', renderTransactions);

  const dlg = $('#connect-dialog');
  const openConnect = () => {
    const c = loadConfig() || {};
    $('#gh-owner').value = c.owner || ''; $('#gh-repo').value = c.repo || ''; $('#gh-branch').value = c.branch || 'main'; $('#gh-token').value = '';
    dlg.showModal();
  };
  $('#btn-connect').addEventListener('click', openConnect);
  $('#btn-connect-2').addEventListener('click', openConnect);
  $('#connect-form').addEventListener('submit', e => {
    if (e.submitter?.value !== 'save') return;
    const prev = loadConfig() || {};
    saveConfig({ owner: $('#gh-owner').value.trim(), repo: $('#gh-repo').value.trim(), branch: $('#gh-branch').value.trim() || 'main',
      token: $('#gh-token').value.trim() || prev.token });
    $('#sample-banner').hidden = true;
    loadFromGitHub();
  });
  $('#btn-disconnect').addEventListener('click', () => { clearConfig(); localStorage.removeItem('gotcoins.prices.v1'); location.reload(); });
  $('#btn-sample').addEventListener('click', loadSample);
  $('#btn-sample-2').addEventListener('click', loadSample);
  $('#file-input').addEventListener('change', e => { $('#sample-banner').hidden = true; loadLocalFiles(e.target.files); });
  document.addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('dragging'); });
  document.addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
  document.addEventListener('drop', e => { e.preventDefault(); document.body.classList.remove('dragging'); $('#sample-banner').hidden = true; loadLocalFiles(e.dataTransfer.files); });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => state.result && render());

  if (loadConfig()) loadFromGitHub();
  else if (new URLSearchParams(location.search).has('sample')) loadSample();
}

init();
