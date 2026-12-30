'use strict';
const PROVIDERS = [
  { site:'google-ai-mode', name:'Google AI Mode', api:'google-rapi', },
  { site:'chatgpt-web',    name:'ChatGPT',        api:'openai-rapi', },
  { site:'claude-web',     name:'Claude',         api:'claude-rapi', },
  { site:'grok-web',       name:'Grok',           api:'grok-rapi',   },
  { site:'meta-web',       name:'Meta AI',        api:'meta-rapi',   },
];
const hasChrome = (typeof chrome !== 'undefined') && chrome.runtime && chrome.runtime.sendMessage;
const $ = (id) => document.getElementById(id);
let port = 8765;
const httpUrl = () => 'http://127.0.0.1:' + port;

function setServer(ok, text) {
  const pill = $('serverPill');
  pill.className = 'server-pill ' + (ok ? 'ok' : 'bad');
  pill.querySelector('.dot').className = 'dot ' + (ok ? 'on' : 'off');
  $('serverText').textContent = text;
}

function renderProviders(onlineSites, busySites) {
  const list = $('provList');
  list.innerHTML = '';
  let online = 0;
  for (const p of PROVIDERS) {
    const isOn = onlineSites.has(p.site);
    const isBusy = isOn && busySites.has(p.site);
    if (isOn) online++;
    const state = isOn ? (isBusy ? 'busy' : 'on') : 'off';
    const label = isOn ? (isBusy ? 'busy' : 'online') : 'offline';
    const row = document.createElement('div');
    row.className = 'prov';
    row.innerHTML =
      '<span class="dot ' + state + '"></span>' +
      '<span class="prov-name">' + p.name + '</span>' +
      '<span class="prov-api">' + p.api + '</span>' +
      '<span class="prov-status ' + state + '">' + label + '</span>';
    list.appendChild(row);
  }
  $('provCount').textContent = online + ' / ' + PROVIDERS.length + ' online';
}

function fillSelect() {
  const sel = $('provSelect');
  sel.innerHTML = '';
  for (const p of PROVIDERS) {
    const o = document.createElement('option');
    o.value = p.api; o.textContent = p.name;
    sel.appendChild(o);
  }
}

async function refresh() {
  let health = null;
  try {
    const r = await fetch(httpUrl() + '/health', { cache:'no-store' });
    health = await r.json();
  } catch (e) { health = null; }

  if (health) {
    $('serverDown').hidden = true;
    const n = health.bridges || 0;
    setServer(true, n === 0 ? 'no bridge' : n + (n === 1 ? ' bridge' : ' bridges'));
    const sites = new Set(), busy = new Set();
    for (const b of (health.bridge_list || [])) {
      for (const s of (b.sites || [])) { sites.add(s); if (b.busy) busy.add(s); }
    }
    for (const s of (health.providers || [])) sites.add(s);
    renderProviders(sites, busy);
    const v = (health.bridge_list || [])[0];
    if (v && v.v) $('ver').textContent = 'v' + v.v;
  } else {
    setServer(false, 'server offline');
    renderProviders(new Set(), new Set());
    $('serverDown').hidden = false;
  }

  if (hasChrome) {
    try {
      chrome.runtime.sendMessage({ kind:'rb-status' }, (st) => {
        if (chrome.runtime.lastError || !st) return;
        if (st.wsState !== 'connected') setServer(false, 'bridge ' + st.wsState);
      });
    } catch (e) { /* preview */ }
    try {
      chrome.storage.local.get(['rb_status'], (s) => {
        const a = s.rb_status;
        if (a && a.lastJob) {
          const j = a.lastJob;
          const el = $('answer');
          if (el && !el.hidden && el.classList.contains('ok')) return;
        }
      });
    } catch (e) { /* preview */ }
  }
}

$('copyBtn').addEventListener('click', () => {
  const text = $('codeBlock').innerText;
  const done = () => { $('copyBtn').textContent = 'Copied ✓';
    setTimeout(() => { $('copyBtn').textContent = 'Copy'; }, 1500); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(done);
  } else { done(); }
});

$('askBtn').addEventListener('click', async () => {
  const q = $('q').value.trim();
  if (!q) return;
  const prov = $('provSelect').value;
  const ans = $('answer');
  ans.hidden = false;
  ans.className = 'answer loading';
  ans.textContent = 'Asking ' + prov + ' — the bridge is driving a chat tab…';
  $('askBtn').disabled = true;
  $('elapsed').textContent = '';
  const t0 = Date.now();
  try {
    const r = await fetch(httpUrl() + '/ask', {
      method:'POST', headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ prompt:q, provider:prov, timeout:240 }),
    });
    const j = await r.json();
    if (j.ok) { ans.className = 'answer ok'; ans.textContent = j.answer; }
    else { ans.className = 'answer err'; ans.textContent = 'Error ' + r.status + ': ' + (j.error || 'unknown'); }
  } catch (e) {
    ans.className = 'answer err';
    ans.textContent = 'Request failed: ' + e.message + ' — is the server running?';
  }
  $('elapsed').textContent = ((Date.now() - t0) / 1000).toFixed(1) + 's';
  $('askBtn').disabled = false;
});

$('installSkillBtn').addEventListener('click', async () => {
  const out = $('skillOut');
  out.hidden = false;
  out.className = 'answer loading';
  out.textContent = 'Asking the local server to install the skill into Hermes…';
  $('installSkillBtn').disabled = true;
  try {
    const r = await fetch(httpUrl() + '/install-skill', { method: 'POST' });
    const j = await r.json();
    if (j.ok) {
      out.className = 'answer ok';
      out.textContent = (j.message || 'Skill installed.') + (j.installed_to ? '\n→ ' + j.installed_to : '');
    } else {
      out.className = 'answer err';
      out.textContent = (j.error || 'Install failed.') + (j.manual ? '\n\n' + j.manual : '');
    }
  } catch (e) {
    out.className = 'answer err';
    out.textContent = 'Could not reach the server: ' + e.message + ' — is ReverseBridge running?';
  }
  $('installSkillBtn').disabled = false;
});

function loadCfg() {
  if (!hasChrome) return Promise.resolve();
  return new Promise((res) => {
    try {
      chrome.storage.local.get(['rb_cfg'], (r) => {
        const c = Object.assign({ port:8765 }, (r && r.rb_cfg) || {});
        port = c.port || 8765;
        $('port').value = port;
        res();
      });
    } catch (e) { res(); }
  });
}

$('saveBtn').addEventListener('click', () => {
  const p = parseInt($('port').value, 10);
  if (!p || p < 1 || p > 65534) { $('saveMsg').textContent = 'bad port'; return; }
  port = p;
  const msg = () => { $('saveMsg').textContent = 'saved ✓';
    setTimeout(() => { $('saveMsg').textContent = ''; }, 2000); };
  if (hasChrome) {
    try { chrome.storage.local.set({ rb_cfg:{ port:p } }, msg); return; } catch (e) {}
  }
  msg();
});

// ---- TOS acknowledgment (dismissible warning) ----
function initTos() {
  const show = () => { const o = document.getElementById('tosOverlay'); if (o) o.hidden = false; };
  if (hasChrome) {
    try {
      chrome.storage.local.get(['rb_ack_tos'], (r) => {
        if (chrome.runtime.lastError) { show(); return; }
        if (!(r && r.rb_ack_tos)) show();
      });
      return;
    } catch (e) { /* fall through to show */ }
  }
  show(); // preview / no-chrome fallback
}
(function wireTos() {
  const ok = document.getElementById('tosOk');
  if (ok) ok.addEventListener('click', () => {
    const o = document.getElementById('tosOverlay');
    if (o) o.hidden = true;
    if (hasChrome) { try { chrome.storage.local.set({ rb_ack_tos: true }); } catch (e) {} }
  });
})();

fillSelect();
initTos();
loadCfg().then(() => { refresh(); setInterval(refresh, 3000); });