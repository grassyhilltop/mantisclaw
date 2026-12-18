/* MantisClaw link: the connection from this page to a MantisClaw server (server/mantis_server.py), on this computer
   or on a Colab GPU, and the small panel where a person makes it.

   Mantis.link.status                    {mode: "none"|"local"|"colab", url, connected, info}
   Mantis.link.connect(url, token)       -> Promise<info>   GET /health, then GET /mantis/info with the token
   Mantis.link.disconnect()
   Mantis.link.chat({text, history, image_b64})   -> Promise<{reply, actions, denied, timing}>   adds manifest and state
   Mantis.link.detect(jpegBlob, conf)    -> Promise<{detections, ms, model, backend}>
   Mantis.link.look(image_b64, question) -> Promise<{answer, ms, model}>
   Mantis.link.on("change", fn)
   Mantis.link.open(tab) / .close()      the panel (also opened by the chip at the top right); tab: "colab" (first, and the
                                         default), "local" or "sandbox". A click on the "A Colab GPU" tab also opens the
                                         notebook in a new tab. "A sandboxed agent" shows how to put an OpenClaw agent in a
                                         NemoClaw / OpenShell sandbox (a GitHub Codespace will do) in front of the same
                                         server, with its commands ready to copy and the token copied only on a click.

   The token is kept in sessionStorage only: it goes when the tab closes. A link from the Colab notebook carries the
   address and token after the "#", which browsers never send to a web server; the page reads them, takes them out of
   the address bar, shows the address and waits for one click before it connects.

   The page channel. While connected, the page also answers outside agents that reach the server's MCP endpoint (an
   OpenClaw agent in a NemoClaw sandbox, for example): it tells the server what it offers (POST /mantis/page, on
   connect, after each action and every 15 s), waits for what was asked (GET /mantis/events, a long poll), carries each
   allowed action out through Mantis.agent.remote (so the cursor and the ledger show it) or, without that, through
   Mantis.actions.run, and answers (POST /mantis/result). Mantis.link.status.info.page_channel says whether it runs.
   The page's own checks apply to every such action, exactly as to one from the chat.

   An idle tab must not hold a GPU for long. A Colab notebook releases its GPU after a while without use, and the server
   counts only real use (a chat turn, a question about the picture, a detection frame, an MCP tool call), so the
   channel's own requests keep nothing alive. (The notebook's server also counts the 30 s check below, so the VM stays
   while a connected page is in front, and its IDLE_MIN of 4 hours starts when it is not.) Even so the channel rests after 10 minutes in which nobody used the page (no chat,
   no action, no click or key here, nothing asked from outside) and starts again at the next use; and the check that
   the server is still there (/health, every 30 s, only while this tab is in front) carries no token. */
(function () {
  'use strict';
  const Mantis = window.Mantis = window.Mantis || {};
  const REPO = 'https://github.com/grassyhilltop/mantisclaw';
  // the notebook prints a link back to the page that sent you: Fast Eyes has its own copy of the notebook
  const NOTEBOOK = 'https://colab.research.google.com/github/grassyhilltop/mantisclaw/blob/main/colab/' +
    (location.pathname.indexOf('/fast-eyes/') === 0 ? 'fasteyes_colab.ipynb' : 'mantisclaw_colab.ipynb');
  const CODESPACE = 'https://codespaces.new/grassyhilltop/mantisclaw?quickstart=1';
  const LOCAL_URL = 'http://127.0.0.1:8765';
  const STORE = 'mantis.link';
  const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;

  const TOKEN_GONE = 'The server no longer accepts the token. It may have restarted with a new one.';
  let st = { mode: 'none', url: '', connected: false, info: null };
  let token = '', lastError = '', notice = '', pending = null, busy = false, gone = false, misses = 0, tab = 'colab';
  let waitMsg = '', gen = 0;   // waiting for a new Colab address to start answering; gen cancels a wait   // a Colab GPU is the usual way, so its tab comes first
  const listeners = { change: new Set() };
  function emit() {
    paint();
    for (const fn of listeners.change) { try { fn(status()); } catch (e) { console.error(e); } }
  }
  const status = () => ({ mode: st.mode, url: st.url, connected: st.connected, info: st.info ? { ...st.info, page_channel: chan.on } : null });

  /* code: address | token | network | timeout | stopped | origin | server | not_connected. status: the HTTP status, when there was one. */
  class LinkError extends Error { constructor(code, message, status) { super(message); this.name = 'LinkError'; this.code = code; this.status = status || 0; } }
  /* A server address as typed or as a link gave it: https, or http on this computer only. */
  function cleanUrl(raw) {
    let u;
    try { u = new URL(String(raw || '').trim()); } catch (e) { throw new LinkError('address', 'That is not a full address. It should look like https://… or http://127.0.0.1:8765'); }
    const local = LOCAL.test(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new LinkError('address', 'Use an https address, or http://127.0.0.1 for a server on this computer.');
    if (u.username || u.password) throw new LinkError('address', 'Leave names and passwords out of the address.');
    return { url: u.origin + u.pathname.replace(/\/+$/, ''), mode: local ? 'local' : 'colab' };
  }
  async function request(url, path, { method = 'GET', body, type, auth = '', timeout = 15000, signal } = {}) {
    const headers = {};
    if (auth) headers.Authorization = 'Bearer ' + auth;         // the token travels in this header only: never in an address
    if (type) headers['Content-Type'] = type;
    const ac = new AbortController();
    let why = '', r, j = null;
    const timer = setTimeout(() => { why = why || 'timeout'; ac.abort(); }, timeout);
    const stop = () => { why = why || 'stopped'; ac.abort(); };
    if (signal) { if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true }); }
    try {
      r = await fetch(url + path, { method, headers, body, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: ac.signal });
      try { j = await r.json(); } catch (e) { if (why) throw e; /* else: not JSON */ }
    } catch (e) {
      if (why === 'timeout') throw new LinkError('timeout', 'The server took too long to answer.');
      if (why === 'stopped') throw new LinkError('stopped', 'Stopped.');
      throw new LinkError('network', 'No answer from the server.');
    } finally { clearTimeout(timer); if (signal) signal.removeEventListener('abort', stop); }
    if (r.status === 401) throw new LinkError('token', 'The server did not accept the token.', 401);
    if (!r.ok) throw new LinkError('server', j && j.error ? `The server said: ${String(j.error).slice(0, 160)}` : `The server answered ${r.status}.`, r.status);
    if (!j || typeof j !== 'object') throw new LinkError('server', 'The answer was not what a MantisClaw server sends.', r.status);
    return j;
  }

  /* A server that answers but sends no permission for this page's origin looks like no answer at all; this tells them apart. */
  async function reachable(url) {
    try { await fetch(url + '/health', { mode: 'no-cors', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(5000) }); return true; }
    catch (e) { return false; }
  }
  async function connect(rawUrl, rawToken) {
    const tok = String(rawToken || '').trim();
    let c;
    try {
      c = cleanUrl(rawUrl);
      if (!tok) throw new LinkError('token', 'Paste the token too. The server prints where it keeps it.');
    } catch (e) { lastError = e.message; paint(); throw e; }
    const my = ++gen;
    busy = true; lastError = ''; notice = ''; waitMsg = ''; pending = null; gone = false; paint();
    try {
      let h, fail = null;
      try {
        try { h = await request(c.url, '/health', { timeout: 8000 }); }
        catch (e) { if (e.code !== 'network') throw e; await new Promise(r => setTimeout(r, 200)); h = await request(c.url, '/health', { timeout: 8000 }); }   // once more: a connection the server had let go answers nothing the first time
      } catch (e) { fail = e; }
      /* A new Colab (Cloudflare) address can take minutes to start answering: on 17 Dec 2026, 3 to 7. Keep asking, and say
         so, instead of giving up at once; the notebook's step 4 says READY once its address works. */
      const silent = e => e && (e.code === 'network' || e.code === 'timeout');
      if (silent(fail) && c.mode !== 'local' && !(await reachable(c.url))) {
        const t0 = Date.now();
        while (silent(fail) && Date.now() - t0 < 10 * 60000) {
          waitMsg = `Waiting for ${c.url} to answer (${Math.round((Date.now() - t0) / 1000)} s). A new Colab address can take a few minutes ` +
            'to start working; this connects by itself once the notebook\u2019s step 4 says READY. Keep this tab open.';
          paint();
          await new Promise(r => setTimeout(r, 10000));
          if (my !== gen) throw new LinkError('stopped', 'Stopped waiting.');
          try { h = await request(c.url, '/health', { timeout: 8000 }); fail = null; } catch (e) { fail = e; }
        }
        waitMsg = '';
        if (silent(fail)) throw new LinkError(fail.code, `No answer from ${c.url} after 10 minutes. Is the notebook still running, and did its step 4 say READY?`);
      }
      if (fail) {
        if (fail.code === 'network' && await reachable(c.url)) throw new LinkError('origin', `The server is there, but it does not take requests from this page. Start it with --origins ${location.origin}`);
        if (silent(fail)) throw new LinkError(fail.code, c.mode === 'local'
          ? `No answer from ${c.url}. Is the server running? The browser may also ask to let this page reach apps on this computer: allow it.`
          : `No answer from ${c.url}. Is the notebook still running?`);
        throw new LinkError('server', `${c.url} answers, but not as a MantisClaw server.`);
      }
      if (!h || h.ok !== true || h.name !== 'mantisclaw') throw new LinkError('server', `${c.url} answers, but not as a MantisClaw server.`);
      let info;
      try { info = await request(c.url, '/mantis/info', { auth: tok }); }
      catch (e) { throw e.code === 'token' ? new LinkError('token', 'Wrong token. Copy it again from where the server keeps it.') : e; }
      token = tok; misses = 0;
      st = { mode: c.mode, url: c.url, connected: true, info };
      try { sessionStorage.setItem(STORE, JSON.stringify({ url: c.url, token: tok })); } catch (e) { /* storage blocked: connected until the page reloads */ }
      chanStart();
      return status().info;
    } catch (e) {
      lastError = e.message || String(e);
      if (st.connected && st.url !== c.url) { /* the earlier connection stays as it was */ }
      else if (!st.connected) { st = { mode: 'none', url: c.url, connected: false, info: null }; token = tok; tab = c.mode === 'local' ? 'local' : 'colab'; }
      throw e;
    } finally { busy = false; waitMsg = ''; emit(); }
  }
  /* Disconnect says so, and stays on the tab the person came from. A Colab notebook does not hear of it: its GPU runs on
     until it is stopped there or releases itself (the notebook's IDLE_MIN: 4 hours after the last use, by default). */
  function disconnect() {
    const was = st.connected ? { url: st.url, mode: st.mode } : null;
    gen++;                                              // also stops waiting for an address that does not answer yet
    chanStop();
    token = ''; lastError = ''; pending = null; gone = false; misses = 0;
    notice = !was ? '' : `Disconnected from ${was.url}.` + (was.mode === 'colab'
      ? ' If it is your Colab notebook, it keeps its GPU until you stop it there (Runtime > Disconnect and delete runtime) or it has gone 4 hours without use (it releases itself then).' : '');
    if (was) tab = was.mode === 'local' ? 'local' : 'colab';
    try { sessionStorage.removeItem(STORE); } catch (e) { /* storage blocked */ }
    st = { mode: 'none', url: '', connected: false, info: null };
    emit();
  }
  /* The server stopped answering: the address and token are kept for one click on Connect again. */
  function lost(why) {
    if (!st.connected) return;
    chanStop();
    st = { mode: 'none', url: st.url, connected: false, info: null };
    lastError = why; gone = true; emit();
  }
  async function call(path, opt) {
    if (!st.connected) throw new LinkError('not_connected', 'The agent is not connected. Open “Agent” at the top right to connect.');
    const url = st.url;
    used();
    try { return await request(url, path, { ...opt, auth: token }); }
    catch (e) {
      if (e.code === 'token') lost(TOKEN_GONE);
      else if (e.code === 'network' && st.connected && st.url === url) {     // gone, or one lost request? /health tells
        try { await request(url, '/health', { timeout: 5000 }); } catch (h) { lost('The server stopped answering. It may have shut down.'); }
      }
      throw e;
    }
  }
  function chat(req) {
    req = req || {};
    const A = Mantis.actions, body = { text: String(req.text || '').slice(0, 2000), manifest: A ? A.manifest() : { version: 1, page: 'fast-eyes', actions: [] }, state: A ? A.state() : {} };
    if (Array.isArray(req.history) && req.history.length) body.history = req.history.slice(-6);
    if (req.image_b64) body.image_b64 = req.image_b64;
    return call('/mantis/chat', { method: 'POST', type: 'application/json', body: JSON.stringify(body), timeout: 180000 });
  }
  function detect(jpegBlob, conf) {
    const c = typeof conf === 'number' && isFinite(conf) ? Math.min(0.99, Math.max(0.01, conf)) : 0.25;
    return call('/mantis/detect?conf=' + c.toFixed(2), { method: 'POST', type: 'image/jpeg', body: jpegBlob, timeout: 15000 });
  }
  function look(image_b64, question) {
    return call('/mantis/look', { method: 'POST', type: 'application/json', timeout: 120000,
      body: JSON.stringify({ image_b64: image_b64 || '', question: String(question || '').slice(0, 500) }) });
  }
  function on(name, fn) { if (listeners[name] && typeof fn === 'function') listeners[name].add(fn); return () => listeners[name] && listeners[name].delete(fn); }

  /* ---- the page channel (see the top of the file) ---- */
  const CHAN_POST_MS = 15000, CHAN_IDLE_MS = 10 * 60000, CHAN_BACKLOG_MS = 1500, CHAN_ANSWER_MS = 24000, CHAN_POLL_MS = 35000;
  const chan = { gen: 0, on: false, resting: false, none: false, after: 0, abort: null, timer: 0, postT: 0, usedAt: Date.now(), fails: 0, did: 0, refused: 0, dropped: 0 };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  /* How long a request to /mantis/events took on the network, as the browser timed it. The page's own clock cannot tell:
     while Fast Eyes loads or runs its models the main thread is held for seconds, and an answer that came at once looks
     late. NaN when the browser does not say. */
  const waits = [];
  try {
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) if (e.name.includes('/mantis/events')) { waits.push({ name: e.name, start: e.startTime, took: e.duration }); if (waits.length > 12) waits.shift(); }
    }).observe({ type: 'resource' });
  } catch (e) { /* no resource timings in this browser: what the first wait brings is then never carried out */ }
  async function waitOnNetwork(name, t0) {
    for (let i = 0; i < 20; i++) {                                 // the browser hands the timing over a moment after the answer
      const w = waits.filter(x => x.name === name && x.start >= t0 - 20).pop();
      if (w) return w.took;
      await sleep(50);
    }
    return NaN;
  }
  /* Somebody used the page or the agent: the channel stays up (or comes back from its rest). */
  function used() { chan.usedAt = Date.now(); if (chan.resting && st.connected) chanStart(); }
  function chanStart() {
    chanStop();
    const g = ++chan.gen;
    chan.usedAt = Date.now(); chan.fails = 0; chan.none = false;
    chan.timer = setInterval(() => {
      if (Date.now() - chan.usedAt > CHAN_IDLE_MS) { chanStop(); chan.resting = true; emit(); } else chanPost();
    }, CHAN_POST_MS);
    chanPost(); chanLoop(g);
  }
  function chanStop() {
    chan.gen++; clearInterval(chan.timer); clearTimeout(chan.postT);
    if (chan.abort) chan.abort.abort();
    chan.abort = null; chan.on = false; chan.resting = false;
  }
  /* What this page offers and how it stands, for the server to hand to an outside agent. */
  async function chanPost() {
    if (!st.connected || chan.resting || chan.none) return;
    const url = st.url, A = Mantis.actions;
    let body;
    try { body = JSON.stringify({ manifest: A ? A.manifest() : { version: 1, page: 'fast-eyes', actions: [] }, state: A ? A.state() : {} }); }
    catch (e) { return; }                                          // the page's own state could not be read just now: the next post will
    const tok = token;
    if (!tok) return;
    try { await request(url, '/mantis/page', { method: 'POST', type: 'application/json', body, auth: tok, timeout: 10000 }); }
    catch (e) { if (e.code === 'token' && st.connected && st.url === url) lost(TOKEN_GONE); }
  }
  function chanPostSoon() { clearTimeout(chan.postT); chan.postT = setTimeout(chanPost, 200); }
  async function chanLoop(g) {
    const live = () => g === chan.gen && st.connected;
    const url = st.url, tok = token;
    let first = true;                                              // the first answer may hold what was asked before this page listened
    chan.on = true; chan.after = 0; emit();
    while (live()) {
      const ac = chan.abort = new AbortController(), t0 = performance.now(), path = '/mantis/events?after=' + chan.after;
      let evs, waited = NaN;
      try {
        const r = await request(url, path, { auth: tok, timeout: CHAN_POLL_MS, signal: ac.signal });
        evs = Array.isArray(r.events) ? r.events : [];
        if (typeof r.waited_ms === 'number' && isFinite(r.waited_ms)) waited = r.waited_ms;
      } catch (e) {
        if (!live()) break;
        if (e.code === 'token') { lost(TOKEN_GONE); break; }
        if (e.status === 404 || e.status === 405) { chan.none = true; break; }   // an older server without this channel: not asked again
        // no answer, or a bad one: wait longer each time, then listen afresh (the server may have restarted and count from 1 again)
        if (++chan.fails === 2) emit();
        first = true; chan.after = 0;
        await sleep(Math.min(30000, 1000 * 2 ** Math.min(chan.fails, 5)));
        continue;
      }
      if (!live()) break;
      if (chan.fails) { chan.fails = 0; emit(); chanPost(); }
      // Asked before this page was listening (it had just connected, reloaded or lost the server for a moment): never
      // carried out late. The server keeps its last 500 requests and hands such a list back at once, while a new request
      // is one the page has waited for. So what the first answer brings is carried out only if that answer is known
      // to have been waited for; in doubt it is dropped (the one who asked hears "no answer" and asks again). The server
      // says how long it held the answer back (waited_ms). An older server does not: then the browser's network timing
      // is used, which counts any time this page was too busy to take the answer in as waiting.
      let backlog = false;
      if (first && evs.length) backlog = isFinite(waited) ? waited < CHAN_BACKLOG_MS
        : performance.now() - t0 < CHAN_BACKLOG_MS || !(await waitOnNetwork(url + path, t0) >= CHAN_BACKLOG_MS);
      first = false;
      if (!live()) break;
      for (const ev of evs) {
        if (!ev || typeof ev.id !== 'number' || ev.id <= chan.after) continue;
        chan.after = ev.id;
        if (backlog) { chan.dropped++; continue; }
        await chanHandle(ev, url, tok, live);
        if (!live()) break;
      }
    }
    if (g === chan.gen) { chan.on = false; clearInterval(chan.timer); emit(); }
  }
  /* One thing an outside agent asked for. "do": carried out, then answered. "refused": the server's guard said no; the
     ledger hears of it and nothing is answered. A missing or misbehaving agent script never stops the channel. */
  async function chanHandle(ev, url, tok, live) {
    const agent = Mantis.agent, remote = agent && typeof agent.remote === 'function' ? agent.remote : null;
    used();
    if (ev.kind === 'refused') {
      chan.refused++;
      if (remote) { try { await Promise.race([remote.call(agent, ev), sleep(5000)]); } catch (e) { console.error('Mantis: the ledger did not take a refusal', e); } }
      return;
    }
    if (ev.kind !== 'do') return;
    let res = null;
    const work = (async () => {
      if (remote) return remote.call(agent, ev);
      if (Mantis.actions && typeof Mantis.actions.run === 'function') return Mantis.actions.run(ev.name, ev.args);
      return { ok: false, detail: 'This page has no actions to run.' };
    })();
    try { res = await Promise.race([work, sleep(CHAN_ANSWER_MS).then(() => ({ ok: false, detail: `The page had not finished after ${CHAN_ANSWER_MS / 1000} seconds. It may still finish.` }))]); }
    catch (e) { console.error('Mantis: an action asked from outside failed', e); res = { ok: false, detail: 'The page could not do it.' }; }
    work.catch(() => {});                                          // a late failure is not left unhandled
    if (!res || typeof res !== 'object') res = { ok: false, detail: 'The page gave no answer.' };
    chan.did++;
    if (!live()) return;                                           // disconnected while it ran: there is nobody to answer any more
    const body = JSON.stringify({ id: ev.id, ok: res.ok === true, detail: String(res.detail == null ? '' : res.detail).slice(0, 300) });
    try { await request(url, '/mantis/result', { method: 'POST', type: 'application/json', body, auth: tok, timeout: 10000 }); }
    catch (e) { if (e.code === 'token' && st.connected && st.url === url) lost(TOKEN_GONE); }
    chanPostSoon();
  }
  window.addEventListener('mantis:action', () => { used(); chanPostSoon(); });   // actions.js says so after every action, whoever asked
  for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, used, { capture: true, passive: true });

  /* Is the server still there? Only while this tab is in front, and never with the token (see the top of the file). */
  setInterval(async () => {
    if (!st.connected || document.hidden || busy) return;
    const url = st.url;
    try { await request(url, '/health', { timeout: 8000 }); misses = 0; }
    catch (e) { if (st.connected && st.url === url && ++misses >= 2) lost('The server stopped answering. It may have shut down.'); }
  }, 30000);

  /* ---- the chip and the panel ---- */
  const CSS = `
.mantis-link-chip { position: fixed; top: 10px; right: 12px; z-index: 2147482000; display: inline-flex; align-items: center; gap: 7px;
  font: 600 13px/1.2 var(--f-body, system-ui, sans-serif); color: var(--ink, #1a1a1a); background: var(--card, #fff); border: 1px solid var(--line, #e5e2db);
  border-radius: 999px; padding: 6px 12px 6px 10px; box-shadow: 0 2px 10px rgba(0,0,0,.12); cursor: pointer; max-width: calc(100vw - 24px); }
.mantis-link-chip:hover { border-color: var(--ink-3, #8a8a8a); }
.mantis-link-chip span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mantis-link-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--ink-3, #8a8a8a); flex: none; }
.mantis-link-chip[data-state="on"] .mantis-link-dot { background: var(--ok, #15803d); }
.mantis-link-chip[data-state="busy"] .mantis-link-dot, .mantis-link-chip[data-state="ask"] .mantis-link-dot { background: var(--warn, #b45309); }
.mantis-link-chip[data-state="lost"] .mantis-link-dot { background: var(--bad, #b91c1c); }
.mantis-link-panel { position: fixed; top: 48px; right: 12px; z-index: 2147482000; width: min(420px, calc(100vw - 24px)); overflow: auto;
  max-height: calc(var(--mantis-vh, 100vh) - 108px - var(--mantis-lift, 0px));   /* ends above the ledger's button, bottom left (cursor.js sets these) */
  background: var(--card, #fff); color: var(--ink, #1a1a1a); border: 1px solid var(--line, #e5e2db); border-radius: 12px; box-shadow: 0 10px 40px rgba(0,0,0,.22);
  padding: 14px; display: grid; gap: 10px; font: 14px/1.45 var(--f-body, system-ui, sans-serif); }
.mantis-link-panel[hidden] { display: none; }
.mantis-link-panel h2 { font: 700 16px/1.2 var(--f-body, system-ui, sans-serif); margin: 0; letter-spacing: 0; text-transform: none; color: var(--ink, #1a1a1a); }
.mantis-link-panel p { margin: 0; color: var(--ink-2, #5a5a5a); font-size: 13px; }
.mantis-link-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.mantis-link-x { border: 0; background: none; font-size: 20px; line-height: 1; padding: 2px 6px; color: var(--ink-2, #5a5a5a); cursor: pointer; }
.mantis-link-tabs { display: grid; grid-auto-columns: minmax(0, 1fr); grid-auto-flow: column; gap: 6px; }
.mantis-link-tabs button { padding: 8px 6px; border-radius: 8px; font-weight: 600; font-size: 13px; line-height: 1.2; white-space: normal; }
.mantis-link-tabs button[aria-selected="true"] { background: var(--accent, #8c1515); color: var(--accent-ink, #fff); border-color: var(--accent, #8c1515); }
#mantisLinkTabColab::after { content: " \\2197"; font-weight: 400; }   /* it also opens the notebook in a new tab */
.mantis-link-sub { display: block; font-size: 12px; color: var(--ink-2, #5a5a5a); margin-top: 3px; }
.mantis-link-ok { color: var(--ok, #15803d); font-weight: 600; }
.mantis-link-steps { margin: 0; padding-left: 18px; display: grid; gap: 6px; font-size: 13px; color: var(--ink-2, #5a5a5a); }
.mantis-link-cmd { display: flex; gap: 6px; align-items: flex-start; margin-top: 3px; }
.mantis-link-cmd code { flex: 1; min-width: 0; font: 12px/1.45 var(--f-mono, ui-monospace, monospace); background: var(--bg, #f7f5f0); border: 1px solid var(--line, #e5e2db);
  border-radius: 6px; padding: 5px 7px; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ink, #1a1a1a); }
.mantis-link-cmd button { font-size: 12px; padding: 4px 8px; flex: none; }
.mantis-link-form { display: grid; grid-template-columns: auto 1fr; gap: 6px 8px; align-items: center; font-size: 13px; }
.mantis-link-form input { width: 100%; min-width: 0; font: 13px var(--f-mono, ui-monospace, monospace); padding: 6px 8px; }
.mantis-link-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.mantis-link-go { background: var(--accent, #8c1515); color: var(--accent-ink, #fff); border-color: var(--accent, #8c1515); font-weight: 600; padding: 7px 14px; border-radius: 8px;
  text-decoration: none; display: inline-block; font-size: 14px; border-width: 1px; border-style: solid; }
.mantis-link-msg { font-size: 13px; color: var(--ink-2, #5a5a5a); min-height: 1.2em; }
.mantis-link-msg.err { color: var(--bad, #b91c1c); }
.mantis-link-info { display: grid; grid-template-columns: auto 1fr; gap: 3px 12px; margin: 0; font-size: 13px; }
.mantis-link-info dt { color: var(--ink-3, #8a8a8a); }
.mantis-link-info dd { margin: 0; font: 12.5px var(--f-mono, ui-monospace, monospace); overflow-wrap: anywhere; }
.mantis-link-ask { border: 1px solid var(--warn, #b45309); border-radius: 8px; padding: 10px; display: grid; gap: 8px; }
.mantis-link-ask b { overflow-wrap: anywhere; }
.mantis-link-alt { border-top: 1px dashed var(--line, #e5e2db); padding-top: 10px; display: grid; gap: 8px; }
.mantis-link-alt p b { color: var(--ink, #1a1a1a); }
/* a narrow window: the chip moves to the bottom edge, and the panel rests above the ledger's button and the chip that
   share that edge (as the agent's input does), so its last row (Disconnect, a message) can always be reached; however
   tall, it ends below the agent's resting cursor and badges at the top right */
@media (max-width: 640px) { .mantis-link-chip { top: auto; bottom: 10px; }
  .mantis-link-panel { top: auto; bottom: calc(76px + var(--mantis-lift, 0px) + var(--mantis-kb, 0px)); max-height: calc(var(--mantis-vh, 100vh) - 128px - var(--mantis-lift, 0px)); } }`;
  const h = (tag, attrs, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) { if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v); }
    for (const k of kids.flat()) if (k != null && k !== false) e.append(k);
    return e;
  };
  /* A button that copies text, says "Copied" for a moment, and keeps the text out of the page */
  const copier = (label, title, get, id) => {
    const b = h('button', { type: 'button', text: label, title, id });
    b.addEventListener('click', async () => { try { await navigator.clipboard.writeText(get()); b.textContent = 'Copied'; } catch (e) { b.textContent = 'Could not copy'; } setTimeout(() => { b.textContent = label; }, 1500); });
    return b;
  };
  const cmd = (text, id) => {
    const b = h('button', { type: 'button', text: 'Copy', title: 'Copy this command', id });
    b.addEventListener('click', async () => { try { await navigator.clipboard.writeText(text); b.textContent = 'Copied'; } catch (e) { b.textContent = 'Select it'; } setTimeout(() => { b.textContent = 'Copy'; }, 1500); });
    return h('div', { class: 'mantis-link-cmd' }, h('code', { text }), b);
  };
  let chip, chipText, panel, body, built = false, shownMsg = '';
  const field = { url: null, token: null, tab: '' };
  const extras = h('div', { id: 'mantisLinkExtras', style: 'display:grid;gap:8px' });   // other MantisClaw scripts put their switches here; shown while connected
  function build() {
    if (built || !document.body) return; built = true;
    document.head.append(h('style', { id: 'mantis-link-style', text: CSS }));
    chipText = h('span', { text: 'Agent: not connected' });
    chip = h('button', { type: 'button', class: 'mantis-link-chip', id: 'mantisLinkChip', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', title: 'Connect the agent to a server', onclick: () => (panel.hidden ? open() : close()) },
      h('span', { class: 'mantis-link-dot', 'aria-hidden': 'true' }), chipText);
    body = h('div', { style: 'display:grid;gap:10px' });
    panel = h('div', { class: 'mantis-link-panel', id: 'mantisLinkPanel', role: 'dialog', 'aria-label': 'Connect the agent', hidden: true, tabindex: '-1' },
      h('div', { class: 'mantis-link-head' }, h('h2', { text: 'The agent' }), h('button', { type: 'button', class: 'mantis-link-x', 'aria-label': 'Close', text: '×', onclick: close })), body);
    panel.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); close(); chip.focus(); } });
    document.body.append(chip, panel);
    paint();
  }
  function open(which) {
    build(); if (!panel) return;
    if (which === 'local' || which === 'colab' || which === 'sandbox') { tab = which; if (!st.connected && !busy) lastError = notice = ''; }   // asked for by name (the card's button): a fresh start, without an older message
    panel.hidden = false; chip.setAttribute('aria-expanded', 'true'); paint();
    if (st.connected) refreshInfo();                    // what the server reports, as it is now (a detector may have finished loading)
  }
  async function refreshInfo() {
    const url = st.url;
    try { const info = await call('/mantis/info', {}); if (st.connected && st.url === url) { st = { ...st, info }; emit(); } }
    catch (e) { /* call() has already said so if the server is gone */ }
  }
  function close() { if (!panel) return; panel.hidden = true; chip.setAttribute('aria-expanded', 'false'); }
  const say = () => h('div', { class: 'mantis-link-msg' + (lastError ? ' err' : ''), role: 'status', id: 'mantisLinkMsg', text: busy ? (waitMsg || 'Connecting…') : lastError || notice },
    busy && waitMsg ? h('button', { type: 'button', id: 'mantisLinkStopWait', text: 'Stop waiting', style: 'margin-left:8px', onclick: () => { gen++; } }) : null);
  function form(defUrl, quiet) {                       // quiet: a plain Connect button, for a fallback that is not the main way
    // what was typed stays through a repaint of the same tab; else the address last tried here, else the usual one
    const typed = field.tab === tab && field.url ? { url: field.url.value, token: field.token.value } : null;
    const mine = st.url && !st.connected && (tab === 'local') === LOCAL.test(new URL(st.url).hostname);
    field.tab = tab;
    field.url = h('input', { type: 'text', id: 'mantisLinkUrl', placeholder: defUrl || 'https://…', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Server address' });
    field.token = h('input', { type: 'password', id: 'mantisLinkToken', placeholder: 'the token', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Token' });
    field.url.value = typed ? typed.url : mine ? st.url : defUrl;
    field.token.value = typed ? typed.token : mine ? token : '';
    const go = () => connect(field.url.value, field.token.value).catch(() => {});
    for (const f of [field.url, field.token]) f.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
    return [h('div', { class: 'mantis-link-form' }, h('label', { for: 'mantisLinkUrl', text: 'Address' }), field.url, h('label', { for: 'mantisLinkToken', text: 'Token' }), field.token),
            h('div', { class: 'mantis-link-row' }, h('button', { type: 'button', class: quiet ? '' : 'mantis-link-go', id: 'mantisLinkConnect', text: 'Connect', disabled: busy, onclick: go }))];
  }
  /* The page channel in a few words, for the panel. */
  const chanText = () => (chan.on ? (chan.fails >= 2 ? 'not reaching the server; trying again'
      : `listening: another agent that holds the token can ask this page to press its controls, through the server (MCP); each request is checked and listed in the ledger${chan.did || chan.refused ? ` (${chan.did} done, ${chan.refused} refused by the guard)` : ''}` +
        `${chan.dropped ? `; ${chan.dropped} asked before this page listened ${chan.dropped === 1 ? 'was' : 'were'} not carried out` : ''}`)
    : chan.resting ? `resting after ${Math.round(CHAN_IDLE_MS / 60000)} minutes without use, so an idle tab holds no GPU; any click here wakes it`
    : chan.none ? 'this server has no channel for them' : 'off');
  const detText = d => (!d ? 'none on this server' : d.state === 'loading' ? `${d.model}, still loading` : d.state === 'failed' ? `${d.model} did not load${d.error ? ': ' + String(d.error).slice(0, 80) : ''}`
    : `${d.model}${d.backend ? ` (${d.backend})` : ''}`);
  const gpuText = g => (g ? String(g).split('\n')[0].replace(/, (\d+ MiB), (\d+ MiB)$/, ' ($1 of $2 in use)') : 'none found (the model runs on the processor)');
  const gpuName = g => (g ? String(g).split('\n')[0].split(',')[0].trim().slice(0, 40) : '');   // "Tesla T4, 1200 MiB, 15360 MiB" -> "Tesla T4"
  function paintChip() {
    if (!built) return;
    let d = null;
    try { d = Mantis.remote && Mantis.remote.stats ? Mantis.remote.stats() : null; } catch (e) { d = null; }
    let cl = null;   // cloud mode (mantis/cloud.js) also sends frames
    try { cl = Mantis.cloud && Mantis.cloud.stats ? Mantis.cloud.stats() : null; } catch (e) { cl = null; }
    const i = st.info || {}, model = i.model ? String(i.model).slice(0, 40) : 'model not reported';
    chip.dataset.state = st.connected ? 'on' : busy ? 'busy' : pending ? 'ask' : gone ? 'lost' : 'off';
    chipText.textContent = st.connected ? `Agent: connected · ${st.mode === 'local' ? 'this computer · ' : ''}${gpuName(i.gpu) || 'no GPU'} · ${model}${(d && d.on) || (cl && cl.on) ? ' · sending frames' : ''}`
      : busy ? (waitMsg ? 'Agent: waiting for the server…' : 'Agent: connecting…') : pending ? 'Agent: connect?' : gone ? 'Agent: server not answering' : 'Agent: not connected';
    chip.title = st.connected ? `Connected to ${st.url} (${st.mode === 'local' ? 'this computer' : 'a server you started'}). Click for details.` : 'Connect the agent to a server';
  }
  const ext = (href, text) => h('a', { href, target: '_blank', rel: 'noopener', text });
  /* Connected: what the server reports, the switches of the other scripts, and Disconnect. */
  function connectedView() {
    const i = st.info || {}, det = i.detector, pol = i.policy || {};
    const talk = () => { close(); try { if (Mantis.chat && typeof Mantis.chat.open === 'function') Mantis.chat.open(); } catch (e) { console.error(e); } };
    return [
      h('p', {}, 'Connected to ', h('b', { text: st.url }), '. To talk to the agent, tap the green Mantis cursor at the top right, or press /. ' +
        'It can only press this page’s own controls.'),
      h('div', { class: 'mantis-link-row' }, h('button', { type: 'button', class: 'mantis-link-go', id: 'mantisLinkTalk', text: 'Talk to it', onclick: talk })),
      h('dl', { class: 'mantis-link-info', id: 'mantisLinkInfo' },
        h('dt', { text: 'GPU' }), h('dd', { text: gpuText(i.gpu) }),
        h('dt', { text: 'Model' }), h('dd', { text: i.model || 'not reported' }),
        h('dt', { text: 'Detector' }), h('dd', { text: detText(det) }),
        h('dt', { text: 'Guard' }), h('dd', { text: `${i.guard === 'c++' ? 'C++' : i.guard || 'not reported'}${pol.max_actions_per_turn ? `, at most ${pol.max_actions_per_turn} actions a turn` : ''}` }),
        h('dt', { text: 'Outside agents' }), h('dd', { id: 'mantisLinkChannel', text: chanText() })),
      extras,
      say(),
      h('div', { class: 'mantis-link-row' }, h('button', { type: 'button', id: 'mantisLinkDisconnect', text: 'Disconnect', onclick: disconnect }))];
  }
  /* A sandboxed agent in front of the same server: an OpenClaw agent with a shell of its own, confined by OpenShell,
     calls this page's actions through the server's MCP endpoint. The steps a person repeats are buttons; the commands
     carry the connected server's address; the token goes to the clipboard only when "Copy token" is clicked, and is
     never written into the panel. */
  function sandboxView() {
    const addr = st.connected ? st.url : '<address>';
    const local = st.connected && LOCAL.test(new URL(st.url).hostname);
    const tokenBtn = copier('Copy token', 'Copies the token to the clipboard, for the prompt of sandbox_up.sh (it is not shown here)', () => token, 'mantisLinkSbToken');
    if (!st.connected) tokenBtn.disabled = true;
    return [
      h('p', {}, 'An ', h('b', { text: 'OpenClaw agent with its own shell' }), ', inside an NVIDIA NemoClaw / OpenShell sandbox on a machine with Docker ' +
        '(a GitHub Codespace works), drives this page’s controls through the server’s MCP endpoint. Its moves show here with a “… via MCP” cursor and in ' +
        'the ledger, and every call still passes the guard and this page’s own check.'),
      h('ol', { class: 'mantis-link-steps', id: 'mantisLinkSandbox' },
        h('li', {}, st.connected
          ? [h('span', { class: 'mantis-link-ok', text: 'A GPU server is connected: ' }), h('b', { text: st.url }), '. ',
             local ? 'A Codespace cannot reach a server on this computer: use a Colab GPU for this, or run the sandbox here.' : 'Its notebook’s step 5 makes the sandbox’s model.']
          : ['A GPU server must be connected first (the notebook’s steps 1 to 5 on a Colab GPU).',
             h('div', { class: 'mantis-link-row', style: 'margin-top:4px' }, h('button', { type: 'button', id: 'mantisLinkSbColab', text: 'Start a Colab GPU', onclick: () => { tab = 'colab'; lastError = notice = ''; paint(); } }))]),
        h('li', {}, 'Open a Codespace of this repository: it has Docker and installs NemoClaw for you.',
          h('div', { class: 'mantis-link-row', style: 'margin-top:4px' }, h('a', { class: 'mantis-link-go', id: 'mantisLinkCodespace', href: CODESPACE, target: '_blank', rel: 'noopener', text: 'Open a GitHub Codespace' })),
          h('span', { class: 'mantis-link-sub', text: 'Needs a GitHub account and uses its free Codespaces hours; it stops after its idle timeout.' })),
        h('li', {}, 'In the Codespace’s terminal, put the sandbox in front of this server (about 5 minutes the first time). It asks for the token without showing it:',
          cmd(`tools/sandbox_up.sh ${addr}`, 'mantisLinkSbUpCopy'),
          h('div', { class: 'mantis-link-row', style: 'margin-top:4px' }, tokenBtn)),
        h('li', {}, 'Ask the sandboxed agent for something, and watch this page:',
          cmd('nemoclaw mantis agent --agent main --session-id "demo-$(date +%s)" -m "Using the mantis tools, turn the depth map off"', 'mantisLinkSbAskCopy'),
          h('span', { class: 'mantis-link-sub', text: 'A new --session-id each time starts a fresh conversation; OpenClaw remembers the old one and may repeat it.' }))),
      h('p', {}, h('b', { text: 'Optional:' }), ' have OpenShell itself refuse an action, here the arm:', cmd(`tools/sandbox_up.sh ${addr} arm_skill`, 'mantisLinkSbDenyCopy')),
      // the terminal commands a person needs again and again, so nobody has to remember them
      h('p', {}, h('b', { text: 'From your own computer\u2019s terminal' }), ' (GitHub CLI): open a shell in the Codespace, lighter than the browser editor on a slow connection:',
        cmd('gh codespace ssh', 'mantisLinkSbSshCopy'),
        h('span', { class: 'mantis-link-sub', text: 'Needs a Codespace made after 18 Dec 2026, or one rebuilt (Codespaces: Rebuild Container), for its SSH server.' })),
      h('p', {}, 'Let the Claude app drive the Codespace\u2019s terminal:', cmd('claude remote-control', 'mantisLinkSbClaudeCopy'))];
  }
  function paint() {
    if (!built) return;
    paintChip();
    if (panel.hidden) return;
    const keep = document.activeElement && panel.contains(document.activeElement) ? document.activeElement.id : '';
    if (st.connected || pending) field.tab = '';
    body.replaceChildren();
    if (pending) {
      let sending = false;
      try { sending = !!(Mantis.remote && Mantis.remote.stats && Mantis.remote.stats().on); } catch (e) { sending = false; }
      body.append(h('div', { class: 'mantis-link-ask', id: 'mantisLinkAsk' },
        h('div', {}, 'A link gave this page a server to use:', h('br'), h('b', { text: pending.url })),
        h('p', { text: 'Connect only if you started this server yourself. What you ask, and camera frames when you turn that on, go to it.' +
          (st.connected ? ` This page is connected to ${st.url} now; connecting replaces that.` : '') +
          (st.connected && sending ? ' Camera frames are going to that server now; connecting stops them, and they go to the new server only if you turn that on again.' : '') }),
        h('div', { class: 'mantis-link-row' },
          h('button', { type: 'button', class: 'mantis-link-go', id: 'mantisLinkAccept', text: 'Connect', disabled: busy, onclick: () => { const p = pending; connect(p.url, p.token).catch(() => {}); } }),
          h('button', { type: 'button', id: 'mantisLinkDecline', text: 'No', onclick: () => { pending = null; paint(); } }))), say());
    } else {
      /* the tabs: how to get a server (or, once connected, this server), and a sandboxed agent in front of it */
      const pick = t => () => {
        tab = t; lastError = notice = ''; paint();
        // the Colab tab is also the way to the notebook: a click opens it in a new tab (the button below does too)
        if (t === 'colab') { try { window.open(NOTEBOOK, '_blank', 'noopener'); } catch (e) { /* a blocked window: the button below is there */ } }
      };
      const view = st.connected ? (tab === 'sandbox' ? 'sandbox' : 'server') : (tab === 'local' || tab === 'sandbox' ? tab : 'colab');
      const tabBtn = (t, id, text, title) => h('button', { type: 'button', role: 'tab', id, 'aria-selected': String(view === t), text, title, onclick: pick(t) });
      if (!st.connected) body.append(h('p', { text: 'The agent’s language model runs on a server you start. Pick where:' }));
      body.append(h('div', { class: 'mantis-link-tabs', role: 'tablist' },
        st.connected ? tabBtn('server', 'mantisLinkTabServer', 'This server', 'The server this page is connected to')
          : [tabBtn('colab', 'mantisLinkTabColab', 'A Colab GPU', 'How to start a Colab GPU for the agent. Also opens the notebook in a new tab.'),
             tabBtn('local', 'mantisLinkTabLocal', 'This computer', 'How to start the model and the server on this computer')],
        tabBtn('sandbox', 'mantisLinkTabSandbox', 'A sandboxed agent', 'An OpenClaw agent in a NemoClaw / OpenShell sandbox, driving this page through the server')));
      if (view === 'server') body.append(...connectedView());
      else if (view === 'sandbox') body.append(...sandboxView());
      else if (view === 'local') body.append(
        h('ol', { class: 'mantis-link-steps' },
          h('li', {}, 'Install Ollama (', ext('https://ollama.com', 'ollama.com'), '). Then, in a terminal, get the model: about 4 GB, quickest on an NVIDIA GPU.',
            cmd('ollama pull nemotron-3.5-bolt:e2b')),
          h('li', {}, 'Get MantisClaw:', cmd(`git clone ${REPO}\ncd mantisclaw`)),
          h('li', {}, 'Start the server (on Windows, type python instead of python3). The first time, it makes a token and keeps it in the file mantis_token:',
            // The token is written by Python itself, not by a shell's "> file": Windows PowerShell 5 would write that as UTF-16.
            cmd('python3 server/mantis_server.py --token-file mantis_token')),
          h('li', {}, 'Click the link the server prints, or paste here the token it prints (it is also in the file mantis_token: ', h('code', { text: 'cat mantis_token' }),
            ', on Windows ', h('code', { text: 'type mantis_token' }), ').')),
        ...form(LOCAL_URL));
      else body.append(
        h('ol', { class: 'mantis-link-steps' },
          h('li', {}, 'Open the notebook on a paid runtime (Pay As You Go or Pro; a T4 GPU is enough, about 1.3 compute units an hour): Colab does not allow ' +
            'free runtimes to be driven mainly from another web page. Sign in with Google and choose Runtime > Run all. Colab warns that the notebook ' +
            'was not written by Google: choose Run anyway.',
            h('div', { class: 'mantis-link-row', style: 'margin-top:4px' }, h('a', { class: 'mantis-link-go', id: 'mantisLinkColab', href: NOTEBOOK, target: '_blank', rel: 'noopener', text: 'Open the notebook in Colab' }))),
          h('li', { id: 'mantisLinkColabLink' }, 'About two minutes later, step 4 prints a link back to this page, then says READY once Cloudflare has published ' +
            'the address (sometimes a few minutes more). Click the link (the notebook keeps running below it): this page opens ' +
            'and asks to connect to your server. Click Connect. ', h('b', { text: 'That is all:' }),
            ' the link carries the address and the token, so there is nothing to copy or paste. Keep the notebook’s tab open while you use the agent.')),
        // the fields are only a fallback: the link above already carries the address and the token
        h('div', { class: 'mantis-link-alt', id: 'mantisLinkAlt' },
          h('p', {}, h('b', { text: 'Optional:' }), ' only if the link will not open in this browser (the notebook runs on another computer, or in another ' +
            'browser), paste the address and the token that step 4 prints under the link, then click Connect.'),
          ...form('', true)));
      if (view !== 'server') body.append(say());
    }
    if (keep) { const e = document.getElementById(keep); if (e) e.focus(); }
    /* a new message is brought into view: in a short window the panel scrolls, and it is the line that says what to do */
    const said = busy ? waitMsg : lastError || notice;
    if (said && said !== shownMsg) { const m = document.getElementById('mantisLinkMsg'); if (m && m.scrollIntoView) m.scrollIntoView({ block: 'nearest' }); }
    shownMsg = said;
  }

  /* ---- on load: a link's address and token, or this tab's earlier connection ---- */
  function fromFragment() {
    const raw = location.hash.length > 1 ? location.hash.slice(1) : '';
    if (!/(^|&)(u|k)=/.test(raw)) return null;
    const q = new URLSearchParams(raw), u = q.get('u'), k = q.get('k') || '';
    try { history.replaceState(history.state, '', location.pathname + location.search); } catch (e) { /* the address bar keeps it */ }
    if (!u || !k.trim()) { lastError = 'That link is not whole: it should carry the server’s address and its token. Copy it again from the notebook.'; return null; }
    try { return { url: cleanUrl(u).url, token: k.trim() }; }
    catch (e) { lastError = `The link’s server address cannot be used. ${e.message}`; return null; }
  }
  /* The link opened in a tab that already shows this page: the page is not loaded again, only its "#" part changes. */
  window.addEventListener('hashchange', () => {
    const link = fromFragment();
    if (link) { pending = link; lastError = ''; open(); } else if (lastError) open();
  });
  function start() {
    build();
    const link = fromFragment();
    if (link) { pending = link; open(); return; }
    if (lastError) { open(); return; }
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(STORE) || 'null'); } catch (e) { saved = null; }
    if (saved && saved.url && saved.token) connect(saved.url, saved.token).catch(() => { token = saved.token; gone = true; paint(); });   // this tab was connected before it reloaded
  }

  Mantis.link = { connect, disconnect, chat, detect, look, on, open, close, extras, refresh: paintChip };
  Object.defineProperty(Mantis.link, 'status', { get: status, enumerable: true });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
