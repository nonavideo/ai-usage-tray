let STATE = { providers: [], hiddenProviders: [], accounts: {}, settings: {}, lastResults: {} };
const openDrawers = new Set();
const openDebugs = new Set();

const SWATCH_COLORS = ['#38BDF8', '#22C55E', '#F59E0B', '#EC4899', '#A855F7', '#D97757'];
let selectedColor = SWATCH_COLORS[0];

const $ = (s) => document.querySelector(s);

function hiddenSet() {
  return new Set(Array.isArray(STATE.hiddenProviders) ? STATE.hiddenProviders : []);
}

async function boot() {
  renderColorSwatches();
  STATE = await window.aiUsage.getState();
  renderAll();

  window.aiUsage.onUsageUpdated((data) => {
    STATE.lastResults[data.providerId] = data;
    renderCards();
    renderUpdated();
  });
  window.aiUsage.onAccountsChanged(async () => {
    STATE = await window.aiUsage.getState();
    renderAll();
  });

  $('#refreshAll').onclick = async () => {
    $('#subtitle').textContent = 'refreshing…';
    await window.aiUsage.refresh();
    STATE = await window.aiUsage.getState();
    renderAll();
  };
  $('#openSettings').onclick = () => {
    $('#dashboardView').hidden = true;
    $('#settingsView').hidden = false;
  };
  $('#backBtn').onclick = () => {
    $('#settingsView').hidden = true;
    $('#dashboardView').hidden = false;
  };
  $('#refreshMinutes').onchange = saveGeneral;
  $('#launchAtLogin').onchange = saveGeneral;
  $('#notifyAtLow').onchange = saveGeneral;

  $('#addProviderBtn').onclick = async () => {
    const name = $('#customName').value.trim();
    const loginUrl = $('#customLogin').value.trim();
    const usageUrl = $('#customUsage').value.trim() || loginUrl;
    if (!name) { alert('Meter name is required'); return; }
    await window.aiUsage.addProvider({ name, loginUrl, usageUrl, color: selectedColor });
    $('#customName').value = '';
    $('#customLogin').value = '';
    $('#customUsage').value = '';
    STATE = await window.aiUsage.getState();
    renderAll();
  };
}

function renderColorSwatches() {
  const el = $('#colorSwatches');
  if (!el) return;
  el.innerHTML = '';
  for (const c of SWATCH_COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'swatch' + (c === selectedColor ? ' active' : '');
    b.style.background = c;
    b.title = c;
    b.onclick = () => {
      selectedColor = c;
      renderColorSwatches();
    };
    el.appendChild(b);
  }
}

async function saveGeneral() {
  await window.aiUsage.saveSettings({
    refreshMinutes: Number($('#refreshMinutes').value),
    launchAtLogin: $('#launchAtLogin').checked,
    notifyAtLow: $('#notifyAtLow').checked,
  });
}

function barColor(pct, status) {
  if (status === 'disconnected') return '#525252';
  if (status === 'error' || status === 'exhausted' || (pct != null && pct <= 15)) return '#ef4444';
  if (status === 'low' || (pct != null && pct <= 35)) return '#eab308';
  return '#22c55e';
}

function renderAll() {
  $('#refreshMinutes').value = String(STATE.settings.refreshMinutes || 15);
  $('#launchAtLogin').checked = !!STATE.settings.launchAtLogin;
  $('#notifyAtLow').checked = STATE.settings.notifyAtLow !== false;
  renderCards();
  renderSettingsAccounts();
  renderUpdated();
}

function renderUpdated() {
  const hidden = hiddenSet();
  const visibleResults = Object.entries(STATE.lastResults || {})
    .filter(([id]) => !hidden.has(id))
    .map(([, r]) => r);
  const times = visibleResults.map(r => r?.updatedAt).filter(Boolean).sort();
  $('#lastUpdated').textContent = times.length
    ? 'Updated ' + new Date(times[times.length - 1]).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : 'Ready';
  const low = visibleResults.find(r => r && (r.status === 'low' || r.status === 'exhausted'));
  $('#subtitle').textContent = low ? `${low.providerId} ${low.status}` : '';
}

async function handleAction(p, acct, act) {
  if (act === 'login') await window.aiUsage.login(p.id);
  if (act === 'usage' && p.usageUrl) await window.aiUsage.openExternal(p.usageUrl);
  if (act === 'logout') {
    await window.aiUsage.logout(p.id);
    STATE = await window.aiUsage.getState();
    renderAll();
  }
  if (act === 'hide') {
    await window.aiUsage.toggleProvider({ providerId: p.id, enabled: false });
    openDrawers.delete(p.id);
    STATE = await window.aiUsage.getState();
    renderAll();
  }
  if (act === 'remove') {
    if (confirm(`Remove "${p.name}"?`)) {
      await window.aiUsage.removeProvider(p.id);
      openDrawers.delete(p.id);
      STATE = await window.aiUsage.getState();
      renderAll();
    }
  }
  if (act === 'clear-manual') {
    await window.aiUsage.saveManual({ providerId: p.id, manual: null });
    STATE = await window.aiUsage.getState();
    renderAll();
  }
  if (act === 'apikey') {
    const key = prompt('OpenCode API key (encrypted on this PC):', '');
    if (key === null) return;
    const orgId = prompt('Org ID (optional):', acct.orgId || '') || '';
    await window.aiUsage.saveApiKey({ providerId: p.id, apiKey: key, orgId });
    STATE = await window.aiUsage.getState();
    renderAll();
  }
  if (act === 'manual') {
    const limit = prompt('Total limit (e.g. 100):', acct.manual?.limit ?? '100');
    if (limit === null) return;
    const used = prompt('Used so far (e.g. 30):', acct.manual?.used ?? '0');
    if (used === null) return;
    const label = prompt('Label (e.g. Messages):', acct.manual?.label ?? 'Usage') || 'Usage';
    await window.aiUsage.saveManual({ providerId: p.id, manual: { limit: Number(limit), used: Number(used), label } });
    STATE = await window.aiUsage.getState();
    renderAll();
  }
}

function renderCards() {
  const el = $('#cards');
  el.innerHTML = '';
  const hidden = hiddenSet();
  const visible = STATE.providers.filter(p => !hidden.has(p.id));

  if (!visible.length) {
    el.innerHTML = `
      <div class="empty-state">
        <p>No usage meters enabled.</p>
        <button id="emptySettingsBtn" class="btn primary">Manage meters</button>
      </div>`;
    $('#emptySettingsBtn').onclick = () => {
      $('#dashboardView').hidden = true;
      $('#settingsView').hidden = false;
    };
    return;
  }

  for (const p of visible) {
    const acct = STATE.accounts[p.id] || {};
    const r = (STATE.lastResults || {})[p.id] || acct.lastUsage;
    const pct = r?.percentRemaining;
    const status = r?.status || (acct.connected ? 'error' : 'disconnected');
    const isConnected = (!!acct.connected || r?.source === 'api-local' || r?.source === 'api-in-page' || r?.source === 'apikey' || r?.source === 'manual') && status !== 'disconnected';
    const meters = r?.meters || [];
    const stats = r?.stats || [];
    const isCustom = p.id.startsWith('custom-');
    const hasLogin = p.authType !== 'local' && p.authType !== 'manual' && !!p.loginUrl;

    let rightVal = '';
    if (pct != null) rightVal = `${pct}%`;
    else if (r?.headline && /\$\d/.test(r.headline)) rightVal = r.headline.match(/\$[0-9]+(?:\.[0-9]{1,2})?/)[0];

    const metersHtml = meters.map(m => `
      <div>
        <div class="meter-row">
          <span class="meter-label">${escapeHtml(m.label)}</span>
          <span class="meter-val">${escapeHtml(m.text)}</span>
        </div>
        ${typeof m.pct === 'number' ? `<div class="mini-bar"><div style="width:${m.pct}%;background:${barColor(m.pct, m.pct <= 0 ? 'exhausted' : m.pct <= 35 ? 'low' : 'ok')}"></div></div>` : ''}
      </div>`).join('');

    const statsHtml = stats.map(s => `
      <div class="stat-row${s.subtle ? ' subtle' : ''}">
        <span class="stat-label">${escapeHtml(s.label)}</span>
        <span class="stat-val">${escapeHtml(s.value)}</span>
      </div>`).join('');

    const showQuickLogin = !isConnected && pct == null && !meters.length && !stats.length;
    const drawerOpen = openDrawers.has(p.id);
    const debugOpen = openDebugs.has(p.id);

    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <div class="card-top">
        <div class="card-name">
          <span class="dot" style="background:${isConnected || pct != null || stats.length ? p.color : '#444'}"></span>
          <strong>${escapeHtml(p.name)}</strong>
        </div>
        <div class="card-right">
          ${rightVal ? `<span class="pct-val" style="color:${barColor(pct, status)}">${escapeHtml(rightVal)}</span>` : ''}
          <button class="icon-btn" data-act="refresh" title="Refresh">⟳</button>
          <button class="icon-btn" data-act="more" title="Options">⋯</button>
        </div>
      </div>

      ${pct != null && meters.length <= 1 ? `<div class="bar"><div style="width:${pct}%;background:${barColor(pct, status)}"></div></div>` : ''}

      ${meters.length ? `<div class="meters">${metersHtml}</div>` : ''}

      ${stats.length ? `<div class="stats${meters.length ? ' has-sep' : ''}">${statsHtml}</div>` : ''}

      ${!meters.length && !stats.length && !showQuickLogin ? `
        <div class="card-meta">
          <span class="status-text">${escapeHtml(r?.headline || 'Connected')}</span>
          ${r?.resetText ? `<span>${escapeHtml(r.resetText)}</span>` : ''}
        </div>` : ''}

      ${showQuickLogin ? `
        <div class="quick-row">
          <span class="quick-hint">${escapeHtml(r?.headline || (p.authType === 'local' ? 'Open Antigravity IDE' : p.authType === 'manual' ? 'Manual meter' : 'Not connected'))}</span>
          ${p.authType === 'local'
            ? `<button class="btn" data-act="refresh-btn">Scan</button>`
            : p.authType === 'manual'
              ? `<button class="btn primary" data-act="manual">Set limit</button>`
              : `<button class="btn primary" data-act="login">Log in</button>`}
        </div>` : ''}

      <div class="drawer" ${drawerOpen ? '' : 'hidden'}>
        ${hasLogin ? `<button class="btn" data-act="login">${isConnected ? 'Re-login' : 'Log in'}</button>` : ''}
        ${p.id === 'opencode' ? `<button class="btn" data-act="apikey">API key</button>` : ''}
        <button class="btn" data-act="manual">${acct.manual ? 'Edit manual' : 'Manual'}</button>
        ${acct.manual ? `<button class="btn" data-act="clear-manual">Use auto</button>` : ''}
        ${p.usageUrl ? `<button class="btn" data-act="usage">Open site</button>` : ''}
        ${r?.debug ? `<button class="btn" data-act="debug">Debug</button>` : ''}
        ${isConnected && hasLogin ? `<button class="btn danger" data-act="logout">Log out</button>` : ''}
        ${isCustom
          ? `<button class="btn danger" data-act="remove">Remove</button>`
          : `<button class="btn" data-act="hide">Hide</button>`}
      </div>

      ${r?.debug ? `<pre class="debug" ${debugOpen ? '' : 'hidden'}>${escapeHtml(r.debug)}</pre>` : ''}
    `;

    const doRefresh = async () => {
      const btn = card.querySelector('[data-act="refresh"]');
      if (btn) btn.textContent = '…';
      await window.aiUsage.refresh(p.id);
      STATE = await window.aiUsage.getState();
      renderAll();
    };

    card.querySelector('[data-act="refresh"]').onclick = doRefresh;
    const scanBtn = card.querySelector('[data-act="refresh-btn"]');
    if (scanBtn) scanBtn.onclick = doRefresh;

    card.querySelector('[data-act="more"]').onclick = () => {
      if (openDrawers.has(p.id)) openDrawers.delete(p.id);
      else openDrawers.add(p.id);
      const dr = card.querySelector('.drawer');
      if (dr) dr.hidden = !openDrawers.has(p.id);
    };

    const dbgBtn = card.querySelector('[data-act="debug"]');
    if (dbgBtn) {
      dbgBtn.onclick = () => {
        if (openDebugs.has(p.id)) openDebugs.delete(p.id);
        else openDebugs.add(p.id);
        const pre = card.querySelector('.debug');
        if (pre) pre.hidden = !openDebugs.has(p.id);
      };
    }

    card.querySelectorAll('button').forEach(b => {
      const act = b.dataset.act;
      if (!act || act === 'refresh' || act === 'refresh-btn' || act === 'more' || act === 'debug') return;
      b.onclick = () => handleAction(p, acct, act);
    });

    el.appendChild(card);
  }
}

function renderSettingsAccounts() {
  const el = $('#settingsAccounts');
  el.innerHTML = '';
  const hidden = hiddenSet();

  for (const p of STATE.providers) {
    const acct = STATE.accounts[p.id] || {};
    const enabled = !hidden.has(p.id);
    const isCustom = p.id.startsWith('custom-');
    const hasLogin = p.authType !== 'local' && p.authType !== 'manual' && !!p.loginUrl;

    const div = document.createElement('div');
    div.className = 'acct' + (enabled ? '' : ' is-hidden');
    div.innerHTML = `
      <div class="acct-head">
        <span class="acct-name">
          <span class="dot" style="background:${p.color}"></span>
          <span>${escapeHtml(p.name)}</span>
        </span>
        <div class="acct-right">
          <span class="acct-state">${!enabled ? 'hidden' : acct.connected ? 'connected' : p.authType === 'local' ? 'local' : p.authType === 'manual' ? 'manual' : 'off'}</span>
          <label class="switch" title="${enabled ? 'Hide meter' : 'Show meter'}">
            <input type="checkbox" ${enabled ? 'checked' : ''} />
            <span class="slider"></span>
          </label>
        </div>
      </div>
      ${enabled ? `
        <div class="acct-btns">
          ${hasLogin ? `<button class="btn" data-a="login">${acct.connected ? 'Re-login' : 'Log in'}</button>` : ''}
          ${p.id === 'opencode' ? `<button class="btn" data-a="apikey">${acct.hasApiKey ? 'API key ✓' : 'API key'}</button>` : ''}
          <button class="btn" data-a="manual">Manual</button>
          ${p.usageUrl ? `<button class="btn" data-a="usage">Site</button>` : ''}
          ${acct.connected && hasLogin ? `<button class="btn danger" data-a="logout">Log out</button>` : ''}
          ${isCustom ? `<button class="btn danger" data-a="remove">Remove</button>` : ''}
        </div>` : (isCustom ? `<div class="acct-btns"><button class="btn danger" data-a="remove">Remove</button></div>` : '')}
    `;

    div.querySelector('input[type="checkbox"]').onchange = async (e) => {
      await window.aiUsage.toggleProvider({ providerId: p.id, enabled: e.target.checked });
      STATE = await window.aiUsage.getState();
      renderAll();
    };

    div.querySelectorAll('button').forEach(b => {
      b.onclick = () => handleAction(p, acct, b.dataset.a);
    });
    el.appendChild(div);
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

boot();
