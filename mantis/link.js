/* MantisClaw link: the connection from this page to a MantisClaw server (server/mantis_server.py), on this computer
   or on a Colab GPU, and the small panel where a person makes it.

   Mantis.link.status                    {mode: "none"|"local"|"colab", url, connected, info}
   Mantis.link.connect(url, token)       -> Promise<info>   GET /health, then GET /mantis/info with the token
   Mantis.link.disconnect()
   Mantis.link.chat({text, history, image_b64})   -> Promise<{reply, actions, denied, timing}>   adds manifest and state
   Mantis.link.detect(jpegBlob, conf)    -> Promise<{detections, ms, model, backend}>
   Mantis.link.look(image_b64, question) -> Promise<{answer, ms, model}>
   Mantis.link.on("change", fn)
   Mantis.link.open() / .close()         the panel (also opened by the chip at the top right)

   The token is kept in sessionStorage only: it goes when the tab closes. A link from the Colab notebook carries the
   address and token after the "#", which browsers never send to a web server; the page reads them, takes them out of
   the address bar, shows the address and waits for one click before it connects.

   While connected the page asks the server's /health every 30 s to notice a server that has gone. /health needs no
   token and does not count as use, so an open tab alone never keeps a Colab GPU from releasing itself. */
(function () {
  'use strict';
  const Mantis = window.Mantis = window.Mantis || {};
  const REPO = 'https://github.com/grassyhilltop/mantisclaw';
  const NOTEBOOK = 'https://colab.research.google.com/github/grassyhilltop/mantisclaw/blob/main/colab/mantisclaw_colab.ipynb';
  const LOCAL_URL = 'http://127.0.0.1:8765';
  const STORE = 'mantis.link';
  const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;

  let st = { mode: 'none', url: '', connected: false, info: null };
  let token = '', lastError = '', pending = null, busy = false, gone = false, misses = 0, tab = 'local';
  const listeners = { change: new Set() };
  function emit() {
    paint();
    for (const fn of listeners.change) { try { fn(status()); } catch (e) { console.error(e); } }
  }
  const status = () => ({ mode: st.mode, url: st.url, connected: st.connected, info: st.info });

  /* code: address | token | network | timeout | origin | server | not_connected. status: the HTTP status, when there was one. */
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
  async function request(url, path, { method = 'GET', body, type, auth = '', timeout = 15000 } = {}) {
    const headers = {};
    if (auth) headers.Authorization = 'Bearer ' + auth;
    if (type) headers['Content-Type'] = type;
    let r;
    try { r = await fetch(url + path, { method, headers, body, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(timeout) }); }
    catch (e) {
      if (e && e.name === 'TimeoutError') throw new LinkError('timeout', 'The server took too long to answer.');
      throw new LinkError('network', 'No answer from the server.');
    }
    let j = null;
    try { j = await r.json(); } catch (e) { /* not JSON */ }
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
    busy = true; lastError = ''; pending = null; gone = false; paint();
    try {
      let h;
      try { h = await request(c.url, '/health', { timeout: 8000 }); }
      catch (e) {
        if (e.code === 'network' && await reachable(c.url)) throw new LinkError('origin', `The server is there, but it does not take requests from this page. Start it with --origins ${location.origin}`);
        if (e.code === 'network' || e.code === 'timeout') throw new LinkError(e.code, c.mode === 'local'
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
      return info;
    } catch (e) {
      lastError = e.message || String(e);
      if (st.connected && st.url !== c.url) { /* the earlier connection stays as it was */ }
      else if (!st.connected) st = { mode: 'none', url: c.url, connected: false, info: null };
      throw e;
    } finally { busy = false; emit(); }
  }
  function disconnect() {
    token = ''; lastError = ''; pending = null; gone = false; misses = 0;
    try { sessionStorage.removeItem(STORE); } catch (e) { /* storage blocked */ }
    st = { mode: 'none', url: '', connected: false, info: null };
    emit();
  }
  /* The server stopped answering: the address and token are kept for one click on Connect again. */
  function lost(why) {
    if (!st.connected) return;
    st = { mode: 'none', url: st.url, connected: false, info: null };
    lastError = why; gone = true; emit();
  }
  async function call(path, opt) {
    if (!st.connected) throw new LinkError('not_connected', 'The agent is not connected. Open “Agent” at the top right to connect.');
    const url = st.url;
    try { return await request(url, path, { ...opt, auth: token }); }
    catch (e) {
      if (e.code === 'token') lost('The server no longer accepts the token. It may have restarted with a new one.');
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
.mantis-link-panel { position: fixed; top: 48px; right: 12px; z-index: 2147482000; width: min(420px, calc(100vw - 24px)); max-height: calc(100vh - 60px); overflow: auto;
  background: var(--card, #fff); color: var(--ink, #1a1a1a); border: 1px solid var(--line, #e5e2db); border-radius: 12px; box-shadow: 0 10px 40px rgba(0,0,0,.22);
  padding: 14px; display: grid; gap: 10px; font: 14px/1.45 var(--f-body, system-ui, sans-serif); }
.mantis-link-panel[hidden] { display: none; }
.mantis-link-panel h2 { font: 700 16px/1.2 var(--f-body, system-ui, sans-serif); margin: 0; letter-spacing: 0; text-transform: none; color: var(--ink, #1a1a1a); }
.mantis-link-panel p { margin: 0; color: var(--ink-2, #5a5a5a); font-size: 13px; }
.mantis-link-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.mantis-link-x { border: 0; background: none; font-size: 20px; line-height: 1; padding: 2px 6px; color: var(--ink-2, #5a5a5a); cursor: pointer; }
.mantis-link-tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.mantis-link-tabs button { padding: 8px 6px; border-radius: 8px; font-weight: 600; }
.mantis-link-tabs button[aria-selected="true"] { background: var(--accent, #8c1515); color: var(--accent-ink, #fff); border-color: var(--accent, #8c1515); }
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
@media (max-width: 640px) { .mantis-link-chip { top: auto; bottom: 10px; } .mantis-link-panel { top: auto; bottom: 48px; } }`;
  const h = (tag, attrs, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) { if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v); }
    for (const k of kids.flat()) if (k != null && k !== false) e.append(k);
    return e;
  };
  const cmd = text => {
    const b = h('button', { type: 'button', text: 'Copy', title: 'Copy this command' });
    b.addEventListener('click', async () => { try { await navigator.clipboard.writeText(text); b.textContent = 'Copied'; } catch (e) { b.textContent = 'Select it'; } setTimeout(() => { b.textContent = 'Copy'; }, 1500); });
    return h('div', { class: 'mantis-link-cmd' }, h('code', { text }), b);
  };
  let chip, chipText, panel, body, built = false;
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
  function open() {
    build(); if (!panel) return;
    panel.hidden = false; chip.setAttribute('aria-expanded', 'true'); paint();
    if (st.connected) refreshInfo();                    // what the server reports, as it is now (a detector may have finished loading)
  }
  async function refreshInfo() {
    const url = st.url;
    try { const info = await call('/mantis/info', {}); if (st.connected && st.url === url) { st = { ...st, info }; emit(); } }
    catch (e) { /* call() has already said so if the server is gone */ }
  }
  function close() { if (!panel) return; panel.hidden = true; chip.setAttribute('aria-expanded', 'false'); }
  const say = () => h('div', { class: 'mantis-link-msg' + (lastError ? ' err' : ''), role: 'status', id: 'mantisLinkMsg', text: busy ? 'Connecting…' : lastError });
  function form(defUrl) {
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
            h('div', { class: 'mantis-link-row' }, h('button', { type: 'button', class: 'mantis-link-go', id: 'mantisLinkConnect', text: 'Connect', disabled: busy, onclick: go }))];
  }
  const detText = d => (!d ? 'none on this server' : d.state === 'loading' ? `${d.model}, still loading` : d.state === 'failed' ? `${d.model} did not load${d.error ? ': ' + String(d.error).slice(0, 80) : ''}`
    : `${d.model}${d.backend ? ` (${d.backend})` : ''}`);
  const gpuText = g => (g ? String(g).split('\n')[0].replace(/, (\d+ MiB), (\d+ MiB)$/, ' ($1 of $2 in use)') : 'none found (the model runs on the processor)');
  function paintChip() {
    if (!built) return;
    const d = Mantis.remote && Mantis.remote.stats ? Mantis.remote.stats() : null;
    chip.dataset.state = st.connected ? 'on' : busy ? 'busy' : pending ? 'ask' : gone ? 'lost' : 'off';
    chipText.textContent = st.connected ? `Agent: connected${st.mode === 'local' ? ' (this computer)' : ' (Colab GPU)'}${d && d.on ? ' · sending frames' : ''}`
      : busy ? 'Agent: connecting…' : pending ? 'Agent: connect?' : gone ? 'Agent: server not answering' : 'Agent: not connected';
  }
  function paint() {
    if (!built) return;
    paintChip();
    if (panel.hidden) return;
    const keep = document.activeElement && panel.contains(document.activeElement) ? document.activeElement.id : '';
    if (st.connected || pending) field.tab = '';
    body.replaceChildren();
    if (st.connected) {
      const i = st.info || {}, det = i.detector, pol = i.policy || {};
      body.append(
        h('p', {}, 'Connected to ', h('b', { text: st.url }), '. Ask in the chat: the agent can only press this page’s own controls.'),
        h('dl', { class: 'mantis-link-info', id: 'mantisLinkInfo' },
          h('dt', { text: 'GPU' }), h('dd', { text: gpuText(i.gpu) }),
          h('dt', { text: 'Model' }), h('dd', { text: i.model || 'not reported' }),
          h('dt', { text: 'Detector' }), h('dd', { text: detText(det) }),
          h('dt', { text: 'Guard' }), h('dd', { text: `${i.guard === 'c++' ? 'C++' : i.guard || 'not reported'}${pol.max_actions_per_turn ? `, at most ${pol.max_actions_per_turn} actions a turn` : ''}` })),
        extras,
        say(),
        h('div', { class: 'mantis-link-row' }, h('button', { type: 'button', id: 'mantisLinkDisconnect', text: 'Disconnect', onclick: disconnect })));
    } else if (pending) {
      body.append(h('div', { class: 'mantis-link-ask', id: 'mantisLinkAsk' },
        h('div', {}, 'A link gave this page a server to use:', h('br'), h('b', { text: pending.url })),
        h('p', { text: 'Connect only if you started this server yourself. What you ask, and camera frames when you turn that on, go to it.' }),
        h('div', { class: 'mantis-link-row' },
          h('button', { type: 'button', class: 'mantis-link-go', id: 'mantisLinkAccept', text: 'Connect', onclick: () => { const p = pending; connect(p.url, p.token).catch(() => {}); } }),
          h('button', { type: 'button', id: 'mantisLinkDecline', text: 'No', onclick: () => { pending = null; paint(); } }))), say());
    } else {
      const pick = t => () => { tab = t; lastError = ''; paint(); };
      body.append(
        h('p', { text: 'The agent’s language model runs on a server you start. Pick where:' }),
        h('div', { class: 'mantis-link-tabs', role: 'tablist' },
          h('button', { type: 'button', role: 'tab', id: 'mantisLinkTabLocal', 'aria-selected': String(tab === 'local'), text: 'This computer', onclick: pick('local') }),
          h('button', { type: 'button', role: 'tab', id: 'mantisLinkTabColab', 'aria-selected': String(tab === 'colab'), text: 'A Colab GPU', onclick: pick('colab') })));
      if (tab === 'local') body.append(
        h('ol', { class: 'mantis-link-steps' },
          h('li', {}, 'Install Ollama from ollama.com, then get the model:', cmd('ollama pull nemotron-3.5-bolt:e2b')),
          h('li', {}, 'Get MantisClaw:', cmd(`git clone ${REPO}\ncd mantisclaw`)),
          h('li', {}, 'Make a token and start the server:', cmd('python3 -c "import secrets; print(secrets.token_urlsafe(24))" > mantis_token\npython3 server/mantis_server.py --token-file mantis_token')),
          h('li', {}, 'Paste the token here (it is the text in the file mantis_token):')),
        ...form(LOCAL_URL));
      else body.append(
        h('ol', { class: 'mantis-link-steps' },
          h('li', {}, 'Open the notebook and run its cells (a free T4 GPU is enough):',
            h('div', { class: 'mantis-link-row', style: 'margin-top:4px' }, h('a', { class: 'mantis-link-go', id: 'mantisLinkColab', href: NOTEBOOK, target: '_blank', rel: 'noopener', text: 'Open the notebook in Colab' }))),
          h('li', { text: 'Its last cell prints a link back to this page. Open that link, or paste the address and token it prints here:' })),
        ...form(''));
      body.append(say());
    }
    if (keep) { const e = document.getElementById(keep); if (e) e.focus(); }
  }

  /* ---- on load: a link's address and token, or this tab's earlier connection ---- */
  function fromFragment() {
    const raw = location.hash.length > 1 ? location.hash.slice(1) : '';
    if (!/(^|&)(u|k)=/.test(raw)) return null;
    const q = new URLSearchParams(raw), u = q.get('u'), k = q.get('k');
    try { history.replaceState(history.state, '', location.pathname + location.search); } catch (e) { /* the address bar keeps it */ }
    if (!u || !k) return null;
    try { return { url: cleanUrl(u).url, token: k.trim() }; }
    catch (e) { lastError = `The link’s server address cannot be used. ${e.message}`; return null; }
  }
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
