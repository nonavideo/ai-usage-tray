const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, shell, session, safeStorage, net } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');

let tray = null;
let popup = null;
let authWindow = null;
let isQuitting = false;

// ---------- Simple encrypted JSON store ----------
const storePath = () => path.join(app.getPath('userData'), 'ai-usage-store.json');

function loadStore() {
  try {
    const raw = fs.readFileSync(storePath(), 'utf-8');
    return JSON.parse(raw);
  } catch {
    return { accounts: {}, settings: { refreshMinutes: 15, launchAtLogin: false, notifyAtLow: true }, customProviders: [] };
  }
}
function saveStore(data) {
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  fs.writeFileSync(storePath(), JSON.stringify(data, null, 2));
}
function getStore() {
  if (!global.__store) global.__store = loadStore();
  return global.__store;
}
function persist() { saveStore(getStore()); }

// Secure token helpers (encrypt api keys / session tokens at rest)
function seal(text) {
  try {
    if (safeStorage.isEncryptionAvailable() && text) return 'enc:' + safeStorage.encryptString(String(text)).toString('base64');
  } catch {}
  return 'plain:' + String(text || '');
}
function unseal(blob) {
  try {
    if (!blob) return '';
    if (blob.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(blob.slice(4), 'base64'));
    if (blob.startsWith('plain:')) return blob.slice(6);
    return blob;
  } catch { return ''; }
}

// Clean Chrome User-Agent (strip Electron/app name so Google Sign-In & Cloudflare don't block)
function getChromeUA() {
  const base = app.userAgentFallback || '';
  return base.replace(/\s*Electron\/[^\s]+/g, '').replace(/\s*ai-usage-tray\/[^\s]+/g, '').trim()
    || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
}

function getProviderSession(partition) {
  const ses = session.fromPartition(partition);
  ses.setUserAgent(getChromeUA());
  return ses;
}

// ---------- Provider registry (extensible) ----------
const BUILTIN_PROVIDERS = [
  {
    id: 'claude',
    name: 'Claude',
    color: '#D97757',
    loginUrl: 'https://claude.ai/login',
    usageUrl: 'https://claude.ai/settings/usage',
    help: 'Log in with Anthropic to read your 5-hour + weekly usage windows live.',
    authType: 'cookie',
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT / Codex',
    color: '#10A37F',
    loginUrl: 'https://chatgpt.com/auth/login',
    usageUrl: 'https://chatgpt.com/#settings/Usage',
    help: 'Log in with OpenAI to read your 5-hour + weekly Codex/ChatGPT quota live.',
    authType: 'cookie',
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    color: '#7C3AED',
    loginUrl: 'https://opencode.ai/login',
    usageUrl: 'https://opencode.ai/workspace',
    help: 'Log in to OpenCode Console (or paste a Go/Zen API key) for balance & Go usage limits.',
    authType: 'apikey-or-cookie',
  },
  {
    id: 'gemini',
    name: 'Gemini',
    color: '#3B82F6',
    loginUrl: 'https://gemini.google.com/usage',
    usageUrl: 'https://gemini.google.com/usage',
    help: 'Log in with Google to read 5h + weekly usage from gemini.google.com/usage.',
    authType: 'cookie',
  },
  {
    id: 'antigravity',
    name: 'Gemini Antigravity',
    color: '#A855F7',
    loginUrl: 'https://antigravity.google/',
    usageUrl: 'https://antigravity.google/',
    help: 'Auto-reads live model quotas from the running Antigravity app on your PC.',
    authType: 'local',
  },
];

function allProviders() {
  const s = getStore();
  return [...BUILTIN_PROVIDERS, ...(s.customProviders || [])];
}
function hiddenSet() {
  const s = getStore();
  return new Set(Array.isArray(s.hiddenProviders) ? s.hiddenProviders : []);
}
function visibleProviders() {
  const hidden = hiddenSet();
  return allProviders().filter(p => !hidden.has(p.id));
}
function getProvider(id) { return allProviders().find(p => p.id === id); }

// ---------- Tray icon ----------
function makeTrayIcon() {
  const pngPath = path.join(__dirname, 'assets', 'tray.png');
  const img = nativeImage.createFromPath(pngPath);
  if (!img.isEmpty()) return img.resize({ width: 16, height: 16, quality: 'best' });
  const fallback = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.png'));
  return fallback.resize({ width: 16, height: 16, quality: 'best' });
}

// ---------- Popup window ----------
function createPopup() {
  popup = new BrowserWindow({
    width: 320,
    height: 490,
    backgroundColor: '#0a0a0a',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  popup.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  popup.on('blur', () => { if (!popup.webContents.isDevToolsOpened() && authWindow === null) popup.hide(); });
  popup.on('close', (e) => { if (!isQuitting) { e.preventDefault(); popup.hide(); } });
}

function togglePopup() {
  if (!popup) return;
  if (popup.isVisible()) { popup.hide(); return; }
  // Position near tray (bottom-right on Windows)
  const trayBounds = tray ? tray.getBounds() : { x: 0, y: 0, width: 0, height: 0 };
  const { width, height } = popup.getBounds();
  const { width: sw, height: sh } = require('electron').screen.getPrimaryDisplay().workAreaSize;
  let x = Math.round((trayBounds.x + trayBounds.width / 2) - width / 2);
  let y = Math.round(sh - height - 12);
  x = Math.max(8, Math.min(x, sw - width - 8));
  popup.setPosition(x, y, false);
  popup.show();
  popup.focus();
}

// ---------- Auth (login) flow ----------
async function openLogin(providerId) {
  const provider = getProvider(providerId);
  if (!provider) return;
  if (authWindow) { authWindow.focus(); return; }

  const partition = `persist:ai-usage-${providerId}`;
  getProviderSession(partition);

  authWindow = new BrowserWindow({
    width: 520, height: 740,
    show: true,
    title: `Log in to ${provider.name} — close window when done`,
    autoHideMenuBar: true,
    webPreferences: { partition, contextIsolation: true },
  });
  authWindow.webContents.setUserAgent(getChromeUA());
  authWindow.loadURL(provider.loginUrl);

  authWindow.on('closed', async () => {
    authWindow = null;
    try {
      const ses = getProviderSession(partition);
      const cookies = await ses.cookies.get({});
      const store = getStore();
      const prev = store.accounts[providerId] || {};
      if (cookies && cookies.length > 0) {
        store.accounts[providerId] = { ...prev, providerId, connected: true, connectedAt: new Date().toISOString(), cookieCount: cookies.length };
        persist();
      }
      if (popup) popup.webContents.send('accounts-changed');
      await refreshProvider(providerId);
    } catch {}
    if (popup) popup.show();
  });
}

// In-page authenticated fetch: loads the provider site in a hidden window
// sharing the login partition (with standard Chrome UA), waits past any
// Cloudflare/redirect interstitial, then runs fetchJs inside the page.
function fetchInPage(partition, pageUrl, fetchJs, timeoutMs = 30000, waitMs = 2500) {
  return new Promise((resolve) => {
    getProviderSession(partition);
    const win = new BrowserWindow({ show: false, webPreferences: { partition, contextIsolation: true } });
    win.webContents.setUserAgent(getChromeUA());
    let done = false;
    let running = false;
    const finish = (val) => { if (!done) { done = true; try { win.destroy(); } catch {} resolve(val); } };
    const timer = setTimeout(() => finish({ error: 'timeout' }), timeoutMs);
    win.webContents.on('did-finish-load', async () => {
      if (done || running) return;
      // Skip Cloudflare "Just a moment..." interstitial and wait for the real page load
      try {
        const title = await win.webContents.executeJavaScript('document.title', true);
        if (/just a moment|attention required|checking your browser/i.test(String(title || ''))) return;
      } catch { return; }
      running = true;
      try {
        await new Promise(r => setTimeout(r, waitMs));
        if (done) return;
        const result = await win.webContents.executeJavaScript(fetchJs, true);
        clearTimeout(timer);
        finish({ data: result });
      } catch (e) { clearTimeout(timer); finish({ error: String(e) }); }
    });
    win.webContents.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) { clearTimeout(timer); finish({ error: `load failed ${code}: ${desc}` }); }
    });
    win.loadURL(pageUrl);
  });
}

// Hidden-window DOM scrape helper (for SPA settings pages)
function scrapeViaHiddenWindow(partition, url, evaluateJs, timeoutMs = 28000, waitMs = 4500) {
  return fetchInPage(partition, url, evaluateJs, timeoutMs, waitMs);
}

// ---------- Per-provider usage fetchers ----------
// All return normalized: { status, percentRemaining, headline, sub, meters: [{label, pct, text}], resetText, updatedAt }
async function fetchUsage(providerId) {
  const store = getStore();
  const acct = store.accounts[providerId] || {};
  const provider = getProvider(providerId);
  const updatedAt = new Date().toISOString();

  // Manual override always wins if set
  if (acct.manual && typeof acct.manual.limit === 'number' && acct.manual.limit > 0) {
    const used = Number(acct.manual.used || 0);
    const limit = Number(acct.manual.limit);
    const pct = Math.max(0, Math.min(100, Math.round(((limit - used) / limit) * 100)));
    return { providerId, status: pct <= 0 ? 'exhausted' : pct < 20 ? 'low' : 'ok', percentRemaining: pct, headline: `${limit - used} / ${limit} left`, sub: acct.manual.label || 'Manual tracking', meters: [{ label: acct.manual.label || 'Usage', pct, text: `${used}/${limit}` }], resetText: acct.manual.resetText || '', updatedAt, source: 'manual' };
  }

  try {
    if (providerId === 'opencode') return await fetchOpenCode(acct, updatedAt);
    if (providerId === 'chatgpt') return await fetchChatGPT(providerId, updatedAt);
    if (providerId === 'claude') return await fetchClaude(providerId, updatedAt);
    if (providerId === 'gemini') return await fetchGemini(providerId, updatedAt);
    if (providerId === 'antigravity') return await fetchAntigravity(providerId, updatedAt);
    // custom provider: generic scrape attempt
    return await fetchGeneric(provider, providerId, updatedAt);
  } catch (e) {
    return { providerId, status: acct.connected ? 'error' : 'disconnected', percentRemaining: null, headline: acct.connected ? 'Could not read usage' : 'Not connected', sub: String(e.message || e).slice(0, 160), meters: [], resetText: '', updatedAt, source: 'error' };
  }
}

function clampPct(n) { return Math.max(0, Math.min(100, Math.round(Number(n)))); }

function formatResetTs(val) {
  if (!val) return '';
  const d = typeof val === 'number' ? new Date(val > 1e12 ? val : val * 1000) : new Date(val);
  if (isNaN(d.getTime())) return String(val).slice(0, 40);
  const diffMs = d.getTime() - Date.now();
  if (diffMs > 0 && diffMs < 48 * 3600 * 1000) {
    const hrs = Math.floor(diffMs / 3600000);
    const mins = Math.round((diffMs % 3600000) / 60000);
    return hrs > 0 ? `Resets in ${hrs}h ${mins}m` : `Resets in ${mins}m`;
  }
  return `Resets ${d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })} ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
}

function fmtCompact(n) {
  const v = Number(n || 0);
  if (v >= 1e9) return (v / 1e9).toFixed(1) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'k';
  return String(Math.round(v));
}

function sumTokens(tok) {
  if (!tok) return 0;
  return (tok.input || 0) + (tok.output || 0) + (tok.reasoning || 0) + (tok.cache?.read || 0) + (tok.cache?.write || 0);
}

function runOpenCodeStats(days) {
  return new Promise((resolve) => {
    const cmd = `opencode stats --json --days ${days} --cost --models`;
    execFile('cmd.exe', ['/c', cmd], { timeout: 12000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      try {
        const idx = stdout.indexOf('{');
        if (idx === -1) return resolve(null);
        return resolve(JSON.parse(stdout.slice(idx)));
      } catch { return resolve(null); }
    });
  });
}

async function fetchOpenCodeLocalStats() {
  const [today, week] = await Promise.all([runOpenCodeStats(0), runOpenCodeStats(7)]);
  if (!today && !week) return null;
  const stats = [];
  if (today) {
    const tok = fmtCompact(sumTokens(today.tokens));
    const cost = today.cost > 0 ? ` · $${today.cost.toFixed(2)}` : '';
    stats.push({ label: 'Today', value: `${fmtCompact(today.sessions)} sess · ${fmtCompact(today.steps)} steps · ${tok} tok${cost}` });
  }
  if (week) {
    const tok = fmtCompact(sumTokens(week.tokens));
    const cost = week.cost > 0 ? ` · $${week.cost.toFixed(2)}` : '';
    stats.push({ label: '7 days', value: `${fmtCompact(week.sessions)} sess · ${fmtCompact(week.prompts)} prompts · ${tok} tok${cost}` });
    const calls = week.tools?.totals?.calls || 0;
    const ok = week.tools?.totals?.succeeded || 0;
    const rate = calls > 0 ? `${((ok / calls) * 100).toFixed(1)}% tool ok` : '';
    const streak = week.streak ? `${week.streak}d streak` : '';
    if (rate || streak) {
      stats.push({ label: 'Reliability', value: [rate, streak].filter(Boolean).join(' · ') });
    }
    // Aggregate top models over 7d by model ID
    if (Array.isArray(week.models) && week.models.length) {
      const byModel = new Map();
      for (const m of week.models) {
        const rawId = m.model?.id || 'model';
        const shortId = rawId.includes('/') ? rawId.split('/').pop() : rawId;
        const prev = byModel.get(shortId) || { id: shortId, steps: 0, tokens: 0, cost: 0 };
        prev.steps += m.steps || 0;
        prev.tokens += sumTokens(m.tokens);
        prev.cost += m.cost || 0;
        byModel.set(shortId, prev);
      }
      const top = Array.from(byModel.values()).sort((a, b) => b.steps - a.steps).slice(0, 3);
      for (const m of top) {
        const extra = m.cost > 0.005 ? ` · $${m.cost.toFixed(2)}` : ` · ${fmtCompact(m.tokens)} tok`;
        stats.push({ label: m.id.slice(0, 22), value: `${fmtCompact(m.steps)} steps${extra}`, subtle: true });
      }
    }
  }
  return { today, week, stats };
}

async function fetchOpenCode(acct, updatedAt) {
  const apiKey = unseal(acct.apiKeySealed || '');
  const orgId = acct.orgId || '';
  const debugParts = [];

  // Run local CLI stats in parallel with remote API/Console fetch
  const localPromise = fetchOpenCodeLocalStats();

  let remote = null;

  // 1) Direct Go/Zen API key path (works without browser login)
  if (apiKey) {
    const urls = [
      'https://opencode.ai/inference/go/v1/usage',
      'https://opencode.ai/zen/go/v1/usage',
    ];
    for (const u of urls) {
      try {
        const res = await net.fetch(u, { headers: { Authorization: `Bearer ${apiKey}`, ...(orgId ? { 'x-org-id': orgId } : {}) } });
        const txt = await res.text();
        debugParts.push(`${u.split('/').slice(-3).join('/')}:${res.status} ${txt.slice(0, 120)}`);
        if (res.ok) {
          const norm = normalizeOpenCodeJson(JSON.parse(txt));
          if (norm) { remote = { ...norm, source: 'apikey' }; break; }
        }
      } catch (e) { debugParts.push(`apikey err:${String(e).slice(0, 80)}`); }
    }
  }

  // 2) In-page Console API (only if no API-key result yet and user logged in)
  if (!remote && acct.connected) {
    const inPage = await fetchInPage('persist:ai-usage-opencode', 'https://opencode.ai/workspace',
      `(async () => {
        const out = { url: location.href, org: null, billing: null, budget: null, summary: null, goUsage: null };
        const getJson = async (u, hdrs = {}) => {
          try {
            const r = await fetch(u, { credentials: 'include', headers: hdrs });
            const t = await r.text();
            return { status: r.status, ok: r.ok, body: t.slice(0, 6000) };
          } catch (e) { return { error: String(e) }; }
        };
        out.org = await getJson('/console/api/orgs/current');
        let xOrg = '';
        if (out.org.ok) {
          try { const o = JSON.parse(out.org.body); xOrg = o.id || o.orgId || o.org?.id || ''; } catch {}
        }
        const hdrs = xOrg ? { 'x-org-id': xOrg } : {};
        const [billing, budget, summary, goUsage] = await Promise.all([
          getJson('/console/api/billing/status', hdrs),
          getJson('/console/api/budgets/org', hdrs),
          getJson('/console/api/usage/summary?range=30d', hdrs),
          getJson('/inference/go/v1/usage', hdrs),
        ]);
        out.billing = billing; out.budget = budget; out.summary = summary; out.goUsage = goUsage;
        out.text = document.body ? document.body.innerText.slice(0, 4000) : '';
        return out;
      })()`, 30000, 3000);

    const d = inPage.data;
    if (d) {
      debugParts.push(`url:${d.url}`, `org:${d.org?.status}`, `bill:${d.billing?.status}`, `bud:${d.budget?.status}`, `go:${d.goUsage?.status}`);
      if (d.goUsage?.ok) {
        try {
          const norm = normalizeOpenCodeJson(JSON.parse(d.goUsage.body));
          if (norm) remote = { ...norm, source: 'api-in-page' };
        } catch {}
      }
      if (!remote) {
        let balanceUsd = null, limitUsd = null, spentUsd = null, spent30dUsd = null, resetsAt = null;
        if (d.billing?.ok) {
          try {
            const b = JSON.parse(d.billing.body);
            if (b.balanceMicroCents != null) balanceUsd = Number(b.balanceMicroCents) / 1e8;
            else if (b.balance != null) balanceUsd = Number(b.balance);
          } catch {}
        }
        if (d.budget?.ok) {
          try {
            const b = JSON.parse(d.budget.body);
            if (b.limitMicroCents != null) limitUsd = Number(b.limitMicroCents) / 1e8;
            if (b.spentMicroCents != null) spentUsd = Number(b.spentMicroCents) / 1e8;
            if (b.resetsAt) resetsAt = b.resetsAt;
          } catch {}
        }
        if (d.summary?.ok) {
          try {
            const s = JSON.parse(d.summary.body);
            if (s.totalCostMicroCents != null) spent30dUsd = Number(s.totalCostMicroCents) / 1e8;
          } catch {}
        }
        if (balanceUsd != null || (limitUsd != null && limitUsd > 0)) {
          const meters = [];
          let pct = null;
          if (limitUsd != null && limitUsd > 0 && spentUsd != null) {
            pct = clampPct(((limitUsd - spentUsd) / limitUsd) * 100);
            meters.push({ label: 'Monthly budget', pct, text: `$${Math.max(0, limitUsd - spentUsd).toFixed(2)} left of $${limitUsd.toFixed(2)}` });
          }
          if (balanceUsd != null) meters.push({ label: 'Credit balance', pct: pct ?? 100, text: `$${balanceUsd.toFixed(2)} available` });
          if (spent30dUsd != null) meters.push({ label: 'Console 30d', pct: pct ?? 100, text: `$${spent30dUsd.toFixed(2)} spent` });
          const headline = balanceUsd != null ? `$${balanceUsd.toFixed(2)} balance` : `${pct}% budget left`;
          const status = pct != null ? (pct <= 0 ? 'exhausted' : pct < 20 ? 'low' : 'ok') : (balanceUsd != null && balanceUsd <= 0 ? 'exhausted' : balanceUsd != null && balanceUsd < 2 ? 'low' : 'ok');
          remote = { status, percentRemaining: pct, headline, sub: 'OpenCode Console — live', meters, resetText: formatResetTs(resetsAt), source: 'api-in-page' };
        }
      }
      if (!remote) {
        const txt = String(d.text || '');
        const moneyM = txt.match(/\$\s?([0-9]+(?:\.[0-9]{1,2})?)/);
        const pctM = txt.match(/(\d{1,3})\s?%\s*(used|remaining|left)/i);
        if (moneyM || pctM) {
          const p = pctM ? (/used/i.test(pctM[2]) ? clampPct(100 - Number(pctM[1])) : clampPct(Number(pctM[1]))) : null;
          remote = { status: p != null && p < 20 ? 'low' : 'ok', percentRemaining: p, headline: moneyM ? `${moneyM[0]} balance` : `${p}% remaining`, sub: 'OpenCode workspace', meters: p != null ? [{ label: 'Usage', pct: p, text: `${p}% left` }] : [], resetText: '', source: 'scrape' };
        }
      }
    }
  }

  const local = await localPromise;
  const stats = local?.stats || [];
  if (local) debugParts.push(`local:${local.today?.sessions ?? 0}today/${local.week?.sessions ?? 0}wk`);

  if (remote) {
    return { providerId: 'opencode', ...remote, stats, updatedAt, debug: debugParts.join(' | ') };
  }

  if (local && stats.length) {
    const todayCost = local.today?.cost || 0;
    const weekCost = local.week?.cost || 0;
    const headline = todayCost > 0
      ? `$${todayCost.toFixed(2)} today · $${weekCost.toFixed(2)} / 7d`
      : `${fmtCompact(local.today?.steps || 0)} steps today`;
    return {
      providerId: 'opencode',
      status: 'ok',
      percentRemaining: null,
      headline,
      sub: 'Local OpenCode stats (add API key or Log in for Go limits)',
      meters: [],
      stats,
      resetText: '',
      updatedAt,
      source: 'api-local',
      debug: debugParts.join(' | '),
    };
  }

  const store = getStore();
  const connected = !!(store.accounts.opencode || {}).connected;
  return { providerId: 'opencode', status: connected || apiKey ? 'error' : 'disconnected', percentRemaining: null, headline: apiKey ? 'API key did not return usage' : 'Not connected', sub: 'Log in or paste your Go/Zen API key.', meters: [], stats: [], resetText: '', updatedAt, source: 'none', debug: debugParts.join(' | ') };
}

function normalizeOpenCodeJson(j) {
  try {
    // 1) Official Go usage shape: { usage: { rolling: { status, percent, resetsAt }, weekly: {...}, monthly: {...} } }
    const u = j.usage || j;
    if (u && (u.rolling || u.weekly || u.monthly)) {
      const meters = [];
      const add = (label, node) => {
        if (!node || typeof node !== 'object') return;
        const usedPct = node.percent ?? node.usedPercent ?? node.used_percent;
        if (typeof usedPct === 'number') {
          const left = clampPct(100 - usedPct);
          const reset = formatResetTs(node.resetsAt || node.resets_at);
          meters.push({ label, pct: left, text: `${left}% left${reset ? ` · ${reset}` : ''}`, _reset: node.resetsAt || node.resets_at });
        }
      };
      add('5-hour rolling', u.rolling);
      add('Weekly', u.weekly);
      add('Monthly', u.monthly);
      if (meters.length) {
        const worst = Math.min(...meters.map(m => m.pct));
        const firstReset = meters.map(m => m._reset).find(Boolean);
        return {
          status: worst <= 0 ? 'exhausted' : worst < 20 ? 'low' : 'ok',
          percentRemaining: worst,
          headline: worst <= 0 ? 'Go limit reached' : `${worst}% left on tightest window`,
          sub: 'OpenCode Go — live',
          meters: meters.map(({ _reset, ...m }) => m),
          resetText: formatResetTs(firstReset),
        };
      }
    }
    // 2) Micro-cents / credit balance shapes
    if (j.balanceMicroCents != null) {
      const b = Number(j.balanceMicroCents) / 1e8;
      return { status: b <= 0 ? 'exhausted' : b < 2 ? 'low' : 'ok', percentRemaining: null, headline: `$${b.toFixed(2)} balance`, sub: 'OpenCode Zen credits — live', meters: [{ label: 'Credits', pct: 100, text: `$${b.toFixed(2)} available` }], resetText: '' };
    }
    const bal = j.balance ?? j.credits ?? j.wallet?.balance ?? j.data?.balance ?? null;
    const lim = j.limit ?? j.monthlyLimit ?? j.creditLimit ?? j.data?.limit ?? null;
    if (typeof bal === 'number' || typeof bal === 'string') {
      const b = Number(bal);
      if (lim != null && Number(lim) > 0) {
        const l = Number(lim);
        const p = clampPct(((l - (j.used ?? (l - b))) / l) * 100);
        return { status: p <= 0 ? 'exhausted' : p < 20 ? 'low' : 'ok', percentRemaining: p, headline: `$${b.toFixed(2)} remaining`, sub: `Limit $${l.toFixed(2)}`, meters: [{ label: 'Credits', pct: p, text: `$${b.toFixed(2)} / $${l.toFixed(2)}` }], resetText: formatResetTs(j.resetsAt) };
      }
      return { status: b <= 0 ? 'exhausted' : 'ok', percentRemaining: null, headline: `$${b.toFixed(2)} balance`, sub: 'Zen credits — live', meters: [], resetText: '' };
    }
    return null;
  } catch { return null; }
}

function windowLabelFromSeconds(sec, fallback) {
  if (!sec || typeof sec !== 'number') return fallback;
  if (sec <= 14400) return `${Math.round(sec / 3600)}-hour`;
  if (sec <= 21600) return '5-hour';
  if (sec <= 90000) return 'Daily';
  if (sec >= 500000 && sec <= 700000) return 'Weekly';
  return `${Math.round(sec / 86400)}d`;
}

async function fetchChatGPT(providerId, updatedAt) {
  const part = `persist:ai-usage-${providerId}`;
  // Step 1: get Bearer accessToken + accountId from /api/auth/session inside chatgpt.com
  // Step 2: call /backend-api/wham/usage (the real ChatGPT/Codex 5h + weekly quota endpoint)
  //         plus /backend-api/conversation_limit & /backend-api/conversation/init as fallback.
  const combinedJs = `(async () => {
    const out = { url: location.href, sessionStatus: null, hasToken: false, accountId: null, plan: null, results: [] };
    try {
      const sr = await fetch('/api/auth/session', { credentials: 'include' });
      out.sessionStatus = sr.status;
      if (sr.ok) {
        const sj = await sr.json();
        const token = sj.accessToken || '';
        const acctId = sj.account?.id || sj.user?.account_id || '';
        out.hasToken = !!token;
        out.accountId = acctId || null;
        out.plan = sj.account?.planType || null;
        if (token) {
          const hdrs = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
          if (acctId) hdrs['ChatGPT-Account-Id'] = acctId;
          const run = async (ep, url, opts = {}) => {
            try {
              const r = await fetch(url, { credentials: 'include', ...opts, headers: { ...hdrs, ...(opts.headers || {}) } });
              return { ep, status: r.status, ok: r.ok, body: (await r.text()).slice(0, 12000) };
            } catch (e) { return { ep, error: String(e) }; }
          };
          out.results = await Promise.all([
            run('wham', '/backend-api/wham/usage'),
            run('limit', '/backend-api/conversation_limit'),
            run('init', '/backend-api/conversation/init', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }),
          ]);
        }
      }
    } catch (e) { out.error = String(e); }
    return out;
  })()`;

  const inPage = await fetchInPage(part, 'https://chatgpt.com/', combinedJs, 32000, 2500);
  const d = inPage.data;
  const results = (d && d.results) || [];
  const debugBits = [
    d ? `sess:${d.sessionStatus} tok:${d.hasToken}` : `err:${inPage.error}`,
    ...results.map(r => `${r.ep}:${r.error ? 'ERR ' + String(r.error).slice(0, 50) : r.status + ' ' + String(r.body || '').slice(0, 140)}`),
  ];
  const debugStr = debugBits.join(' | ').slice(0, 800);

  if (d && !d.hasToken) {
    return { providerId, status: 'disconnected', percentRemaining: null, headline: 'Not logged in', sub: 'Click Log in → sign in to ChatGPT → close window.', meters: [], resetText: '', updatedAt, source: 'auth-needed', debug: debugStr };
  }

  // 1) Parse /backend-api/wham/usage (primary source — exact 5h + weekly + code review %!)
  const wham = results.find(r => r.ep === 'wham' && r.ok && r.body);
  if (wham) {
    try {
      const j = JSON.parse(wham.body);
      const meters = [];
      const pushWin = (fallbackLabel, w) => {
        if (!w || typeof w !== 'object' || typeof w.used_percent !== 'number') return;
        const left = clampPct(100 - w.used_percent);
        const label = windowLabelFromSeconds(w.limit_window_seconds, fallbackLabel);
        const reset = w.reset_at ? formatResetTs(w.reset_at) : (w.reset_after_seconds != null ? `Resets in ${(w.reset_after_seconds / 3600).toFixed(1)}h` : '');
        meters.push({ label, pct: left, text: `${left}% left${reset ? ` · ${reset}` : ''}`, _reset: w.reset_at || null });
      };
      if (j.rate_limit) {
        pushWin('Primary', j.rate_limit.primary_window);
        pushWin('Weekly', j.rate_limit.secondary_window);
      }
      if (j.code_review_rate_limit?.primary_window) {
        pushWin('Code review', j.code_review_rate_limit.primary_window);
      }
      if (Array.isArray(j.additional_rate_limits)) {
        for (const extra of j.additional_rate_limits.slice(0, 2)) {
          const w = extra?.rate_limit?.primary_window;
          if (w && typeof w.used_percent === 'number') {
            const left = clampPct(100 - w.used_percent);
            const reset = w.reset_at ? formatResetTs(w.reset_at) : '';
            meters.push({ label: String(extra.limit_name || extra.metered_feature || 'Extra').slice(0, 24), pct: left, text: `${left}% left${reset ? ` · ${reset}` : ''}`, _reset: w.reset_at || null });
          }
        }
      }
      if (meters.length) {
        const worst = Math.min(...meters.map(m => m.pct));
        const blocked = j.rate_limit?.allowed === false || j.rate_limit?.limit_reached === true;
        const plan = j.plan_type ? `Plan: ${j.plan_type}` : 'ChatGPT / Codex';
        const credits = j.credits?.balance ? ` · Credits ${j.credits.balance}` : '';
        const firstReset = meters.map(m => m._reset).find(Boolean);
        return {
          providerId,
          status: blocked || worst <= 0 ? 'exhausted' : worst < 20 ? 'low' : 'ok',
          percentRemaining: blocked ? 0 : worst,
          headline: blocked ? 'Limit reached' : `${worst}% left (${meters[0].label}: ${meters[0].pct}%)`,
          sub: `${plan}${credits} — live`,
          meters: meters.map(({ _reset, ...m }) => m),
          resetText: formatResetTs(firstReset),
          updatedAt,
          source: 'api-in-page',
          debug: debugStr,
        };
      }
    } catch {}
  }

  // 2) Fallback: conversation_limit or conversation/init limits_progress
  for (const r of results) {
    if (!r.ok || !r.body || r.ep === 'wham') continue;
    try {
      const j = JSON.parse(r.body);
      const arr = j.limits_progress || j.limitsProgress || j.rate_limits || [];
      if (Array.isArray(arr) && arr.length) {
        const meters = arr.slice(0, 5).map(e => {
          const label = e.feature_name || e.plan_type || e.name || r.ep;
          let pct = null;
          if (typeof e.remaining === 'number') pct = e.remaining <= 1 ? clampPct(e.remaining * 100) : clampPct(e.remaining);
          else if (typeof e.remaining_percent === 'number') pct = clampPct(e.remaining_percent);
          else if (typeof e.used_percent === 'number') pct = clampPct(100 - e.used_percent);
          const reset = e.reset_at ? formatResetTs(e.reset_at) : (e.reset_after_seconds != null ? `Resets in ${(e.reset_after_seconds / 3600).toFixed(1)}h` : '');
          return { label: String(label).slice(0, 28), pct: pct ?? 0, hasNumber: pct != null, text: (pct != null ? `${pct}% left` : 'active') + (reset ? ` · ${reset}` : '') };
        });
        const numbered = meters.filter(m => m.hasNumber);
        if (numbered.length) {
          const worst = Math.min(...numbered.map(m => m.pct));
          return { providerId, status: worst <= 0 ? 'exhausted' : worst < 20 ? 'low' : 'ok', percentRemaining: worst, headline: `${worst}% left on tightest meter`, sub: 'ChatGPT allowances — live', meters: meters.map(({ hasNumber, ...m }) => m), resetText: '', updatedAt, source: 'api-in-page', debug: debugStr };
        }
      }
      if (typeof j.message_cap === 'number' && j.message_cap > 0) {
        const used = j.message_count ?? 0;
        const pct = clampPct(((j.message_cap - used) / j.message_cap) * 100);
        return { providerId, status: pct <= 0 ? 'exhausted' : pct < 20 ? 'low' : 'ok', percentRemaining: pct, headline: `${j.message_cap - used} / ${j.message_cap} messages left`, sub: 'Conversation limit — live', meters: [{ label: 'Messages', pct, text: `${used}/${j.message_cap}` }], resetText: '', updatedAt, source: 'api-in-page', debug: debugStr };
      }
    } catch {}
  }

  return { providerId, status: 'error', percentRemaining: null, headline: 'Could not read ChatGPT quota', sub: 'Click ⓘ to inspect response, or Re-login.', meters: [], resetText: '', updatedAt, source: 'error', debug: debugStr };
}

async function fetchClaude(providerId, updatedAt) {
  const part = `persist:ai-usage-${providerId}`;
  // Single in-page call: discover org UUID from lastActiveOrg cookie or /api/organizations,
  // then immediately call /api/organizations/{orgUuid}/usage + /overage_spend_limit.
  const combinedJs = `(async () => {
    const out = { url: location.href, orgUuid: null, orgStatus: null, usage: null, overage: null, error: null };
    try {
      const m = document.cookie.match(/lastActiveOrg=([^;]+)/);
      if (m) out.orgUuid = decodeURIComponent(m[1]);
      const or = await fetch('/api/organizations', { credentials: 'include' });
      out.orgStatus = or.status;
      if (or.ok) {
        const orgs = await or.json();
        const first = Array.isArray(orgs) ? (orgs.find(o => o.uuid === out.orgUuid) || orgs[0]) : orgs;
        if (first && (first.uuid || first.id)) out.orgUuid = first.uuid || first.id;
      }
      if (out.orgUuid) {
        const run = async (u) => {
          try {
            const r = await fetch(u, { credentials: 'include' });
            return { status: r.status, ok: r.ok, body: (await r.text()).slice(0, 12000) };
          } catch (e) { return { error: String(e) }; }
        };
        const [usage, overage] = await Promise.all([
          run('/api/organizations/' + out.orgUuid + '/usage'),
          run('/api/organizations/' + out.orgUuid + '/overage_spend_limit'),
        ]);
        out.usage = usage;
        out.overage = overage;
      }
    } catch (e) { out.error = String(e); }
    return out;
  })()`;

  const inPage = await fetchInPage(part, 'https://claude.ai/settings/usage', combinedJs, 32000, 3000);
  const d = inPage.data;
  const debugStr = d
    ? `url:${d.url} org:${d.orgStatus}/${d.orgUuid ? String(d.orgUuid).slice(0, 8) : 'none'} usage:${d.usage?.status} ${String(d.usage?.body || '').slice(0, 180)}`
    : `err:${inPage.error}`;

  if (d && (d.orgStatus === 401 || d.orgStatus === 403 || /\/login/i.test(String(d.url || '')))) {
    return { providerId, status: 'disconnected', percentRemaining: null, headline: 'Not logged in', sub: 'Click Log in → sign in to Claude → close window.', meters: [], resetText: '', updatedAt, source: 'auth-needed', debug: debugStr };
  }

  if (d?.usage?.ok && d.usage.body) {
    try {
      const overageJson = d.overage?.ok ? JSON.parse(d.overage.body) : null;
      const norm = normalizeClaudeJson(JSON.parse(d.usage.body), overageJson);
      if (norm) return { providerId, ...norm, updatedAt, source: 'api-in-page', debug: debugStr };
    } catch {}
  }

  // Fallback: scrape rendered text on claude.ai/settings/usage (matches both "N% used" and "N% left")
  const r = await scrapeViaHiddenWindow(part, 'https://claude.ai/settings/usage',
    `(() => ({ url: location.href, text: document.body ? document.body.innerText.slice(0, 6000) : '' }))()`, 28000, 4500);
  const txt = String(r?.data?.text || '');
  if (txt && !/continue with google|sign in|log in/i.test(txt.slice(0, 300))) {
    const meters = [];
    const re = /(\d{1,3})\s?%\s*(used|remaining|left)/gi;
    let m;
    while ((m = re.exec(txt)) !== null && meters.length < 4) {
      const val = Number(m[1]);
      const left = /used/i.test(m[2]) ? clampPct(100 - val) : clampPct(val);
      const ctx = txt.slice(Math.max(0, m.index - 45), m.index).replace(/\s+/g, ' ').trim();
      const label = /session|5.?hour|current/i.test(ctx) ? '5-hour' : /opus/i.test(ctx) ? 'Weekly Opus' : /sonnet/i.test(ctx) ? 'Weekly Sonnet' : /week/i.test(ctx) ? 'Weekly' : `Window ${meters.length + 1}`;
      meters.push({ label, pct: left, text: `${left}% left (${val}% ${m[2].toLowerCase()})` });
    }
    const resetMatch = txt.match(/resets?\s+[^\n]{3,60}/i);
    if (meters.length) {
      const worst = Math.min(...meters.map(x => x.pct));
      return { providerId, status: worst <= 0 ? 'exhausted' : worst < 20 ? 'low' : 'ok', percentRemaining: worst, headline: `${worst}% left (${meters[0].label})`, sub: 'Claude Settings → Usage — live', meters, resetText: resetMatch ? resetMatch[0].trim() : '', updatedAt, source: 'scrape', debug: debugStr };
    }
  }

  const store = getStore();
  const connected = !!(store.accounts[providerId] || {}).connected;
  return { providerId, status: connected ? 'error' : 'disconnected', percentRemaining: null, headline: connected ? 'Could not read Claude usage' : 'Not connected', sub: 'Click Re-login (or ⓘ to inspect).', meters: [], resetText: '', updatedAt, source: 'none', debug: debugStr };
}

function normalizeClaudeJson(j, overage) {
  try {
    // Verified Claude /api/organizations/{org}/usage shape:
    // { five_hour: { utilization: 12.0, resets_at: "..." }, seven_day: { utilization: 2.0, resets_at: "..." },
    //   seven_day_sonnet: {...}, seven_day_opus: {...}, seven_day_oauth_apps: {...}, seven_day_omelette: {...} }
    // utilization is a 0–100 percentage USED (so remaining = 100 - utilization).
    const pick = (obj, ...keys) => { for (const k of keys) { if (obj && obj[k] != null) return obj[k]; } return null; };
    const meters = [];
    const pushUtil = (label, node) => {
      if (!node || typeof node !== 'object') return;
      const u = pick(node, 'utilization', 'used_percent', 'usedPercent', 'used_percentage');
      const reset = pick(node, 'resets_at', 'resetsAt', 'reset_at');
      if (typeof u === 'number') {
        const left = clampPct(100 - u);
        const resetStr = formatResetTs(reset);
        meters.push({ label, pct: left, text: `${left}% left${resetStr ? ` · ${resetStr}` : ''}`, _reset: reset });
      }
    };
    pushUtil('5-hour session', j.five_hour || j.fiveHour || j['5h']);
    pushUtil('Weekly (all)', j.seven_day || j.sevenDay || j.weekly);
    pushUtil('Weekly (Sonnet)', j.seven_day_sonnet);
    pushUtil('Weekly (Opus)', j.seven_day_opus || j.opus || j.weekly_opus);
    pushUtil('OAuth / Apps', j.seven_day_oauth_apps);
    if (!meters.length) {
      for (const [k, v] of Object.entries(j)) {
        if (v && typeof v === 'object' && typeof v.utilization === 'number') pushUtil(k.replace(/_/g, ' ').slice(0, 22), v);
      }
    }
    if (overage && typeof overage === 'object') {
      const used = overage.used_credits ?? overage.current_spend ?? overage.spent;
      const cap = overage.monthly_credit_limit ?? overage.spend_limit ?? overage.limit;
      if (typeof used === 'number' && typeof cap === 'number' && cap > 0) {
        const left = clampPct(((cap - used) / cap) * 100);
        meters.push({ label: 'Extra usage', pct: left, text: `$${(used / 100).toFixed(2)} / $${(cap / 100).toFixed(2)}`, _reset: null });
      }
    }
    if (meters.length) {
      const worst = Math.min(...meters.map(m => m.pct));
      const firstReset = meters.map(m => m._reset).find(Boolean);
      return {
        status: worst <= 0 ? 'exhausted' : worst < 20 ? 'low' : 'ok',
        percentRemaining: worst,
        headline: worst <= 0 ? 'Limit exhausted' : `${worst}% left (${meters[0].label}: ${meters[0].pct}%)`,
        sub: 'Claude 5h + weekly — live',
        meters: meters.map(({ _reset, ...m }) => m),
        resetText: formatResetTs(firstReset),
      };
    }
    return null;
  } catch { return null; }
}

async function fetchGemini(providerId, updatedAt) {
  const part = `persist:ai-usage-${providerId}`;
  // Navigate directly to gemini.google.com/usage (shows Current usage % + Weekly limit % + reset times)
  const scrapeJs = `(async () => {
    // Poll up to 7s for percentages or progressbars to hydrate
    for (let i = 0; i < 14; i++) {
      const t = document.body ? document.body.innerText : '';
      if (/\\d+\\s?%/.test(t) || document.querySelector('[role="progressbar"]')) break;
      await new Promise(r => setTimeout(r, 500));
    }
    const bars = Array.from(document.querySelectorAll('[role="progressbar"]')).map(el => ({
      now: el.getAttribute('aria-valuenow'),
      max: el.getAttribute('aria-valuemax') || '100',
      label: el.getAttribute('aria-label') || (el.closest('section,div')?.innerText || '').slice(0, 80),
    }));
    return {
      url: location.href,
      title: document.title,
      text: document.body ? document.body.innerText.slice(0, 6000) : '',
      bars,
    };
  })()`;

  const r = await fetchInPage(part, 'https://gemini.google.com/usage', scrapeJs, 32000, 2000);
  const d = r.data;
  const txt = String(d?.text || '');
  const debugStr = d
    ? `url:${d.url} bars:${(d.bars || []).length} txt:${txt.slice(0, 220).replace(/\s+/g, ' ')}`
    : `err:${r.error}`;

  if (d && (/accounts\.google\.com/i.test(String(d.url || '')) || /sign in/i.test(String(d.title || '')))) {
    return { providerId, status: 'disconnected', percentRemaining: null, headline: 'Not logged in', sub: 'Click Log in → sign in with Google → close window.', meters: [], resetText: '', updatedAt, source: 'auth-needed', debug: debugStr };
  }

  const meters = [];
  // 1) Parse percentages from text ("Current usage ... 24% used ... Resets ...", "Weekly limit ... 10% used")
  const re = /(\d{1,3})\s?%\s*(used|remaining|left)?/gi;
  let m;
  while ((m = re.exec(txt)) !== null && meters.length < 4) {
    const val = Number(m[1]);
    if (val > 100) continue;
    const before = txt.slice(Math.max(0, m.index - 80), m.index).replace(/\s+/g, ' ').trim();
    const after = txt.slice(m.index, Math.min(txt.length, m.index + 90)).replace(/\s+/g, ' ').trim();
    const isLeft = /remaining|left/i.test(m[2] || '');
    const left = isLeft ? clampPct(val) : clampPct(100 - val);
    const label = /week/i.test(before) ? 'Weekly limit' : /current|5.?hour|session|daily/i.test(before) ? 'Current (5-hour)' : `Quota ${meters.length + 1}`;
    const resetM = after.match(/resets?\s+[^.\n]{3,45}/i);
    meters.push({ label, pct: left, text: `${left}% left${resetM ? ` · ${resetM[0].trim()}` : ''}` });
  }
  // 2) Fallback: ARIA progressbars
  if (!meters.length && Array.isArray(d?.bars) && d.bars.length) {
    for (const b of d.bars.slice(0, 4)) {
      const now = Number(b.now);
      const max = Number(b.max) || 100;
      if (!isNaN(now) && max > 0) {
        const left = clampPct(100 - (now / max) * 100);
        const label = /week/i.test(b.label) ? 'Weekly limit' : 'Current usage';
        meters.push({ label, pct: left, text: `${left}% left` });
      }
    }
  }

  if (meters.length) {
    const worst = Math.min(...meters.map(x => x.pct));
    const resetMatch = txt.match(/resets?\s+[^\n]{3,60}/i);
    return {
      providerId,
      status: worst <= 0 ? 'exhausted' : worst < 20 ? 'low' : 'ok',
      percentRemaining: worst,
      headline: `${worst}% left (${meters[0].label}: ${meters[0].pct}%)`,
      sub: 'gemini.google.com/usage — live',
      meters,
      resetText: resetMatch ? resetMatch[0].trim() : '',
      updatedAt,
      source: 'scrape',
      debug: debugStr,
    };
  }

  const store = getStore();
  const connected = !!(store.accounts[providerId] || {}).connected;
  return {
    providerId,
    status: connected ? 'error' : 'disconnected',
    percentRemaining: null,
    headline: connected ? 'Logged in — no % found on /usage' : 'Not logged in',
    sub: connected ? 'Click ⓘ to inspect what Google returned, or use Manual.' : 'Click Log in → sign in with Google → close window.',
    meters: [],
    resetText: '',
    updatedAt,
    source: 'none',
    debug: debugStr,
  };
}

function runPowerShell(script, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err) return resolve('');
      resolve(String(stdout || '').trim());
    });
  });
}

function localJsonPost(proto, port, urlPath, headers, bodyObj, timeoutMs = 3500) {
  return new Promise((resolve) => {
    const mod = proto === 'https' ? https : http;
    const payload = JSON.stringify(bodyObj);
    const req = mod.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method: 'POST',
      rejectUnauthorized: false,
      timeout: timeoutMs,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...headers,
      },
    }, (res) => {
      let data = '';
      res.on('data', chunk => { if (data.length < 200000) data += chunk; });
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: data }));
    });
    req.on('error', (e) => resolve({ ok: false, error: String(e.message || e) }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.write(payload);
    req.end();
  });
}

function parseAntigravitySummary(summaryJson, statusJson) {
  const groups = summaryJson?.response?.groups || summaryJson?.groups || [];
  const planName = statusJson?.userStatus?.planStatus?.planInfo?.planName || '';
  const meters = [];
  for (const g of groups) {
    const gName = /gemini/i.test(g.displayName || '') ? 'Gemini' : /claude|gpt/i.test(g.displayName || '') ? 'Claude / GPT' : String(g.displayName || 'Models').slice(0, 14);
    const buckets = Array.isArray(g.buckets) ? g.buckets : [];
    // Show 5h first, then weekly
    const sorted = [...buckets].sort((a, b) => (a.window === '5h' ? -1 : b.window === '5h' ? 1 : 0));
    for (const b of sorted) {
      if (typeof b.remainingFraction !== 'number') continue;
      const pct = clampPct(b.remainingFraction * 100);
      const win = b.window === '5h' ? '5h' : b.window === 'weekly' ? 'Weekly' : (b.window || '');
      const reset = formatResetTs(b.resetTime);
      meters.push({
        label: `${gName} · ${win}`.trim(),
        pct,
        text: `${pct}%${reset ? ` · ${reset}` : ''}`,
        _reset: b.resetTime || null,
      });
    }
  }
  if (!meters.length) return null;
  const worst = Math.min(...meters.map(m => m.pct));
  const firstReset = meters.map(m => m._reset).find(Boolean);
  return {
    status: worst <= 0 ? 'exhausted' : worst < 20 ? 'low' : 'ok',
    percentRemaining: worst,
    headline: `${worst}% left${planName ? ` · ${planName}` : ''}`,
    sub: 'Antigravity — live',
    meters: meters.map(({ _reset, ...m }) => m),
    resetText: formatResetTs(firstReset),
  };
}

async function fetchAntigravity(providerId, updatedAt) {
  const debugBits = [];

  // 1) Primary (Antigravity 2.x): read daemon discovery JSON files in ~/.gemini/antigravity/daemon/hub_*.json
  const daemonDir = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
  try {
    if (fs.existsSync(daemonDir)) {
      const files = fs.readdirSync(daemonDir)
        .filter(f => f.endsWith('.json'))
        .map(f => ({ file: path.join(daemonDir, f), mtime: fs.statSync(path.join(daemonDir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 5);
      debugBits.push(`daemonFiles:${files.length}`);

      for (const entry of files) {
        let info;
        try { info = JSON.parse(fs.readFileSync(entry.file, 'utf-8')); } catch { continue; }
        const token = info.csrfToken || info.csrf_token || '';
        const version = info.lsVersion || '2.38.0';
        const targets = [];
        if (info.httpsPort) targets.push(['https', info.httpsPort]);
        if (info.httpPort) targets.push(['http', info.httpPort]);
        const hdrs = { 'Connect-Protocol-Version': '1', ...(token ? { 'X-Codeium-Csrf-Token': token } : {}) };
        const reqBody = { metadata: { ideName: 'antigravity', extensionName: 'antigravity', ideVersion: version, locale: 'en' } };

        for (const [proto, port] of targets) {
          const sumRes = await localJsonPost(proto, port, '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary', hdrs, reqBody, 2500);
          debugBits.push(`${proto}:${port} sum:${sumRes.status || sumRes.error}`);
          if (sumRes.ok && sumRes.body) {
            try {
              const sumJson = JSON.parse(sumRes.body);
              const statRes = await localJsonPost(proto, port, '/exa.language_server_pb.LanguageServerService/GetUserStatus', hdrs, reqBody, 2000);
              const statJson = statRes.ok && statRes.body ? JSON.parse(statRes.body) : null;
              const parsed = parseAntigravitySummary(sumJson, statJson);
              if (parsed) {
                return { providerId, ...parsed, updatedAt, source: 'api-local', debug: debugBits.join(' | ') };
              }
            } catch {}
          }
          // Fallback to GetUserStatus model configs on same daemon
          const statRes = await localJsonPost(proto, port, '/exa.language_server_pb.LanguageServerService/GetUserStatus', hdrs, reqBody, 2500);
          if (statRes.ok && statRes.body) {
            try {
              const j = JSON.parse(statRes.body);
              const configs = j.userStatus?.cascadeModelConfigData?.clientModelConfigs || [];
              const planName = j.userStatus?.planStatus?.planInfo?.planName || '';
              const byFamily = new Map();
              for (const c of configs) {
                const qi = c.quotaInfo;
                if (!qi || typeof qi.remainingFraction !== 'number') continue;
                const lbl = String(c.label || 'Model');
                if (/image/i.test(lbl)) continue;
                const family = /gemini|neon|argon|carbon|hydrogen|flash/i.test(lbl)
                  ? (/flash/i.test(lbl) ? 'Gemini Flash' : 'Gemini Pro')
                  : /claude/i.test(lbl) ? 'Claude' : /gpt|openai/i.test(lbl) ? 'GPT' : lbl.slice(0, 18);
                const pct = clampPct(qi.remainingFraction * 100);
                const prev = byFamily.get(family);
                if (!prev || pct < prev.pct) byFamily.set(family, { label: family, pct, reset: qi.resetTime || null });
              }
              const meters = Array.from(byFamily.values()).slice(0, 4).map(m => ({
                label: m.label, pct: m.pct, text: `${m.pct}%${m.reset ? ` · ${formatResetTs(m.reset)}` : ''}`, _reset: m.reset,
              }));
              if (meters.length) {
                const worst = Math.min(...meters.map(m => m.pct));
                const firstReset = meters.map(m => m._reset).find(Boolean);
                return { providerId, status: worst <= 0 ? 'exhausted' : worst < 20 ? 'low' : 'ok', percentRemaining: worst, headline: `${worst}% left${planName ? ` · ${planName}` : ''}`, sub: 'Antigravity — live', meters: meters.map(({ _reset, ...m }) => m), resetText: formatResetTs(firstReset), updatedAt, source: 'api-local', debug: debugBits.join(' | ') };
              }
            } catch {}
          }
        }
      }
    }
  } catch (e) { debugBits.push(`daemonErr:${String(e).slice(0, 60)}`); }

  // 2) Legacy fallback: scan process command line for --csrf_token (older Antigravity IDE builds)
  const ps = `
    $procs = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'csrf_token' -and ($_.Name -match 'language_server|antigravity' -or $_.CommandLine -match 'antigravity') }
    $out = foreach ($p in $procs) {
      $ports = @(Get-NetTCPConnection -OwningProcess $p.ProcessId -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort -Unique)
      [PSCustomObject]@{ pid = $p.ProcessId; name = $p.Name; cmd = $p.CommandLine; ports = $ports }
    }
    $out | ConvertTo-Json -Depth 4 -Compress
  `;
  const raw = await runPowerShell(ps);
  let procs = [];
  try {
    if (raw) {
      const parsed = JSON.parse(raw);
      procs = Array.isArray(parsed) ? parsed : [parsed];
    }
  } catch {}
  debugBits.push(`legacyProcs:${procs.length}`);

  const reqBody = { metadata: { ideName: 'antigravity', extensionName: 'antigravity', ideVersion: 'unknown', locale: 'en' } };
  for (const p of procs) {
    const cmd = String(p.cmd || '');
    const tokM = cmd.match(/--csrf_token[=\s]+["']?([^\s"']+)/i) || cmd.match(/--extension_server_csrf_token[=\s]+["']?([^\s"']+)/i);
    const token = tokM ? tokM[1] : '';
    const ports = Array.isArray(p.ports) ? p.ports : (p.ports ? [p.ports] : []);
    for (const port of ports) {
      const hdrs = { 'Connect-Protocol-Version': '1', ...(token ? { 'X-Codeium-Csrf-Token': token } : {}) };
      for (const proto of ['https', 'http']) {
        const r = await localJsonPost(proto, port, '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary', hdrs, reqBody, 2500);
        if (r.ok && r.body) {
          try {
            const parsed = parseAntigravitySummary(JSON.parse(r.body), null);
            if (parsed) return { providerId, ...parsed, updatedAt, source: 'api-local', debug: debugBits.join(' | ') };
          } catch {}
        }
      }
    }
  }

  return {
    providerId,
    status: 'disconnected',
    percentRemaining: null,
    headline: 'Antigravity not running',
    sub: 'Open Antigravity to auto-read live quotas.',
    meters: [],
    resetText: '',
    updatedAt,
    source: 'none',
    debug: debugBits.join(' | '),
  };
}

async function fetchGeneric(provider, providerId, updatedAt) {
  if (!provider || !provider.usageUrl) return { providerId, status: 'disconnected', percentRemaining: null, headline: 'No usage URL', sub: '', meters: [], resetText: '', updatedAt, source: 'none' };
  const r = await scrapeViaHiddenWindow(`persist:ai-usage-${providerId}`, provider.usageUrl, `(() => document.body ? document.body.innerText.slice(0,4000) : '')()`);
  const txt = String((r && r.data) || '');
  if (txt && txt.length > 100) return { providerId, status: 'ok', percentRemaining: null, headline: 'Connected (generic)', sub: txt.slice(0, 160).replace(/\\s+/g, ' '), meters: [], resetText: '', updatedAt, source: 'scrape' };
  return { providerId, status: 'disconnected', percentRemaining: null, headline: 'Not connected', sub: `Log in via ${provider.loginUrl}`, meters: [], resetText: '', updatedAt, source: 'none' };
}

let lastResults = {};
async function refreshProvider(providerId) {
  const data = await fetchUsage(providerId);
  lastResults[providerId] = data;
  const store = getStore();
  store.accounts[providerId] = { ...(store.accounts[providerId] || {}), providerId, lastUsage: data };
  persist();
  if (popup) popup.webContents.send('usage-updated', data);
  updateTrayTooltip();
  return data;
}
async function refreshAll() {
  const out = [];
  for (const p of visibleProviders()) out.push(await refreshProvider(p.id));
  return out;
}

function updateTrayTooltip() {
  if (!tray) return;
  const parts = visibleProviders().map(p => {
    const r = lastResults[p.id];
    if (!r) return `${p.name}: —`;
    if (r.percentRemaining != null) return `${p.name}: ${r.percentRemaining}% left`;
    return `${p.name}: ${r.headline}`;
  });
  tray.setToolTip('AI Usage\n' + parts.join('\n').slice(0, 240));
}

// ---------- IPC ----------
function setupIpc() {
  ipcMain.handle('get-state', async () => {
    const store = getStore();
    // never leak sealed keys in full; only presence flag
    const accounts = {};
    for (const p of allProviders()) {
      const a = store.accounts[p.id] || {};
      accounts[p.id] = { ...a, hasApiKey: !!(a.apiKeySealed && unseal(a.apiKeySealed)), apiKeySealed: undefined };
    }
    return {
      providers: allProviders(),
      hiddenProviders: Array.isArray(store.hiddenProviders) ? store.hiddenProviders : [],
      accounts,
      settings: store.settings,
      lastResults,
    };
  });
  ipcMain.handle('toggle-provider', async (e, { providerId, enabled }) => {
    const store = getStore();
    const cur = new Set(Array.isArray(store.hiddenProviders) ? store.hiddenProviders : []);
    if (enabled) cur.delete(providerId);
    else cur.add(providerId);
    store.hiddenProviders = Array.from(cur);
    persist();
    updateTrayTooltip();
    if (enabled) refreshProvider(providerId).catch(() => {});
    return store.hiddenProviders;
  });
  ipcMain.handle('refresh', async (e, providerId) => {
    if (providerId) return refreshProvider(providerId);
    return refreshAll();
  });
  ipcMain.handle('login', async (e, providerId) => { await openLogin(providerId); return true; });
  ipcMain.handle('logout', async (e, providerId) => {
    const ses = session.fromPartition(`persist:ai-usage-${providerId}`);
    await ses.clearStorageData({});
    const store = getStore();
    store.accounts[providerId] = { ...(store.accounts[providerId] || {}), connected: false, lastUsage: undefined };
    delete lastResults[providerId];
    persist();
    if (popup) popup.webContents.send('accounts-changed');
    updateTrayTooltip();
    return true;
  });
  ipcMain.handle('save-apikey', async (e, { providerId, apiKey, orgId }) => {
    const store = getStore();
    store.accounts[providerId] = { ...(store.accounts[providerId] || {}), providerId, apiKeySealed: seal(apiKey || ''), orgId: orgId || '', connected: !!apiKey };
    persist();
    const data = await refreshProvider(providerId);
    return data;
  });
  ipcMain.handle('save-manual', async (e, { providerId, manual }) => {
    const store = getStore();
    store.accounts[providerId] = { ...(store.accounts[providerId] || {}), providerId, manual: manual || null, connected: true };
    persist();
    return refreshProvider(providerId);
  });
  ipcMain.handle('save-settings', async (e, settings) => {
    const store = getStore();
    store.settings = { ...store.settings, ...settings };
    persist();
    applySettings();
    return store.settings;
  });
  ipcMain.handle('add-provider', async (e, custom) => {
    const store = getStore();
    const id = 'custom-' + Date.now().toString(36);
    const loginUrl = (custom.loginUrl || '').trim();
    const usageUrl = (custom.usageUrl || loginUrl).trim();
    const entry = {
      id,
      name: (custom.name || 'Custom').trim(),
      color: custom.color || '#38BDF8',
      loginUrl,
      usageUrl,
      help: loginUrl ? 'Custom provider' : 'Manual usage meter',
      authType: loginUrl ? 'cookie' : 'manual',
    };
    store.customProviders = [...(store.customProviders || []), entry];
    persist();
    updateTrayTooltip();
    return entry;
  });
  ipcMain.handle('remove-provider', async (e, providerId) => {
    const store = getStore();
    store.customProviders = (store.customProviders || []).filter(p => p.id !== providerId);
    store.hiddenProviders = (store.hiddenProviders || []).filter(id => id !== providerId);
    delete store.accounts[providerId];
    delete lastResults[providerId];
    persist();
    updateTrayTooltip();
    return true;
  });
  ipcMain.handle('open-external', async (e, url) => { await shell.openExternal(url); return true; });
}

let refreshTimer = null;
function applySettings() {
  const { settings } = getStore();
  try { app.setLoginItemSettings({ openAtLogin: !!settings.launchAtLogin }); } catch {}
  if (refreshTimer) clearInterval(refreshTimer);
  const mins = Math.max(5, Number(settings.refreshMinutes || 15));
  refreshTimer = setInterval(() => { refreshAll().catch(() => {}); }, mins * 60 * 1000);
}

// ---------- App lifecycle ----------
app.whenReady().then(async () => {
  setupIpc();
  createPopup();

  tray = new Tray(makeTrayIcon());
  const ctx = Menu.buildFromTemplate([
    { label: 'Show usage', click: () => togglePopup() },
    { label: 'Refresh all', click: () => refreshAll() },
    { type: 'separator' },
    { label: 'Quit', click: () => { isQuitting = true; app.quit(); } },
  ]);
  tray.setToolTip('AI Usage — Claude · ChatGPT · OpenCode · Gemini · Antigravity');
  tray.setContextMenu(ctx);
  tray.on('click', () => togglePopup());

  applySettings();
  // initial load (don't block tray)
  setTimeout(() => refreshAll().catch(() => {}), 1500);

  // macOS re-activate guard (harmless on Windows)
  app.on('activate', () => { if (popup) popup.show(); });
});

app.on('window-all-closed', (e) => { e.preventDefault(); });
app.on('before-quit', () => { isQuitting = true; });
