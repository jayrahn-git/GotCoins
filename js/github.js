// Read data files from a private GitHub repo, straight from the browser.
// The token never leaves this browser except in requests to api.github.com.

const API = 'https://api.github.com';
const KEY = 'gotcoins.github.v1';

export function loadConfig() {
  try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; }
}
export function saveConfig(cfg) { localStorage.setItem(KEY, JSON.stringify(cfg)); }
export function clearConfig() { localStorage.removeItem(KEY); }

async function gh(cfg, path, accept = 'application/vnd.github+json') {
  const res = await fetch(`${API}${path}`, {
    headers: { Authorization: `Bearer ${cfg.token}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' },
    cache: 'no-store',
  });
  if (res.status === 401) throw new Error('GitHub rejected the token. It may have expired or been revoked.');
  if (res.status === 404) throw new Error(`Not found: check the repo name and that the token can read ${cfg.owner}/${cfg.repo}.`);
  if (!res.ok) throw new Error(`GitHub error ${res.status}`);
  return res;
}

// Returns [{ path, text | buffer }] for every .csv/.xlsx/.json file in the repo.
export async function fetchDataFiles(cfg, onProgress = () => {}) {
  const branch = encodeURIComponent(cfg.branch || 'main');
  const tree = await (await gh(cfg, `/repos/${cfg.owner}/${cfg.repo}/git/trees/${branch}?recursive=1`)).json();
  const files = (tree.tree || []).filter(f => f.type === 'blob' && /\.(csv|xlsx|json)$/i.test(f.path));
  const out = [];
  for (const f of files) {
    onProgress(`Reading ${f.path}…`);
    const res = await gh(cfg, `/repos/${cfg.owner}/${cfg.repo}/contents/${f.path.split('/').map(encodeURIComponent).join('/')}?ref=${branch}`,
      'application/vnd.github.raw');
    if (/\.xlsx$/i.test(f.path)) out.push({ path: f.path, buffer: await res.arrayBuffer() });
    else out.push({ path: f.path, text: await res.text() });
  }
  return out;
}
