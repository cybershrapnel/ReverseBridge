// ReverseBridge — page agent for Google AI Mode.
//
// Receives jobs from the background service worker, drives the Google page
// (enable AI Mode -> type prompt -> submit -> wait for answer -> extract),
// and reports the answer back. Job state is persisted in chrome.storage so
// the flow survives page navigations (Google navigates a lot).
//
// Selectors are heuristic + text-based on purpose: Google ships obfuscated,
// frequently-rotating class names. If something stops matching, open DevTools
// on the Google tab, watch the [ReverseBridge] console logs, and adjust the
// CFG / SITE knobs below.
'use strict';
(() => {
  const LOG = (...a) => console.log('[ReverseBridge]', ...a);

  // ----------------------------- config -----------------------------------
  const CFG = {
    pollMs: 500,          // DOM poll interval while waiting for an answer
    settleMs: 2500,       // answer text unchanged this long => considered done
    minAnswerLen: 40,     // shorter than this => not a real answer yet
    maxWaitMs: 180000,    // hard cap per job
    requireAiMode: true,  // fail loudly if the AI Mode button is missing
  };

  const SITE = {
    name: 'google-ai-mode',
    home: 'https://www.google.com/',
    searchBox: ['textarea[name="q"]', 'textarea[aria-label*="search" i]', 'input[name="q"]',
                '[role="combobox"][aria-label*="search" i]', 'div[contenteditable="true"][role="textbox"]',
                'textarea[aria-label*="ask" i]', '[contenteditable="true"][aria-label*="ask" i]',
                '.gLFyf'],
    aiModeRe: /^ai\s*mode$/i,
  };

  let currentJob = null;
  let running = false;

  chrome.storage.local.get(['rb_cfg'], (r) => {
    if (r.rb_cfg && typeof r.rb_cfg.requireAiMode === 'boolean') {
      CFG.requireAiMode = r.rb_cfg.requireAiMode;
    }
  });
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch.rb_cfg && ch.rb_cfg.newValue) {
      if (typeof ch.rb_cfg.newValue.requireAiMode === 'boolean') {
        CFG.requireAiMode = ch.rb_cfg.newValue.requireAiMode;
      }
    }
  });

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

  function isGoogleHost() {
    return /(^|\.)google\.[a-z.]+$/.test(location.hostname);
  }

  function isBlockedPage() {
    return location.pathname.startsWith('/sorry') ||
           location.hostname.startsWith('consent.') ||
           !!document.querySelector('iframe[src*="recaptcha"]');
  }

  // ---- exact-copy capture ----
  // The background injects hooks into the page's MAIN world that intercept
  // clipboard.writeText / execCommand('copy') / copy events and report the
  // string via postMessage. We click the copy button and capture EXACTLY what
  // Google would put on the clipboard — no focus or permissions required.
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
    } catch (e) { /* storage may be mid-shutdown; ignore */ }
  }

  function getPending() {
    return new Promise(res => chrome.storage.local.get(['rb_pending'], r => res(r.rb_pending || null)));
  }
  function setPending(p) {
    return new Promise(res => { try { chrome.storage.local.set({ rb_pending: p }, res); } catch (e) { res(); } });
  }
  function clearPending() {
    return new Promise(res => { try { chrome.storage.local.remove('rb_pending', res); } catch (e) { res(); } });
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
    setStatus({ lastJob: { id: job.job_id, ok: true, ms: Date.now() - (job.t0 || Date.now()), len: answer.length } });
  }
  function reportErr(job, err) {
    markDone(job);
    try {
      chrome.runtime.sendMessage({
        kind: 'rb-job-result', job_id: job.job_id, result_type: 'error', error: err,
      }).catch(() => { /* background unreachable; status below still records it */ });
    } catch (e) { /* ignore */ }
    setStatus({ lastJob: { id: job.job_id, ok: false, err: String(err).slice(0, 300) } });
  }

  // ------------------------- page automation -------------------------------
  function findSearchBox() {
    for (const sel of SITE.searchBox) {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null) return el;
    }
    return null;
  }

  // Find the "AI Mode" entry point by visible text (survives class rotation).
  function findAiModeEl() {
    const els = document.querySelectorAll('a,button,[role=button],[role=tab],[role=menuitem],span,div');
    for (const el of els) {
      const t = (el.innerText || '').trim();
      if (!t || t.length > 30) continue;
      if (!SITE.aiModeRe.test(t)) continue;
      return el.closest('a,button,[role=button],[role=tab]') || el;
    }
    return null;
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

  // Best-effort: click "AI Mode". Persists phase 'ai' BEFORE clicking so a
  // navigation-triggered click still resumes correctly after reload.
  async function enterAiMode(job) {
    const btn = await waitFor(() => findAiModeEl(), 6000);
    if (!btn) {
      if (CFG.requireAiMode) {
        throw new Error('AI Mode button not found on ' + location.href +
          ' — is AI Mode available for this Google account/region? ' +
          '(unset requireAiMode in the popup to fall back to normal search)');
      }
      LOG('AI Mode button not found; continuing with regular search');
      return;
    }
    await setPending({ job: { job_id: job.job_id, prompt: job.prompt }, phase: 'ai' });
    LOG('clicking AI Mode');
    realClick(btn);
    await sleep(2000); // let it navigate/render; if we reload, resume() picks up
  }

  async function submitPrompt(text, job) {
    const ta = await waitFor(findSearchBox, 15000);
    if (!ta) throw new Error('search box not found on ' + location.href);
    ta.focus();
    if (ta.isContentEditable) {
      // contenteditable search box (AI-mode UIs): insertText, fall back to textContent
      let ok = false;
      try { ok = document.execCommand('insertText', false, text); } catch (e) { /* ignore */ }
      if (!ok || !(ta.innerText || '').includes(text.slice(0, 20))) {
        ta.textContent = text;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } else {
      const proto = ta.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
      set.call(ta, text);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await sleep(250);

    // Persist BEFORE submitting: if Enter triggers a navigation this context
    // dies and the reloaded page resumes at phase 'submitted'.
    await setPending({ job: { job_id: job.job_id, prompt: job.prompt }, phase: 'submitted' });

    const urlBefore = location.href;
    const keyOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    ta.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
    ta.dispatchEvent(new KeyboardEvent('keypress', keyOpts));
    ta.dispatchEvent(new KeyboardEvent('keyup', keyOpts));

    // If nothing happened (no nav, no prompt bubble yet), fall back to a
    // search button. Anchor on OUR prompt bubble — NOT findAnswerRoot(), which
    // matches any stale copy button on pages with previous answers.
    const moved = await waitFor(() => location.href !== urlBefore || !!findPromptElement(text), 4000);
    if (!moved) {
      const btn = document.querySelector('input[name="btnK"],button[aria-label="Search"],button[aria-label*="search" i]');
      if (btn) { realClick(btn); LOG('Enter did not submit; clicked search button'); }
      else {
        const form = ta.closest('form');
        if (form) { form.requestSubmit ? form.requestSubmit() : form.submit(); LOG('submitted via form'); }
        else throw new Error('could not submit prompt (no navigation, no search button)');
      }
    }
    await sleep(1000); // give an SPA a moment before settling into wait loop
  }

  function findCopyBtn(scope) {
    const s = scope || document;
    const cands = s.querySelectorAll('button,[role=button]');
    for (const el of cands) {
      const label = (el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || '').trim();
      if (/^copy$/i.test(label) || /^copy (response|answer|text)$/i.test(label)) return el;
    }
    return null;
  }

  // ---- anchored copy button: OUR prompt bubble, then the NEXT copy button ----
  function findPromptElement(promptText) {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const target = norm(promptText);
    if (!target) return null;
    const head = target.slice(0, 60);
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const t = norm(node.textContent);
      if (t.length < 8) continue;
      // text node overlaps the head of our prompt (handles split nodes)
      if (head.includes(t.slice(0, Math.min(t.length, 40))) || target.includes(t)) {
        const p = node.parentElement;
        if (p && p.offsetParent !== null) return p;
      }
    }
    return null;
  }

  function isCopyBtn(b) {
    const label = (b.getAttribute('aria-label') || b.getAttribute('title') || b.innerText || '').trim();
    return /^copy( text| response| answer)?$|^copy$/i.test(label);
  }

  function findAnchoredCopyBtn(promptText) {
    const btns = [...document.querySelectorAll('button,[role=button]')].filter(isCopyBtn);
    if (!btns.length) return null;
    const promptEl = findPromptElement(promptText);
    if (promptEl) {
      for (const b of btns) {
        if (b !== promptEl && (promptEl.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)) {
          return b; // first copy button AFTER our prompt = our reply's toolbar
        }
      }
    }
    return btns[0]; // fallback: first copy button on the page
  }

  // Answer container: anchored copy button's card, else <main>.
  function findAnswerRoot(promptText) {
    const copy = findAnchoredCopyBtn(promptText) || findCopyBtn(document);
    if (copy) {
      let el = copy;
      for (let i = 0; i < 8 && el && el !== document.body; i++) {
        el = el.parentElement;
        if (el && (el.innerText || '').length > 200) return el;
      }
      if (el && el !== document.body) return el;
    }
    const main = document.querySelector('main,[role=main]');
    if (main && (main.innerText || '').length > 200) return main;
    return null;
  }

  // Google AI Mode appends follow-up suggestions ("Would you like ...?") and a
  // Sponsored card after the answer. Cut them so the local model receives a
  // clean reply. Conservative: truncates only at clear chrome openers, and only
  // when a substantial answer remains (never gut a short reply).
  function stripTrailingChrome(t) {
    if (!t) return t;
    const lines = t.split('\n');
    const stop = [
      /^sponsored\b/i,
      /^advertisement\b/i,
      /^ad\s*[\u00b7|]/i,
      /^(would you like|would you want|want me to|should i|should we|do you want|do you need|let me know|happy to|feel free to|shall i)\b/i,
    ];
    let cut = -1;
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i].trim();
      if (s && stop.some(re => re.test(s))) { cut = i; break; }
    }
    if (cut < 0) return t;
    const kept = lines.slice(0, cut).join('\n').trim();
    return kept.length >= 40 ? kept : t;
  }

  function cleanText(t) {
    if (!t) return '';
    t = String(t).replace(/\r/g, '');
    t = t.split('\n').map(l => l.trim()).join('\n');
    t = t.replace(/\n{3,}/g, '\n\n');
    // strip AI Mode highlight markers (keep the highlighted text itself)
    t = t.replace(/\[Highlight (?:start|end)\]/gi, '');
    // strip Google boilerplate / UI-footer lines
    t = t.split('\n').filter(l => {
      const s = l.trim();
      return !/^AI (responses|answers) may include mistakes/i.test(s) &&
             !/^Learn more about (this|these)/i.test(s) &&
             !/^Try without personalization$/i.test(s);
    }).join('\n');
    return stripTrailingChrome(t.trim());
  }

  async function waitForAnswer(job) {
    const t0 = Date.now();
    let lastText = '';
    let stableSince = Date.now();
    while (Date.now() - t0 < CFG.maxWaitMs) {
      if (isBlockedPage()) {
        throw new Error('Google served a block/consent/captcha page (' + location.pathname +
          '). Solve it manually in this tab, then retry the job.');
      }
      const root = findAnswerRoot(job.prompt);
      const txt = root ? cleanText(root.innerText) : '';
      if (txt.length >= CFG.minAnswerLen) {
        if (txt === lastText) {
          if (Date.now() - stableSince >= CFG.settleMs) {
            const copyBtn = findAnchoredCopyBtn(job.prompt);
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
            // 3) anchored DOM container (our reply's card; excludes sidebars)
            if (!answer && copyBtn) {
              let el = copyBtn;
              for (let i = 0; i < 8 && el && el !== document.body; i++) {
                el = el.parentElement;
                if (el && (el.innerText || '').length > 200) break;
              }
              const atxt = el && el !== document.body ? cleanText(el.innerText) : '';
              if (atxt.length >= CFG.minAnswerLen) { answer = atxt; strategy = 'dom-anchored'; }
            }
            // 4) last resort: whatever the stability loop was watching
            if (!answer) { answer = txt; strategy = 'dom'; }
            LOG('answer ready in', Date.now() - t0, 'ms; extract =', strategy, '; len =', answer.length);
            return { answer, strategy };
          }
        } else {
          lastText = txt;
          stableSince = Date.now();
        }
      }
      await sleep(CFG.pollMs);
    }
    throw new Error('timed out after ' + CFG.maxWaitMs + 'ms waiting for the AI answer. ' +
      'Last text seen: ' + (lastText || '(nothing)').slice(0, 300));
  }

  // ------------------------- job execution ---------------------------------
  async function runJob(job) {
    if (running) throw new Error('agent busy with job ' + (currentJob && currentJob.job_id));
    running = true;
    currentJob = job;
    job.t0 = Date.now();
    setStatus({ agent: 'ready', url: location.href });
    try {
      let phase = job.phase || 'start';

      if (phase === 'start') {
        // Always start from the homepage: known-good search box + AI Mode button.
        // The AI Mode results page (udm=50) uses a different, harder-to-target
        // input — don't fight it, go home first.
        if (!isGoogleHost() || location.pathname !== '/') {
          LOG('going to google.com home first (was', location.href.slice(0, 80), ')');
          await setPending({ job: { job_id: job.job_id, prompt: job.prompt }, phase: 'start' });
          location.href = SITE.home;
          return; // this context dies; the reload resumes from rb_pending
        }
        await enterAiMode(job); // may set phase 'ai' + navigate (context dies)
        phase = 'ai';
      }

      if (phase === 'ai') {
        await submitPrompt(job.prompt, job); // sets phase 'submitted'
        phase = 'submitted';
      }

      // phase === 'submitted' (or just submitted in this same context)
      const res = await waitForAnswer(job);
      await clearPending();
      reportOk(job, res.answer, { strategy: res.strategy });
    } catch (e) {
      await clearPending();
      LOG('job failed:', e);
      reportErr(job, e && e.message ? e.message : String(e));
    } finally {
      running = false;
      currentJob = null;
    }
  }

  // Resume after a navigation killed the previous context.
  async function resume() {
    await sleep(600); // let the page settle
    const p = await getPending();
    if (!p || !p.job || !p.job.job_id) return;
    if (isBlockedPage()) {
      await clearPending();
      LOG('blocked page on resume — dropping job');
      return;
    }
    if (!isGoogleHost()) return; // wait until we land on google
    if (running) return;
    LOG('resuming job', p.job.job_id, 'from phase', p.phase);
    runJob({ job_id: p.job.job_id, prompt: p.job.prompt, phase: p.phase });
  }

  // ------------------------- message wiring --------------------------------
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.kind === 'rb-job') {
      // Async response: check storage for an already-completed job first
      // (dispatch retries must not re-run work that already finished).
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
      sendResponse({ ok: true, url: location.href });
      return;
    }
    return undefined;
  });

  setStatus({ agent: 'loaded', url: location.href });
  resume();
})();
