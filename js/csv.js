// Minimal RFC 4180 CSV parser: handles quoted fields, escaped quotes, CRLF.
export function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(v => v.trim() !== ''));
}

// Find the header row (exports sometimes have preamble lines) and return objects.
export function toRecords(rows, requiredHeaders) {
  const norm = s => s.trim().toLowerCase();
  const need = requiredHeaders.map(norm);
  const idx = rows.findIndex(r => {
    const h = r.map(norm);
    return need.every(n => h.includes(n));
  });
  if (idx < 0) return null;
  const headers = rows[idx].map(norm);
  return rows.slice(idx + 1).map(r => {
    const o = {};
    headers.forEach((h, i) => { o[h] = (r[i] ?? '').trim(); });
    return o;
  });
}

export function num(v) {
  if (v === undefined || v === null) return 0;
  const s = String(v).replace(/[$,\s]/g, '').replace(/^\((.*)\)$/, '-$1');
  if (s === '' || s === '-') return 0;
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}
