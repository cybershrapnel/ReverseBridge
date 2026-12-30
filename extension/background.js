// ReverseBridge — background service worker.
// Owns the WebSocket to the local ReverseBridge server and relays jobs to the
// Google-tab page agent (content.js). The WS lives here (not in the content
// script) so the page's CSP can never block it, and so the bridge survives
// regardless of what Google does to the page.
'use strict';

const DEFAULT_PORT = 8765;
let port = DEFAULT_PORT;
let ws = null;
let wsState = 'connecting';
let lastError = '';
let retryTimer = null;
let retryDelay = 2000;

const LOG = (...a) => console.log('[ReverseBridge]', ...a);
// Safety net: an unhandled rejection in an MV3 worker can terminate it
// (crash-looping the whole bridge). Surface it in the log instead.
self.addEventListener('unhandledrejection', (e) => {
  LOG('unhandled rejection:', e && e.reason);
});
const wsUrl = () => `ws://127.0.0.1:${port + 1}`;

// Results/acks that arrive before the socket is ready (worker just woke,
// mid-reconnect) are queued and flushed on open — never silently dropped.
let sendQueue = [];
function wsSend(obj) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); return true; }
    catch (e) { lastError = 'ws send failed: ' + e.message; }
  }
  sendQueue.push(obj);
  if (sendQueue.length > 20) sendQueue.shift();
  return false;
}

async function connect() {
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  wsState = 'connecting';
  try {
    ws = new WebSocket(wsUrl());
  } catch (e) {
    lastError = e.message;
    ws = null;
    scheduleReconnect();
    return;
  }
  ws.onopen = () => {
    wsState = 'connected';
    retryDelay = 2000;
    lastError = '';
    LOG('connected to', wsUrl());
    wsSend({ type: 'hello', role: 'bridge', sites: Object.keys(SITES), client: 'reversebridge-bg', v: '0.2.20' });
    const q = sendQueue; sendQueue = [];
    for (const o of q) wsSend(o);
    if (q.length) LOG('flushed', q.length, 'queued message(s)');
  };
  ws.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.type === 'ping') { wsSend({ type: 'pong' }); return; }
    if (m.type === 'ask') { handleAsk(m).catch((e) => LOG('handleAsk error:', e)); return; }
    // 'result'/'error' acks from server: nothing to do
  };
  ws.onclose = () => {
    wsState = 'disconnected';
    ws = null;
    scheduleReconnect();
  };
  ws.onerror = () => {
    lastError = 'websocket error (is reverse_api.py running?)';
  };
}

function scheduleReconnect() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => { retryTimer = null; connect(); }, retryDelay);
  retryDelay = Math.min(Math.round(retryDelay * 1.7), 30000);
}

// ---- durable dispatch ----
// MV3 workers can die between receiving an ask and the content agent acking
// it. Persist in-flight jobs in chrome.storage; retry on every wake (startup
// or alarm) until the agent acks or we give up.
const inflightKey = (id) => 'rb_inflight_' + id;

// Site registry: provider site -> where its tabs live + the URL to open for
// self-heal. Adding a provider = one entry here + a content script + manifest.
const SITES = {
  'google-ai-mode': {
    urls: ['https://*.google.com/*', 'https://google.com/*'],
    home: 'https://www.google.com/',
  },
  'chatgpt-web': {
    urls: ['https://chatgpt.com/*'],
    home: 'https://chatgpt.com/',
  },
  'claude-web': {
    urls: ['https://claude.ai/*', 'https://www.claude.ai/*'],
    home: 'https://claude.ai/new',
  },
  'grok-web': {
    urls: ['https://grok.com/*', 'https://*.grok.com/*'],
    home: 'https://grok.com/',
  },
  'meta-web': {
    urls: ['https://meta.ai/*', 'https://www.meta.ai/*'],
    home: 'https://meta.ai/',
    activeHeal: true,  // meta.ai doesn't render its UI in a background tab
  },
};

function siteOf(job) {
  const s = (job && job.site) || '';
  return SITES[s] ? s : 'google-ai-mode';  // unknown/missing provider -> google default
}

function siteCfg(job) {
  return SITES[siteOf(job)];
}

async function tabsFor(cfg) {
  try { return await chrome.tabs.query({ url: cfg.urls }); } catch (e) { return []; }
}

// Returns true when the content agent acked the job, false when it did not
// (the alarm/durable-retry loop will try again).
async function tryDispatch(job) {
  const site = siteOf(job);
  const cfg = SITES[site];
  const wanted = { job_id: job.job_id, prompt: job.prompt, site };
  const send = (tabId) => chrome.tabs.sendMessage(tabId, { kind: 'rb-job', job: wanted });

  // 1) A live agent already present? Prefer the last tab we successfully
  //    dispatched to (its agent stays alive between jobs — avoids opening a
  //    new tab on every job), then any other tab of this site.
  const tabs = await tabsFor(cfg);
  let lastGood = null;
  try { lastGood = (await chrome.storage.local.get(['rb_last_tab'])).rb_last_tab; } catch (e) { /* ignore */ }
  const ordered = [];
  const lg = (lastGood && lastGood.site === site) ? tabs.find(t => t.id === lastGood.id) : null;
  if (lg) ordered.push(lg);
  for (const t of tabs) if (t !== lg && !t.discarded) ordered.push(t);
  for (const t of ordered) {
    try {
      const ack = await send(t.id);
      if (ack && ack.ok) {
        LOG('job', job.job_id, '-> tab', t.id);
        try { chrome.storage.local.set({ rb_last_tab: { id: t.id, site } }); } catch (e) { /* ignore */ }
        return true;
      }
      LOG('agent refused:', ack && ack.error);
    } catch (e) { /* no live listener on this tab — try the next one */ }
  }

  // 2) Self-heal: open a FRESH tab for this site in the background. The
  //    manifest injects a live agent on load (the proven path — executeScript
  //    into orphaned tabs proved unreliable, and reloading the user's own tab
  //    is rude). Also covers the never-had-a-tab case.
  try {
    const fresh = await chrome.tabs.create({ url: cfg.home, active: !!cfg.activeHeal });
    LOG('opened fresh agent tab', fresh.id, 'for', cfg.home);
    wsSend({ type: 'heal', job_id: job.job_id, info: 'opened tab ' + fresh.id + ' -> ' + cfg.home });
    for (let i = 0; i < 16; i++) {             // poll up to ~24s while it loads
      // MV3 liveness: a real storage API call each iteration keeps the worker
      // alive through the poll window — bare timers don't hold it.
      try { await chrome.storage.session.get('rb_liveness'); } catch (e) { /* ignore */ }
      await new Promise(r => setTimeout(r, 1500));
      try {
        const ack = await send(fresh.id);
        if (ack && ack.ok) { LOG('job', job.job_id, '-> fresh tab', fresh.id); return true; }
      } catch (e2) { /* still loading — keep polling */ }
    }
    let finalUrl = '?';
    try { const t = await chrome.tabs.get(fresh.id); finalUrl = (t && t.url) || '?'; } catch (e) { /* tab gone */ }
    const info = 'tab ' + fresh.id + ' agent not acking after ~24s; url=' + finalUrl;
    wsSend({ type: 'heal', job_id: job.job_id, info });
    LOG('fresh tab agent not responding;', info);
  } catch (e) {
    LOG('tabs.create failed:', e && e.message);
    wsSend({ type: 'heal', job_id: job.job_id, info: 'tabs.create failed: ' + (e && e.message) });
  }
  return false;
}

async function handleAsk(job) {
  const key = inflightKey(job.job_id);
  await chrome.storage.local.set({ [key]: { job: { job_id: job.job_id, prompt: job.prompt }, tries: 0 } });
  const r = await tryDispatch(job);
  if (r === true) {
    await chrome.storage.local.remove(key);
  } else {
    LOG('job', job.job_id, 'not acked yet — will retry on next wake');
  }
}

async function retryInflight() {
  let all = {};
  try { all = await chrome.storage.local.get(null); } catch (e) { return; }
  for (const k of Object.keys(all)) {
    if (!k.startsWith('rb_inflight_')) continue;
    const it = all[k];
    if (!it || !it.job || !it.job.job_id) { await chrome.storage.local.remove(k); continue; }
    it.tries = (it.tries || 0) + 1;
    if (it.tries > 6) {
      await chrome.storage.local.remove(k);
      wsSend({ type: 'error', job_id: it.job.job_id,
        error: 'dispatch failed repeatedly for ' + siteOf(it.job) + ' after ' + it.tries +
               ' tries — the site tab never produced a live agent (login wall? Cloudflare? window closed?). Check the heal status.' });
      continue;
    }
    await chrome.storage.local.set({ [k]: it });
    const r = await tryDispatch(it.job);
    if (r === true) await chrome.storage.local.remove(k);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  if (msg.kind === 'rb-keepalive' || msg.kind === 'rb-ping') {
    sendResponse({ ok: true });
    return;
  }
  if (msg.kind === 'rb-job-result') {
    wsSend(msg.result_type === 'ok'
      ? { type: 'result', job_id: msg.job_id, answer: msg.answer, extract: msg.extract }
      : { type: 'error', job_id: msg.job_id, error: msg.error });
    sendResponse({ ok: true });
    return;
  }
  if (msg.kind === 'rb-inject-capture') {
    const tabId = sender.tab && sender.tab.id;
    (async () => {
      try {
        if (!tabId) throw new Error('no sender tab');
        await chrome.scripting.executeScript({
          target: { tabId },
          world: 'MAIN',
          func: () => {
            if (window.__rbPatched) return;
            window.__rbPatched = true;
            const send = (text) => {
              try { window.postMessage({ __rb: 'capture', text: String(text) }, '*'); } catch (e) { /* ignore */ }
            };
            const selText = () => {
              try {
                const el = document.activeElement;
                if (el && 'value' in el && typeof el.value === 'string' && el.value) return el.value;
                const s = window.getSelection();
                return s ? s.toString() : '';
              } catch (e) { return ''; }
            };
            try {
              const clip = navigator.clipboard;
              if (clip && clip.writeText) {
                const orig = clip.writeText.bind(clip);
                clip.writeText = function (t) { send(t); return orig(t); };
              }
              if (clip && clip.write) {
                const origW = clip.write.bind(clip);
                clip.write = function (items) {
                  try {
                    for (const it of items || []) {
                      if (it && it.types && it.types.indexOf('text/plain') !== -1) {
                        it.getType('text/plain').then((b) => b.text().then(send)).catch(() => {});
                      }
                    }
                  } catch (e) { /* ignore */ }
                  return origW(items);
                };
              }
            } catch (e) { /* ignore */ }
            document.addEventListener('copy', () => {
              const t = selText();
              if (t) send(t);
            });
            try {
              const origExec = document.execCommand.bind(document);
              document.execCommand = function (cmd) {
                const r = origExec.apply(document, arguments);
                try {
                  if (String(cmd).toLowerCase() === 'copy') {
                    const t = selText();
                    if (t) send(t);
                  }
                } catch (e) { /* ignore */ }
                return r;
              };
            } catch (e) { /* ignore */ }
          },
        });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
      }
    })();
    return true; // keep the message channel open for the async response
  }
  if (msg.kind === 'rb-status') {
    sendResponse({ wsState, lastError, port });
    return;
  }
  return undefined;
});

// Watchdog: chrome.alarms is browser-managed and survives service-worker
// termination — on each wake, reconnect if the socket is down. This is the
// sanctioned pattern (self-ping tricks are a store-review risk; alarms are
// not). 30s period requires Chrome 120+.
try {
  chrome.alarms.create('rb-wake', { periodInMinutes: 0.5 });
} catch (e) {
  chrome.alarms.create('rb-wake', { periodInMinutes: 1 });
}
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== 'rb-wake') return;
  retryInflight().catch((e) => LOG('retryInflight error:', e));  // recover orphaned jobs
  if (!ws || ws.readyState >= 2) {  // CLOSED / CLOSING / missing
    LOG('alarm wake: socket down — reconnecting');
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    retryDelay = 2000;  // fresh backoff after a wake
    connect();
  }
});

chrome.storage.local.get(['rb_cfg'], (r) => {
  if (r.rb_cfg && r.rb_cfg.port) port = r.rb_cfg.port;
  connect();
  retryInflight().catch((e) => LOG('retryInflight error:', e));  // recover orphaned jobs
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.rb_cfg) {
    port = (changes.rb_cfg.newValue && changes.rb_cfg.newValue.port) || DEFAULT_PORT;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    retryDelay = 2000;
    if (ws) { try { ws.close(); } catch (e) { /* ignore */ } }
    ws = null;
    connect();
  }
});