// ReverseBridge — page agent for Meta AI (meta.ai).
//
// Same proven skeleton as the Claude agent (claude-v4): text-node TreeWalker
// anchoring (no data-* attributes, no class names), two-tier reply
// discrimination (Copy-button-strict / non-live-region-lenient), composer
// exclusion (the reply lives ABOVE the composer in document order),
// submission ground-truth (the prompt must RENDER), stability wait, and the
// copy-capture ladder. Meta AI is a Next.js app like Claude — the resubmit
// guard covers the same /new->/chat message-drop, hardened: it never fires
// if anything is generating or any text was ever seen.
'use strict';
(() => {
  const LOG = (...a) => console.log('[ReverseBridge:meta]', ...a);
  const AGENT_VERSION = 'meta-v1';

  const CFG = {
    pollMs: 500,
    settleMs: 3000,
    minAnswerLen: 20,
    maxWaitMs: 180000,
  };

  const SITE = {
    name: 'meta-web',
    home: 'https://meta.ai/',
    composer: ['[contenteditable="plaintext-only"]',
               '[contenteditable="true"]',
               '[contenteditable]:not([contenteditable="false"])',
               'textarea[placeholder]',
               'textarea',
               '[role="textbox"]'],
    sendBtn: ['button[aria-label*="Send" i]',
              'button[data-testid*="send" i]',
              'button[type="submit"]'],
    stopBtn: ['button[aria-label*="Stop" i]',
              'button[data-testid*="stop" i]'],
  };

  const LIVE_REGION_SEL = '[aria-live], [role="status"], [role="alert"], [role="log"]';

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

  // ---- exact-copy capture (same protocol as the other agents) ----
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

  function findCopyBtnIn(msgEl) {
    if (!msgEl) return null;
    for (const b of msgEl.querySelectorAll('button,[role=button]')) {
      const label = (b.getAttribute('aria-label') || b.getAttribute('title') || b.innerText || '').trim();
      if (/^copy( message| response| text)?$/i.test(label)) return b;
    }
    return null;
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
    // The composer marks the bottom of the chat view; the reply lives ABOVE it.
    // Requiring candidates to precede the composer removes the composer footer
    // (model selector + helper text) — chrome, not content.
    const composerEl = document.querySelector(SITE.composer.join(','));
    let fallback = null;
    for (const el of document.querySelectorAll('div,section,article,main')) {
      if (!(msgEl.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      if (composerEl && (el.contains(composerEl) ||
          !(el.compareDocumentPosition(composerEl) & Node.DOCUMENT_POSITION_FOLLOWING))) continue;
      // Composer-adjacent chrome: the placeholder text and toolbar buttons are
      // SIBLINGS of the composer input inside the composer wrapper. The reply
      // lives in a different subtree — never share the composer's parent.
      if (composerEl && composerEl.parentElement && el.parentElement === composerEl.parentElement) continue;
      if ((el.innerText || '').length < 20) continue;  // 20: short one-sentence answers must qualify
      if (findCopyBtnIn(el)) return el;           // strict tier: a Copy button marks a real answer —
                                                  // checked BEFORE the live-region exclusion because
                                                  // these answers stream inside aria-live containers
      if (el.closest(LIVE_REGION_SEL)) continue;  // live regions WITHOUT copy = a11y hints / announcements
      if (!fallback) fallback = el;               // lenient tier candidate
    }
    return fallback;
  }

  // Diagnostic scan: every container after the prompt bubble with flags
  // showing why it was/wasn't grabbed (+copy, !live, !composer, !precede,
  // !sib). Included in extract metadata so a run is self-describing even
  // when it "succeeds" with the wrong container.
  function scanCandidates(promptText) {
    const pn = findPromptTextNode(promptText);
    if (!pn) return { bubble: 'NO-PROMPT-NODE', after: [] };
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const target = norm(promptText);
    let m = pn.parentElement;
    for (let i = 0; i < 8 && m && m !== document.body; i++) {
      const len = (m.innerText || '').length;
      if (len >= 20 && len <= target.length + 600) break;
      m = m.parentElement;
    }
    if (!m || m === document.body) return { bubble: 'BODY', after: [] };
    const composerEl = document.querySelector(SITE.composer.join(','));
    const after = [];
    for (const el of document.querySelectorAll('div,section,article,main')) {
      if (!(m.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      const t = el.innerText || '';
      if (t.length < 20) continue;
      let flags = '';
      if (findCopyBtnIn(el)) flags += '+copy';
      if (el.closest(LIVE_REGION_SEL)) flags += '!live';
      if (composerEl) {
        if (el.contains(composerEl) || composerEl.contains(el)) flags += '!composer';
        else if (!(el.compareDocumentPosition(composerEl) & Node.DOCUMENT_POSITION_FOLLOWING)) flags += '!precede';
        else if (composerEl.parentElement && el.parentElement === composerEl.parentElement) flags += '!sib';
      }
      after.push(el.tagName + '.' + String(el.className).slice(0, 24) + ':' + t.length + flags +
                 ' | ' + t.slice(0, 50).replace(/\n/g, ' '));
      if (after.length >= 8) break;
    }
    return { bubble: m.tagName + '.' + String(m.className).slice(0, 24), after };
  }

  function cleanText(t) {
    if (!t) return '';
    t = String(t).replace(/\r/g, '');
    t = t.split('\n').map(l => l.trim()).join('\n');
    t = t.replace(/\n{3,}/g, '\n\n');
    return t.trim();
  }

  async function submitPrompt(text, job) {
    const box = await waitFor(findComposer, 15000);
    if (!box) {
      // Full page-state diagnostic: tells us if the composer is shadow-DOM,
      // iframe'd, behind a login wall, or lazy-rendered in a background tab.
      const editables = [...document.querySelectorAll('[contenteditable],textarea,input,[role="textbox"]')]
        .slice(0, 10)
        .map(e => e.tagName +
          (e.getAttribute('contenteditable') !== null ? '[ce=' + e.getAttribute('contenteditable') + ']' : '') +
          (e.getAttribute('role') ? '[role=' + e.getAttribute('role') + ']' : '') +
          (e.offsetParent !== null ? '[vis]' : '[hid]'));
      let shadows = 0;
      try {
        const walk = (root) => {
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) { shadows++; walk(el.shadowRoot); }
          }
        };
        walk(document);
      } catch (e) { /* ignore */ }
      const iframes = [...document.querySelectorAll('iframe')].map(f => f.src || '(nosrc)').slice(0, 5);
      let shadowInfo = 'none';
      try {
        for (const el of document.querySelectorAll('*')) {
          if (el.shadowRoot) {
            const sr = el.shadowRoot;
            const st = sr.textContent || '';
            const sEd = [...sr.querySelectorAll('[contenteditable],textarea,input,[role="textbox"]')]
              .slice(0, 6)
              .map(e2 => e2.tagName + (e2.getAttribute('contenteditable') !== null ? '[ce=' + e2.getAttribute('contenteditable') + ']' : '') + (e2.placeholder ? '[ph=' + e2.placeholder.slice(0, 25) + ']' : ''));
            shadowInfo = 'textLen=' + st.length + ' editables=' + JSON.stringify(sEd) + ' head=' + JSON.stringify(st.slice(0, 60).replace(/\n/g, ' '));
            break;
          }
        }
      } catch (e) { shadowInfo = 'err:' + e.message; }
      const ta = document.querySelector('textarea');
      const taInfo = ta ? ('ph=' + JSON.stringify((ta.placeholder || '').slice(0, 30)) + ' vis=' + (ta.offsetParent !== null)) : 'none';
      const bodyText = document.body.innerText || '';
      throw new Error('composer not found on ' + location.href +
        ' | title=' + document.title +
        ' | bodyLen=' + bodyText.length +
        ' | shadows=' + shadows +
        ' | shadow=' + shadowInfo +
        ' | textarea=' + taInfo +
        ' | iframes=' + JSON.stringify(iframes) +
        ' | editables=' + JSON.stringify(editables) +
        ' | bodyHead=' + JSON.stringify(bodyText.slice(0, 100).replace(/\n/g, ' ')));
    }
    box.focus();
    let ok = false;
    try { ok = document.execCommand('insertText', false, text); } catch (e) { /* ignore */ }
    if (!ok || !(box.innerText || '').includes(text.slice(0, 20))) {
      // fallback 1: paste event (state-aware editors ingest via their own pipeline)
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        box.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      } catch (e) { /* ignore */ }
      await sleep(200);
      if (!(box.innerText || '').includes(text.slice(0, 20))) {
        // fallback 2: direct DOM set
        box.textContent = text;
        box.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    await sleep(300);

    const keyOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    box.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
    box.dispatchEvent(new KeyboardEvent('keypress', keyOpts));
    box.dispatchEvent(new KeyboardEvent('keyup', keyOpts));

    // Ground-truth submission check: OUR PROMPT MUST RENDER as a message.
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
    let resubmitted = false;
    while (Date.now() - t0 < CFG.maxWaitMs) {
      const msg = findReplyByAnchor(job.prompt);
      const txt = msg ? cleanText(msg.innerText) : '';
      const generating = isGenerating();
      const stableFor = Date.now() - stableSince;

      // Navigation resilience (Next.js message-drop, same as Claude): if the
      // prompt vanished, nothing is generating, and no text was ever seen,
      // re-submit ONCE. The generating/lastText guards make this impossible
      // to trigger mid-answer or after a virtualized scroll-away.
      if (!resubmitted && !msg && !findPromptTextNode(job.prompt) &&
          !generating && !lastText &&
          Date.now() - (job.submitDoneAt || t0) > 3000) {
        resubmitted = true;
        LOG('chat empty after submit — resubmitting once');
        try {
          await submitPrompt(job.prompt, job);
          job.submitDoneAt = Date.now();
        } catch (e) {
          LOG('resubmit failed:', e && e.message);
        }
        lastText = '';
        stableSince = Date.now();
        continue;
      }

      if (txt === lastText) {
        if (txt.length >= CFG.minAnswerLen && stableFor >= CFG.settleMs &&
            (!generating || stableFor >= 8000)) {
          const copyBtn = findCopyBtnIn(msg);
          // 1) exact-copy capture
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
          // 2) plain clipboard read
          if (!answer && copyBtn) {
            try {
              realClick(copyBtn);
              await sleep(400);
              const t2 = await navigator.clipboard.readText();
              if (t2 && t2.trim().length >= 20) { answer = cleanText(t2); strategy = 'clipboard'; }
            } catch (e) { /* focus/activation missing — expected offscreen */ }
          }
          // 3) scrape the anchored message
          if (!answer && txt.length >= CFG.minAnswerLen) { answer = txt; strategy = 'dom'; }
          if (!answer) throw new Error('reply finished but no extractable text');
          const anchorInfo = msg
            ? msg.tagName + '.' + String(msg.className).slice(0, 30) + ':' + txt.length +
              (copyBtn ? '+copy' : '-nocopy')
            : '?';
          LOG('answer ready in', Date.now() - t0, 'ms; extract =', strategy,
              '; len =', answer.length, '; anchor =', anchorInfo);
          return { answer, strategy, anchor: anchorInfo,
                   candidates: scanCandidates(job.prompt).after.slice(0, 6) };
        }
      } else {
        lastText = txt;
        stableSince = Date.now();
      }
      await sleep(CFG.pollMs);
    }
    // anchor autopsy: what does the reply search see on this page?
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
        const composerEl = document.querySelector(SITE.composer.join(','));
        const after = [];
        if (m && m !== document.body) {
          for (const el of document.querySelectorAll('div,section,article,main')) {
            if (!(m.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
            const t = el.innerText || '';
            if (t.length < 20) continue;
            // flags show WHY each container was/wasn't grabbed — nothing invisible
            let flags = '';
            if (findCopyBtnIn(el)) flags += '+copy';
            if (el.closest(LIVE_REGION_SEL)) flags += '!live';
            if (composerEl) {
              if (el.contains(composerEl) || composerEl.contains(el)) flags += '!composer';
              else if (!(el.compareDocumentPosition(composerEl) & Node.DOCUMENT_POSITION_FOLLOWING)) flags += '!precede';
              else if (composerEl.parentElement && el.parentElement === composerEl.parentElement) flags += '!sib';
            }
            after.push(el.tagName + '.' + String(el.className).slice(0, 24) + ':' + t.length + flags +
                       ' | ' + t.slice(0, 50).replace(/\n/g, ' '));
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
      agent: AGENT_VERSION,
      url: location.href,
      promptNode: !!findPromptTextNode(job.prompt),
      generating: isGenerating(),
      resubmitted,
      bodyLen: (document.body.innerText || '').length,
      anchorView,
    };
    throw new Error('timed out after ' + CFG.maxWaitMs + 'ms waiting for the Meta AI reply. ' +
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
      job.submitDoneAt = Date.now();
      const res = await waitForAnswer(job);
      reportOk(job, res.answer, { strategy: res.strategy, site: SITE.name,
                                  anchor: res.anchor, candidates: res.candidates });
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