// ReverseBridge — page agent for ChatGPT (chatgpt.com).
//
// Same job protocol as the Google agent: background sends {kind:'rb-job', job},
// the agent drives the composer, waits for the reply to finish streaming,
// extracts via the copy-button capture ladder, and reports {kind:'rb-job-result'}.
//
// ChatGPT is an SPA — no navigation phases, so there is no rb_pending/resume
// machinery here (a mid-job page reload surfaces as a max-wait timeout error).
//
// Selectors are documented-stable + text/role heuristics (data-message-author-
// role, aria-labels). If ChatGPT rotates its DOM, the [ReverseBridge:chatgpt]
// console logs on the tab are the tuning surface.
'use strict';
(() => {
  const LOG = (...a) => console.log('[ReverseBridge:chatgpt]', ...a);

  const CFG = {
    pollMs: 500,
    settleMs: 3000,        // reply text unchanged this long => done (ChatGPT streams in chunks)
    minAnswerLen: 20,      // shorter => not a real reply yet
    maxWaitMs: 180000,
  };

  const SITE = {
    name: 'chatgpt-web',
    home: 'https://chatgpt.com/',
    composer: ['div#prompt-textarea',
               '[contenteditable="true"][aria-label="Ask ChatGPT"]',
               '[contenteditable="true"][aria-label*="ask" i]',
               '[contenteditable="true"][id*="prompt" i]',
               'form [contenteditable="true"]',
               '[role="textbox"][contenteditable="true"]'],
    sendBtn: ['button[aria-label="Send prompt" i]',
              'button[data-testid="send-button"]',
              'button[type="submit"]'],
    stopBtn: ['button[aria-label*="Stop" i]',
              'button[data-testid="stop-button"]'],
    userMsg: '[data-message-author-role="user"]',
    asstMsg: '[data-message-author-role="assistant"]',
  };

  let currentJob = null;
  let running = false;

  // ----------------------------- helpers ----------------------------------
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  async function waitFor(fn, timeoutMs, stepMs = 250) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const v = fn();
      if (v) return v;
      await sleep(stepMs);
    }
    return null;
  }

  // ---- exact-copy capture (same protocol as the Google agent) ----
  let captureResolve = null;
  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (d && d.__rb === 'capture' && typeof d.text === 'string' && captureResolve) {
      const r = captureResolve;
      captureResolve = null;
      r(d.text);
    }
  });

  function waitForCapture(ms) {
    return new Promise((res) => {
      captureResolve = res;
      setTimeout(() => { if (captureResolve === res) { captureResolve = null; res(null); } }, ms);
    });
  }

  async function ensureCapturePatched() {
    try {
      const ack = await chrome.runtime.sendMessage({ kind: 'rb-inject-capture' });
      return !!(ack && ack.ok);
    } catch (e) {
      LOG('capture patch injection failed:', e && e.message);
      return false;
    }
  }

  // ------------------------- storage / status ------------------------------
  function setStatus(patch) {
    try {
      chrome.storage.local.get(['rb_status'], (r) => {
        const s = Object.assign({}, r.rb_status || {}, patch, { at: Date.now() });
        chrome.storage.local.set({ rb_status: s });
      });
    } catch (e) { /* ignore */ }
  }

  function markDone(job) {
    try { chrome.storage.local.set({ rb_last_done: { job_id: job.job_id, at: Date.now() } }); }
    catch (e) { /* ignore */ }
  }

  function reportOk(job, answer, extract) {
    markDone(job);
    try {
      chrome.runtime.sendMessage({
        kind: 'rb-job-result', job_id: job.job_id, result_type: 'ok',
        answer, extract,
      }).catch(() => { /* background unreachable; status below still records it */ });
    } catch (e) { /* ignore */ }
    setStatus({ lastJob: { id: job.job_id, site: SITE.name, ok: true,
      ms: Date.now() - (job.t0 || Date.now()), len: answer.length } });
  }
  function reportErr(job, err) {
    markDone(job);
    try {
      chrome.runtime.sendMessage({
        kind: 'rb-job-result', job_id: job.job_id, result_type: 'error', error: err,
      }).catch(() => { /* background unreachable; status below still records it */ });
    } catch (e) { /* ignore */ }
    setStatus({ lastJob: { id: job.job_id, site: SITE.name, ok: false, err: String(err).slice(0, 300) } });
  }

  // ------------------------- page automation -------------------------------
  function findComposer() {
    for (const sel of SITE.composer) {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null) return el;
    }
    return null;
  }

  function findSendBtn() {
    for (const sel of SITE.sendBtn) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  function isGenerating() {
    for (const sel of SITE.stopBtn) {
      if (document.querySelector(sel)) return true;
    }
    return false;
  }

  function realClick(el) {
    const r = el.getBoundingClientRect();
    const opts = {
      bubbles: true, cancelable: true, view: window,
      clientX: r.x + r.width / 2, clientY: r.y + r.height / 2,
    };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.dispatchEvent(new MouseEvent('click', opts));
  }

  // ---- reply anchoring: NO data-* attributes, NO class names ----
  // ChatGPT's real DOM (inspected 2026-12-30) does not reliably expose
  // data-message-author-role, so the primary path finds OUR prompt as a text
  // node (TreeWalker — same technique proven on Google), walks up to its
  // message bubble, and takes the first substantial text container AFTER it
  // in document order: the reply. The role selectors remain as a fast path
  // when they exist. Never falls back to "last assistant message" — that
  // would grab stale answers from earlier turns.
  const replyCache = new Map();  // job_id -> msgEl (container stays valid while streaming)

  function findPromptTextNode(promptText) {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const target = norm(promptText);
    if (!target) return null;
    const head = target.slice(0, 60);
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node, found = null;
    while ((node = walker.nextNode())) {
      const t = norm(node.textContent);
      if (t.length >= 8 && (head.includes(t.slice(0, Math.min(t.length, 40))) || target.includes(t) || t.includes(head))) {
        found = node; // keep scanning: take the LAST match (most recent turn)
      }
    }
    return found;
  }

  function findReplyByAnchor(promptText) {
    const promptNode = findPromptTextNode(promptText);
    if (!promptNode) return null; // not submitted yet (or not rendered yet)
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const target = norm(promptText);
    // walk up to the prompt's message bubble (a container roughly the prompt's size)
    let msgEl = promptNode.parentElement;
    for (let i = 0; i < 8 && msgEl && msgEl !== document.body; i++) {
      const len = (msgEl.innerText || '').length;
      if (len >= 20 && len <= target.length + 600) break;
      msgEl = msgEl.parentElement;
    }
    if (!msgEl || msgEl === document.body) return null;
    // The reply = first substantial text container AFTER the prompt message.
    // Two tiers: a container with a Copy button wins outright; otherwise the
    // first non-live container >=40 chars. ChatGPT's reply toolbar can be
    // hover-only (the Copy button isn't always in the DOM), so requiring it
    // would miss real replies — but live regions stay excluded, because
    // ChatGPT injects keyboard-drag a11y hints between prompt and reply.
    let fallback = null;
    for (const el of document.querySelectorAll('div,section,article,main')) {
      if (!(msgEl.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      const txt = el.innerText || '';
      const len = txt.length;
      if (len < 40) continue;
      // Hydration/serialization artifacts (React Router flight payloads, script
      // blobs) can be huge but are never the reply — skip them.
      if (el.querySelector('script')) continue;
      if (/__reactRouterContext|streamController\.enqueue/.test(txt.slice(0, 2000))) continue;
      if (findCopyBtnIn(el)) return el;           // strict tier: copy button = reply
      if (el.closest('[aria-live], [role="status"], [role="alert"], [role="log"]')) continue;  // a11y hints
      // Lenient tier requires reply-sized text (>=400): small static chrome —
      // e.g. the transient keyboard-drag a11y announcement (~150 chars) — must
      // never be mistaken for the answer while the real reply is generating.
      if (len >= 400 && !fallback) fallback = el;
    }
    return fallback; // null if nothing qualifies (reply not rendered yet)
  }

  function findOurAssistantMsg(promptText, jobId) {
    const cached = replyCache.get(jobId);
    if (cached && cached.isConnected) return cached;
    let msg = null;
    const roleMsgs = document.querySelectorAll(SITE.asstMsg);
    if (roleMsgs.length) msg = roleMsgs[roleMsgs.length - 1];  // fast path, when present
    if (!msg) msg = findReplyByAnchor(promptText);
    if (msg) replyCache.set(jobId, msg);
    return msg;
  }

  function findCopyBtnIn(msgEl) {
    if (!msgEl) return null;
    for (const b of msgEl.querySelectorAll('button,[role=button]')) {
      const label = (b.getAttribute('aria-label') || b.getAttribute('title') || b.innerText || '').trim();
      if (/^copy( message| response| text)?$/i.test(label)) return b;
    }
    return null;
  }

  function cleanText(t) {
    if (!t) return '';
    t = String(t).replace(/\r/g, '');
    // ChatGPT prefixes the reply container with a 'ChatGPT said:' label; strip it.
    t = t.replace(/^\s*ChatGPT said:?\s*/i, '');
    t = t.split('\n').map(l => l.trim()).join('\n');
    t = t.replace(/\n{3,}/g, '\n\n');
    return t.trim();
  }

  async function submitPrompt(text, job) {
    const box = await waitFor(findComposer, 15000);
    if (!box) {
      throw new Error('composer not found on ' + location.href +
        ' — are you logged into chatgpt.com in this tab?');
    }
    box.focus();
    // ProseMirror composer: insertText fires the input events it listens for
    let ok = false;
    try { ok = document.execCommand('insertText', false, text); } catch (e) { /* ignore */ }
    if (!ok || !(box.innerText || '').includes(text.slice(0, 20))) {
      box.textContent = text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await sleep(300);

    const keyOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    box.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
    box.dispatchEvent(new KeyboardEvent('keypress', keyOpts));
    box.dispatchEvent(new KeyboardEvent('keyup', keyOpts));

    // Ground-truth submission check: OUR PROMPT MUST RENDER as a message.
    // (isGenerating can false-positive; a rendered prompt cannot. This also
    // guarantees the reply anchor has its prompt node to work with.)
    let rendered = await waitFor(() => findPromptTextNode(text), 5000);
    if (!rendered) {
      const btn = findSendBtn();
      if (btn) { realClick(btn); LOG('Enter did not render the prompt; clicked send button'); }
      rendered = await waitFor(() => findPromptTextNode(text), 8000);
    }
    if (!rendered) {
      throw new Error('submission failed: prompt never rendered on the page. ' +
        'composer now holds: "' + ((findComposer() || {}).innerText || '').slice(0, 60) + '"');
    }
    await sleep(500);
  }

  async function waitForAnswer(job) {
    const t0 = Date.now();
    let lastText = '';
    let stableSince = Date.now();
    while (Date.now() - t0 < CFG.maxWaitMs) {
      const msg = findOurAssistantMsg(job.prompt, job.job_id);
      const txt = msg ? cleanText(msg.innerText) : '';
      const generating = isGenerating();
      const stableFor = Date.now() - stableSince;
      // Complete when text is stable. If "generating" still claims active
      // (stop-button selectors can false-positive), an 8s stability window
      // overrides it instead of blocking forever.
      if (txt === lastText) {
        if (txt.length >= CFG.minAnswerLen && stableFor >= CFG.settleMs &&
            (!generating || stableFor >= 8000)) {
            const copyBtn = findCopyBtnIn(msg);
            // 1) exact-copy capture: hook what the copy button copies
            let answer = null, strategy = null;
            if (copyBtn) {
              await ensureCapturePatched();
              const cap = waitForCapture(2500);
              realClick(copyBtn);
              const text = await cap;
              if (text && text.trim().length >= 20) {
                answer = cleanText(text);
                strategy = 'copy-capture';
              }
            }
            // 2) plain clipboard read (needs focus + user activation; often unavailable)
            if (!answer && copyBtn) {
              try {
                realClick(copyBtn);
                await sleep(400);
                const t2 = await navigator.clipboard.readText();
                if (t2 && t2.trim().length >= 20) { answer = cleanText(t2); strategy = 'clipboard'; }
              } catch (e) { /* focus/activation missing — expected offscreen */ }
            }
            // 3) scrape the anchored message itself
            if (!answer && txt.length >= CFG.minAnswerLen) { answer = txt; strategy = 'dom'; }
            if (!answer) throw new Error('reply finished but no extractable text');
            LOG('answer ready in', Date.now() - t0, 'ms; extract =', strategy, '; len =', answer.length);
            return { answer, strategy };
        }
      } else {
        lastText = txt;
        stableSince = Date.now();
      }
      await sleep(CFG.pollMs);
    }
    // anchor autopsy: what does the reply search actually see on this page?
    let anchorView = 'n/a';
    try {
      const pn = findPromptTextNode(job.prompt);
      if (pn) {
        let m = pn.parentElement;
        for (let i = 0; i < 8 && m && m !== document.body; i++) {
          const len = (m.innerText || '').length;
          if (len >= 20 && len <= job.prompt.length + 600) break;
          m = m.parentElement;
        }
        const after = [];
        if (m && m !== document.body) {
          for (const el of document.querySelectorAll('div,section,article,main')) {
            if (!(m.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
            const t = el.innerText || '';
            if (t.length >= 40) {
              let fl = '';
              if (findCopyBtnIn(el)) fl += '+copy';
              if (el.closest('[aria-live], [role="status"], [role="alert"], [role="log"]')) fl += '!live';
              after.push(el.tagName + '.' + String(el.className).slice(0, 24) + ':' + t.length + fl +
                         ' | ' + t.slice(0, 60).replace(/\n/g, ' '));
            }
            if (after.length >= 8) break;
          }
        }
        anchorView = JSON.stringify({
          bubble: m ? m.tagName + '.' + String(m.className).slice(0, 24) : 'BODY',
          afterCount: after.length, after,
        });
      }
    } catch (e) { anchorView = 'err:' + (e && e.message); }
    const diag = {
      agent: 'chatgpt-v4',
      url: location.href,
      promptNode: !!findPromptTextNode(job.prompt),
      generating: isGenerating(),
      roleMsgs: document.querySelectorAll(SITE.asstMsg).length,
      userMsgs: document.querySelectorAll(SITE.userMsg).length,
      bodyLen: (document.body.innerText || '').length,
      anchorView,
    };
    throw new Error('timed out after ' + CFG.maxWaitMs + 'ms waiting for the ChatGPT reply. ' +
      'Last text seen: ' + (lastText || '(nothing)').slice(0, 200) +
      ' | diag: ' + JSON.stringify(diag));
  }

  // ------------------------- job execution ---------------------------------
  async function runJob(job) {
    if (running) throw new Error('agent busy with job ' + (currentJob && currentJob.job_id));
    running = true;
    currentJob = job;
    job.t0 = Date.now();
    setStatus({ agent: 'ready', site: SITE.name, url: location.href });
    try {
      await submitPrompt(job.prompt, job);
      const res = await waitForAnswer(job);
      reportOk(job, res.answer, { strategy: res.strategy, site: SITE.name });
    } catch (e) {
      LOG('job failed:', e);
      reportErr(job, e && e.message ? e.message : String(e));
    } finally {
      running = false;
      currentJob = null;
    }
  }

  // ------------------------- message wiring --------------------------------
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.kind === 'rb-job') {
      chrome.storage.local.get(['rb_last_done'], (r) => {
        const d = r.rb_last_done;
        if (d && d.job_id === msg.job.job_id) {
          sendResponse({ ok: false, error: 'job already completed' });
          return;
        }
        if (running) { sendResponse({ ok: false, error: 'agent busy' }); return; }
        sendResponse({ ok: true });
        runJob(msg.job);
      });
      return true; // keep the message channel open for the async response
    }
    if (msg && msg.kind === 'rb-ping') {
      sendResponse({ ok: true, url: location.href, site: SITE.name });
      return;
    }
    return undefined;
  });

  setStatus({ agent: 'loaded', site: SITE.name, url: location.href });
  LOG('agent loaded on', location.href);
})();