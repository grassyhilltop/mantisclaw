#!/usr/bin/env node
/* End-to-end check of the MantisClaw page itself: the copy of Fast Eyes, every action in mantis/actions.js against the
   page's real controls, the connection (mantis/link.js) with its link flow and page channel, the GPU server's
   overlay (mantis/remote.js) and cloud mode, objects on the GPU server (mantis/cloud.js).

     node tests/e2e/a_page.js <page URL> <server URL> <token file>
     node tests/e2e/a_page.js                      starts both servers itself (ports A_PAGE_PORT 8801, A_SERVER_PORT 8802)

   The page is served by tools/dev_server.py and the server is server/mantis_server.py started with MANTIS_FAKE_LLM=1
   and MANTIS_FAKE_DETECT=1 (a keyword stand-in for the model, one fixed box for the detector). Chromium runs headless
   with a fake camera. Without WebGPU, Fast Eyes falls back to WASM and is slow: the waits here are long on purpose.
   One line per check: PASS, FAIL or SKIP (with the reason). Exit code 1 if any check failed.

   Environment: A_SHOTS (folder for the four screenshots, default docs/img; "none" to skip them),
   A_FIND_TIMEOUT_S (how long find_things may take to download its 127 MB text model, default 480). */
'use strict';
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const SHOTS = process.env.A_SHOTS === 'none' ? null : path.resolve(process.env.A_SHOTS || path.join(ROOT, 'docs', 'img'));
const FIND_TIMEOUT = 1000 * +(process.env.A_FIND_TIMEOUT_S || 480);
const NOTEBOOK = 'https://colab.research.google.com/github/grassyhilltop/mantisclaw/blob/main/colab/mantisclaw_colab.ipynb';

const results = [];
let SECRET = '';                                              // the token: never printed, whatever a failed check shows
function record(kind, name, why) {
  results.push({ kind, name });
  let tail = why === undefined || why === '' ? '' : '   [' + (typeof why === 'string' ? why : JSON.stringify(why)) + ']';
  if (SECRET) tail = tail.split(SECRET).join('<token>');
  console.log(kind + '  ' + name + (kind === 'PASS' ? '' : tail));
}
const check = (name, ok, why) => { record(ok ? 'PASS' : 'FAIL', name, why); return !!ok; };
const skip = (name, why) => record('SKIP', name, why);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const near = (a, b, tol) => Math.abs(a - b) <= tol;

const started = [];                                           // child processes this script started: stopped by process id at the end
async function waitHttp(url, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const r = await fetch(url); if (r.status < 500) return true; } catch (e) { /* not up yet */ } await sleep(200); }
  return false;
}
async function ownServers() {
  const pagePort = +(process.env.A_PAGE_PORT || 8801), serverPort = +(process.env.A_SERVER_PORT || 8802);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mantis-a-')), tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, crypto.randomBytes(24).toString('base64url'), { mode: 0o600 });
  const dev = spawn('python3', [path.join(ROOT, 'tools', 'dev_server.py'), '--port', String(pagePort), '--quiet'], { stdio: 'ignore' });
  const srv = spawn('python3', [path.join(ROOT, 'server', 'mantis_server.py'), '--token-file', tokenFile, '--listen', '127.0.0.1:' + serverPort],
    { stdio: 'ignore', cwd: ROOT, env: { ...process.env, MANTIS_FAKE_LLM: '1', MANTIS_FAKE_DETECT: '1' } });
  started.push(dev, srv);
  const page = 'http://127.0.0.1:' + pagePort + '/mantisclaw/', server = 'http://127.0.0.1:' + serverPort;
  if (!await waitHttp(page, 15000) || !await waitHttp(server + '/health', 15000)) throw new Error('the test servers did not start (are ports ' + pagePort + ' and ' + serverPort + ' free?)');
  return [page, server, tokenFile];
}

async function main() {
  let [pageUrl, serverUrl, tokenFile] = process.argv.slice(2);
  if (!pageUrl) [pageUrl, serverUrl, tokenFile] = await ownServers();
  else if (!serverUrl || !tokenFile) throw new Error('usage: node tests/e2e/a_page.js <page URL> <server URL> <token file>');
  serverUrl = serverUrl.replace(/\/+$/, '');
  const TOKEN = SECRET = fs.readFileSync(tokenFile, 'utf8').trim();
  const pageOrigin = new URL(pageUrl).origin, serverOrigin = new URL(serverUrl).origin;

  /* The server's MCP endpoint, as an outside agent would call it. */
  let rpc = 0;
  async function mcp(tool, args) {
    const r = await fetch(serverUrl + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name: tool, arguments: args || {} } }) });
    const j = await r.json();
    return { text: j.result && j.result.content && j.result.content[0] ? j.result.content[0].text : '', isError: !!(j.result && j.result.isError), raw: j };
  }

  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: 2, permissions: ['camera', 'clipboard-read', 'clipboard-write'] });
  // the "A Colab GPU" tab opens the notebook in a new tab: answered here by a stand-in, so the test reaches no outside site
  await ctx.route('https://colab.research.google.com/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>notebook stand-in</title>' }));
  const page = await ctx.newPage();
  page.setDefaultTimeout(30000);
  // every request for a camera, counted in the page itself (the webcam must never start by itself)
  await page.addInitScript(() => {
    const md = navigator.mediaDevices; window.__gum = [];
    if (!md || !md.getUserMedia) return;
    const orig = md.getUserMedia.bind(md);
    md.getUserMedia = c => { window.__gum.push(JSON.stringify(c || {}).slice(0, 120)); return orig(c); };
  });

  /* ---- everything the page asks for, and says ---- */
  const bad = [], pageErrors = [], navs = [], popups = [], tokenLeaks = [], serverReqs = [];
  let detectNow = 0, detectMax = 0;
  const detectTimes = [];
  page.on('request', r => {
    const u = r.url();
    if (u.includes(TOKEN)) tokenLeaks.push('in an address: ' + u.replace(TOKEN, '<token>').slice(0, 120));
    if (u.startsWith(serverOrigin)) serverReqs.push({ t: Date.now(), path: new URL(u).pathname, method: r.method(), auth: !!r.headers().authorization });
    if (u.startsWith(serverOrigin + '/mantis/detect') && r.method() === 'POST') { detectNow++; detectMax = Math.max(detectMax, detectNow); detectTimes.push(Date.now()); }
  });
  const detectDone = r => { if (r.url().startsWith(serverOrigin + '/mantis/detect') && r.method() === 'POST') detectNow--; };
  page.on('requestfinished', detectDone);
  let pollsDropped = 0;
  page.on('requestfailed', r => {
    detectDone(r);
    const why = r.failure() ? r.failure().errorText : '';
    if (r.url().startsWith(serverOrigin + '/mantis/events') && why === 'net::ERR_ABORTED') pollsDropped++;
    if (r.url().startsWith(pageOrigin) && why !== 'net::ERR_ABORTED') bad.push(why + ' ' + r.url());   // aborted: a video's range request, a model load replaced by a newer choice
  });
  page.on('response', r => { if (r.url().startsWith(pageOrigin) && r.status() >= 400) bad.push(r.status() + ' ' + r.url()); });
  page.on('pageerror', e => pageErrors.push(String(e && e.stack ? e.stack : e).slice(0, 400)));
  page.on('console', m => { if (m.text().includes(TOKEN)) tokenLeaks.push('in the console: ' + m.type()); });
  page.on('framenavigated', f => { if (f === page.mainFrame()) navs.push(f.url().split(TOKEN).join('<token>')); });
  page.on('popup', p => popups.push(p.url()));

  const ev = (fn, arg) => page.evaluate(fn, arg);
  const until = (fn, arg, ms) => page.waitForFunction(fn, arg, { timeout: ms, polling: 250 }).then(() => true, () => false);
  /* One action through the page's own executor. */
  const run = (name, args) => ev(async ([n, a]) => {
    const t0 = performance.now();
    const r = await Mantis.actions.run(n, a);
    return { ok: r.ok, detail: r.detail, rule: r.rule || null, reason: r.reason || null, target: !!r.target, ms: Math.round(performance.now() - t0) };
  }, [name, args]);
  const shot = async (name, opt) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name), type: 'png', ...(opt || {}) }); };

  /* =============== 1. a link from the notebook: #u=<server>&k=<token> =============== */
  console.log('--- the link from the notebook');
  const resp = await page.goto(pageUrl + '#u=' + serverUrl + '&k=' + TOKEN, { waitUntil: 'load', timeout: 120000 });
  check('the page loads', resp && resp.status() === 200, resp && resp.status());
  await until(() => !!(window.Mantis && Mantis.link && document.getElementById('mantisLinkPanel')), null, 20000);
  let s = await ev(() => ({ hash: location.hash, href: location.href, path: location.pathname, title: document.title, base: document.baseURI,
    ask: !!document.getElementById('mantisLinkAsk'), askText: (document.getElementById('mantisLinkAsk') || {}).textContent || '',
    chip: (document.getElementById('mantisLinkChip') || {}).textContent, connected: Mantis.link.status.connected, stored: sessionStorage.getItem('mantis.link') }));
  check('the title says MantisClaw', /MantisClaw/.test(s.title), s.title);
  check('link: the address bar no longer holds the address and token', s.hash === '' && !s.href.includes(TOKEN) && !s.href.includes('#'), s.href.replace(TOKEN, '<token>'));
  check('link: the page stays at its own path', s.path === new URL(pageUrl).pathname, s.path);
  check('link: the page shows the server it is about to use and waits', s.ask && s.askText.includes(serverUrl) && !s.connected && !s.askText.includes(TOKEN), s.askText.replace(TOKEN, '<token>').slice(0, 120));
  check('link: nothing is sent to the server before the click', serverReqs.length === 0, serverReqs.slice(0, 3));
  check('link: the token is not stored before the click', s.stored === null);
  check('chip: "Agent: connect?" while it waits', s.chip === 'Agent: connect?', s.chip);
  await page.click('#mantisLinkAccept');
  await until(() => Mantis.link.status.connected, null, 20000);
  s = await ev(() => ({ st: Mantis.link.status, chip: document.getElementById('mantisLinkChip').textContent, ss: sessionStorage.getItem('mantis.link'),
    ls: JSON.stringify(Object.entries(localStorage)), html: document.documentElement.outerHTML.length, cookie: document.cookie }));
  check('link: one click connects', s.st.connected && s.st.url === serverUrl && s.st.mode === 'local', s.st.connected);
  check('link: the token is kept in sessionStorage', !!s.ss && JSON.parse(s.ss).token === TOKEN && JSON.parse(s.ss).url === serverUrl);
  check('link: the token is not in localStorage or a cookie', !s.ls.includes(TOKEN) && !s.cookie.includes(TOKEN));
  check('chip: connected, on this computer, with the GPU (or that there is none) and the model', /^Agent: connected · this computer · .+ · fake/.test(s.chip), s.chip);
  check('link: the token is not in the page\'s markup', !(await ev(() => document.documentElement.outerHTML)).includes(TOKEN));
  await page.reload({ waitUntil: 'load', timeout: 120000 });
  const again = await until(() => !!(window.Mantis && Mantis.link && Mantis.link.status.connected), null, 30000);
  check('link: a reload of the same tab connects again by itself', again);
  await ev(() => Mantis.link.disconnect());
  s = await ev(() => ({ c: Mantis.link.status.connected, ss: sessionStorage.getItem('mantis.link'), chip: document.getElementById('mantisLinkChip').textContent }));
  check('disconnect: not connected, and the token is forgotten', !s.c && s.ss === null && s.chip === 'Agent: not connected', s);
  // the link opened in a tab that already shows the page: only the "#" part changes
  await ev(([u, k]) => { location.hash = 'u=' + u + '&k=' + k; }, [serverUrl, TOKEN]);
  await until(() => !!document.getElementById('mantisLinkAsk'), null, 10000);
  s = await ev(() => ({ hash: location.hash, href: location.href, ask: !!document.getElementById('mantisLinkAsk') }));
  check('link in an open tab: read, and taken out of the address bar', s.ask && s.hash === '' && !s.href.includes(TOKEN), s.href.replace(TOKEN, '<token>'));
  await page.click('#mantisLinkDecline');
  s = await ev(() => ({ c: Mantis.link.status.connected, ask: !!document.getElementById('mantisLinkAsk'), ss: sessionStorage.getItem('mantis.link'), tabs: !!document.getElementById('mantisLinkTabLocal') }));
  check('link: "No" connects nothing and stores nothing', !s.c && !s.ask && s.ss === null && s.tabs, s);
  await ev(() => { location.hash = 'u=ftp://example.org&k=abc'; });
  await sleep(600);
  s = await ev(() => ({ msg: (document.getElementById('mantisLinkMsg') || {}).textContent || '', hash: location.hash, ask: !!document.getElementById('mantisLinkAsk') }));
  check('link: an address that cannot be used is refused in plain words', !s.ask && s.hash === '' && /cannot be used/.test(s.msg), s.msg);
  await ev(() => Mantis.link.close());

  /* =============== 2. the page copy =============== */
  console.log('--- the page copy');
  s = await ev(() => ({ mantis: Object.keys(window.Mantis || {}), base: document.baseURI }));
  check('the base address points at Fast Eyes on the same origin', s.base === pageOrigin + '/fast-eyes/', s.base);
  check('Mantis.actions, Mantis.link and Mantis.remote are there', ['actions', 'link', 'remote'].every(k => s.mantis.includes(k)), s.mantis);
  for (const k of ['cursor', 'chat', 'agent']) if (!s.mantis.includes(k)) console.log('note  Mantis.' + k + ' is not on the page (another builder\'s script)');
  const sample = await until(() => { try { return !!session && !!still && !!lastFrame && lastFrame.dets.length > 0; } catch (e) { return false; } }, null, 300000);
  check('Fast Eyes starts: its detector loads from /fast-eyes/ and finds the sample\'s buttons', sample, await ev(() => document.getElementById('status').textContent));
  const worldUp = await until(() => { try { return world.ready && !!arm.mod && arm.mod.stats().ready; } catch (e) { return false; } }, null, 300000);
  check('Fast Eyes brings up its 3D view and the simulated arm', worldUp, await ev(() => document.getElementById('status').textContent));
  check('no asset failed to load', bad.length === 0, bad.slice(0, 6));

  // the MantisClaw card
  s = await ev(() => {
    const c = document.getElementById('mantisIntro'), r = c ? c.getBoundingClientRect() : null, q = id => document.getElementById(id);
    return c ? { top: Math.round(r.top + scrollY), h: Math.round(r.height), first: c === document.querySelector('.wrap').firstElementChild, text: c.textContent.replace(/\s+/g, ' '),
      colab: q('mantisIntroColab') && [q('mantisIntroColab').tagName, q('mantisIntroColab').textContent.trim()],
      local: q('mantisIntroLocal') && q('mantisIntroLocal').textContent.trim(), practice: q('mantisIntroPractice') && q('mantisIntroPractice').textContent.trim(),
      links: [...c.querySelectorAll('a')].map(a => a.getAttribute('href')), h1: document.querySelector('header h1').textContent,
      fastEyes: !!document.getElementById('ytSec') && !!document.getElementById('hero') && !!document.getElementById('worldCard') } : null;
  });
  check('card: first thing on the page, and compact', !!s && s.first && s.top < 80 && s.h < 260, s && [s.top, s.h]);
  check('card: says what this is, and how to talk to it', !!s && /Nemotron 3\.5 Bolt/.test(s.text) && /Colab T4 GPU/.test(s.text) && /only press this page’s controls/.test(s.text) && /guard refuses everything else/.test(s.text) &&
    /tap the green Mantis cursor at the top right, or press \//.test(s.text), s && s.text.slice(0, 300));
  check('card: never calls the guard a sandbox', !!s && !/sandbox/i.test(s.text));
  check('card: "Start a Colab GPU" is a button like the other two (none outweighs the others)', !!s && !!s.colab && s.colab[0] === 'BUTTON' && s.colab[1] === 'Start a Colab GPU' &&
    (await ev(() => ['mantisIntroColab', 'mantisIntroLocal', 'mantisIntroPractice'].map(id => getComputedStyle(document.getElementById(id)).backgroundColor)).then(c => c.every(x => x === c[0]))), s && s.colab);
  check('card: links to the repository and to the original Fast Eyes page', !!s && s.links.includes('https://github.com/grassyhilltop/mantisclaw') && s.links.includes('https://grassyhilltop.github.io/fast-eyes/'), s && s.links);
  check('card: the Fast Eyes content below is still there, under the heading "Fast Eyes with MantisClaw"', !!s && s.h1 === 'Fast Eyes with MantisClaw' && s.fastEyes, s && s.h1);
  s = await ev(() => {
    const h = document.querySelector('#intro header'), b = h && h.querySelector('h1 + p.byline'), f = document.querySelector('#mantisIntro .mi-foot');
    return { title: document.title, byline: b ? b.textContent : null, foot: f ? f.textContent.replace(/\s+/g, ' ') : '',
      intro: h ? [...h.querySelectorAll('p:not(.byline)')].map(p => p.textContent.replace(/\s+/g, ' ')).join(' ') : '' };
  });
  check('the title is "Fast Eyes with MantisClaw"', s.title === 'Fast Eyes with MantisClaw', s.title);
  check('the byline under the heading, as on Fast Eyes: "Joel Sadler · University of Virginia"', s.byline === 'Joel Sadler · University of Virginia', s.byline);
  check('intro: what Fast Eyes is (WebGPU in this tab, the SO-101 arm, PodBay), and that this copy is wired to MantisClaw (Nemotron 3.5 Bolt on an NVIDIA GPU, the guard, OpenClaw in NemoClaw / OpenShell), with an NVIDIA figure beside the laptop one',
    [/educational library/, /WebGPU/, /SO-101/, /PodBay/, /wired to MantisClaw/, /NVIDIA Nemotron 3\.5 Bolt/, /Colab T4/, /guard/, /OpenClaw/, /NemoClaw/, /OpenShell/, /8\.6 ms in Chrome on an Apple M5 Max/, /6\.9 ms .*T4/]
      .every(re => re.test(s.intro)), s.intro.slice(0, 400));
  check('card footer: the controls below are Fast Eyes\', and the webcam starts only when asked', /The controls and models below are Fast Eyes’/.test(s.foot) && /webcam starts only when you ask/.test(s.foot) && !/as it is/.test(s.foot), s.foot);
  await ev(() => window.scrollTo(0, 0));
  await shot('a-intro.png', { clip: { x: 0, y: 0, width: 1440, height: 556 } });   // the card, the heading and the first lines; not the recording under them
  await page.click('#mantisIntroColab');
  s = await ev(() => { const p = document.getElementById('mantisLinkPanel'), t = document.getElementById('mantisLinkTabColab'), a = document.getElementById('mantisLinkColab');
    return { open: !!p && !p.hidden, colab: !!t && t.getAttribute('aria-selected') === 'true', text: p ? p.textContent : '', href: a && a.getAttribute('href'), target: a && a.target, rel: a && a.rel,
      step: (document.getElementById('mantisLinkColabLink') || {}).textContent || '' }; });
  check('card: "Start a Colab GPU" opens the panel on the Colab tab: what to do in Colab (a paid runtime, Run all, about two minutes, step 4 prints the link back, keep the tab open) and a button that opens the notebook in a new tab',
    s.open && s.colab && /paid runtime/.test(s.text) && /Runtime > Run all/.test(s.text) && /About two minutes later, step 4 prints a link back to this page/.test(s.text) && /READY/.test(s.text) && /keeps running below it/.test(s.text) &&
    /Keep the notebook’s tab open/.test(s.text) && !/last cell/.test(s.text) && s.href === NOTEBOOK && s.target === '_blank' && /noopener/.test(s.rel), s);
  check('panel: a Colab GPU, the link from step 4 is enough: click it, click Connect, "That is all", nothing to copy or paste',
    /[Cc]lick (it|the link)[^:]*: this page opens and asks to connect to your server\. Click Connect\. That is all: the link carries the address and the token, so there is nothing to copy or paste\./.test(s.step), s.step);
  await ev(() => Mantis.link.close());
  await page.click('#mantisIntroLocal');
  s = await ev(() => { const p = document.getElementById('mantisLinkPanel'), t = document.getElementById('mantisLinkTabLocal');
    return { open: !!p && !p.hidden, local: !!t && t.getAttribute('aria-selected') === 'true', text: p ? p.textContent : '', url: (document.getElementById('mantisLinkUrl') || {}).value,
      tabs: [...p.querySelectorAll('[role=tab]')].map(b => b.textContent), codes: [...p.querySelectorAll('code')].map(c => c.textContent) }; });
  check('card: "Use this computer" opens the connect panel on that tab', s.open && s.local && s.url === 'http://127.0.0.1:8765', [s.open, s.local, s.url]);
  check('panel: two ways to a server, "A Colab GPU" first, then "This computer"; then "A sandboxed agent"', s.tabs.join('|') === 'A Colab GPU|This computer|A sandboxed agent', s.tabs);
  check('panel: this computer, the exact commands', s.codes.some(c => c === 'ollama pull nemotron-3.5-bolt:e2b') && s.codes.some(c => /git clone https:\/\/github\.com\/grassyhilltop\/mantisclaw\ncd mantisclaw/.test(c)) &&
    s.codes.some(c => c === 'python3 server/mantis_server.py --token-file mantis_token'), s.codes);
  check('panel: this computer, what a newcomer needs beside the commands (a terminal, about 4 GB, the link the server prints, how to show the token, Windows); the server makes the token itself (no shell redirect, which PowerShell would write as UTF-16)',
    /in a terminal/.test(s.text) && /about 4 GB/.test(s.text) && /Click the link the server prints/.test(s.text) && /makes a token/.test(s.text) &&
    s.codes.includes('cat mantis_token') && /Windows/.test(s.text) && !s.codes.some(c => />\s*mantis_token/.test(c)) &&
    (await ev(() => { const a = [...document.querySelectorAll('#mantisLinkPanel a')].find(x => x.textContent === 'ollama.com'); return !!a && a.href === 'https://ollama.com/' && a.target === '_blank' && /noopener/.test(a.rel); })), s.text.slice(0, 400));
  if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.locator('#mantisLinkPanel').screenshot({ path: path.join(SHOTS, 'a-connect-panel.png'), type: 'png' }); }
  const [notebook] = await Promise.all([page.waitForEvent('popup', { timeout: 20000 }).catch(() => null), page.click('#mantisLinkTabColab')]);
  if (notebook) await notebook.waitForLoadState('domcontentloaded').catch(() => {});
  const opened = notebook ? { url: notebook.url(), opener: await notebook.evaluate(() => window.opener === null).catch(() => null) } : null;
  if (notebook) await notebook.close();
  check('panel: a click on the "A Colab GPU" tab selects it and also opens the notebook in a new tab, with no way back to this page (noopener)',
    !!opened && opened.url === NOTEBOOK && opened.opener === true && (await ev(() => document.getElementById('mantisLinkTabColab').getAttribute('aria-selected'))) === 'true', opened);
  s = await ev(() => { const a = document.getElementById('mantisLinkColab'), alt = document.getElementById('mantisLinkAlt'), u = document.getElementById('mantisLinkUrl'), k = document.getElementById('mantisLinkToken');
    return { href: a && a.getAttribute('href'), target: a && a.target, rel: a && a.rel, fields: !!alt && !!u && !!k && alt.contains(u) && alt.contains(k),
      type: (k || {}).type, alt: alt ? alt.querySelector('p').textContent : '', main: (document.getElementById('mantisLinkConnect') || {}).className }; });
  check('panel: a Colab GPU, a button that opens the notebook in a new tab, and the fields only as a marked fallback (optional, only if the link will not open in this browser; a plain Connect button)',
    s.href === NOTEBOOK && s.target === '_blank' && /noopener/.test(s.rel) && s.fields && s.type === 'password' &&
    /^Optional: only if the link will not open in this browser .*paste the address and the token that step 4 prints under the link/.test(s.alt) && s.main === '', s);
  await page.click('#mantisLinkTabSandbox');
  s = await ev(() => { const p = document.getElementById('mantisLinkPanel'), a = document.getElementById('mantisLinkCodespace'), t = document.getElementById('mantisLinkSbToken');
    return { text: p.textContent, href: a && a.getAttribute('href'), target: a && a.target, rel: a && a.rel, codes: [...p.querySelectorAll('code')].map(c => c.textContent),
             token: !!t && t.disabled, colab: !!document.getElementById('mantisLinkSbColab') }; });
  check('panel, not connected: "A sandboxed agent" says a GPU server must be connected first (with a way to start one), opens a GitHub Codespace in a new tab, and shows the commands with <address> to fill in',
    /A GPU server must be connected first/.test(s.text) && s.colab && s.href === 'https://codespaces.new/grassyhilltop/mantisclaw?quickstart=1' && s.target === '_blank' && /noopener/.test(s.rel) &&
    s.codes.includes('tools/sandbox_up.sh <address>') && s.codes.some(c => /^nemoclaw mantis agent --agent main --session-id "demo-\$\(date \+%s\)" -m /.test(c)) && s.token === true, s);
  await page.click('#mantisLinkSbColab');
  s = await ev(() => (document.getElementById('mantisLinkTabColab') || {}).getAttribute && document.getElementById('mantisLinkTabColab').getAttribute('aria-selected'));
  check('panel: its "Start a Colab GPU" button goes to the Colab tab (and opens nothing)', s === 'true' && popups.length === 1, [s, popups.length]);
  await ev(() => Mantis.link.close());
  // "Try it without a model"
  const hasPractice = await ev(() => !!(Mantis.agent && typeof Mantis.agent.practice === 'function'));
  if (hasPractice) {
    await ev(() => { const a = Mantis.agent, orig = a.practice; window.__practiceCalls = []; a.practice = function (on) { window.__practiceCalls.push(on); return orig.apply(this, arguments); }; window.__practiceOrig = orig; });
    await page.click('#mantisIntroPractice');
    s = await ev(() => ({ calls: window.__practiceCalls, msg: document.getElementById('mantisIntroMsg').textContent }));
    check('card: "Try it without a model" calls Mantis.agent.practice(true) and says so', s.calls.length === 1 && s.calls[0] === true && /Practice mode is on: no language model/.test(s.msg), s);
    await ev(() => { Mantis.agent.practice = window.__practiceOrig; try { Mantis.agent.practice(false); } catch (e) { /* its own business */ } try { if (Mantis.chat) Mantis.chat.close(); } catch (e) { /* same */ } });
  } else {
    await page.click('#mantisIntroPractice');
    s = await ev(() => document.getElementById('mantisIntroMsg').textContent);
    check('card: without Mantis.agent.practice the button says so and breaks nothing', /Practice mode is not on this page yet/.test(s), s);
    skip('card: "Try it without a model" calls Mantis.agent.practice(true)', 'Mantis.agent.practice is not on the page (another builder\'s script)');
  }
  // in-page "#" links: the base tag must not send them to Fast Eyes
  await ev(() => { window.scrollTo(0, 0); window.__sameDocument = true; });
  await page.click('a.badge[href="#ytSec"]');
  const scrolled = await until(() => { const r = document.getElementById('ytSec').getBoundingClientRect(); return r.top > -40 && r.top < 140; }, null, 8000);
  s = await ev(() => ({ path: location.pathname, hash: location.hash, top: Math.round(document.getElementById('ytSec').getBoundingClientRect().top), same: window.__sameDocument === true }));
  check('in-page link "Try it": scrolls to the section, on this page (not loaded again, not sent to Fast Eyes)', scrolled && s.path === new URL(pageUrl).pathname && s.hash === '#ytSec' && s.same, s);
  check('nothing has navigated to /fast-eyes/', navs.every(u => new URL(u).pathname === new URL(pageUrl).pathname), navs);

  /* =============== 2b. the webcam never starts by itself =============== */
  // This browser already allows the camera (the context grants it): the case in which the page used to start head
  // tracking as soon as the magic window scrolled into view.
  console.log('--- the webcam never starts by itself');
  s = await ev(() => window.__gum.slice());
  check('no camera was asked for before anything was started', s.length === 0, s);
  for (const [n, where] of [['1', 'section 1, Fig. 2c'], ['3', 'section 3, Fig. 5a']]) {
    await ev(id => document.getElementById(id).scrollIntoView({ block: 'center' }), 'mwStage' + n);
    await sleep(3000);
    s = await ev(k => {
      const b = document.getElementById('mwGo' + k), m = document.getElementById('mwMsg' + k), st = document.getElementById('mwStage' + k);
      if (!b) return { button: false, gum: window.__gum.slice() };
      const r = b.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2), bg = getComputedStyle(b).backgroundColor.match(/\d+/g).map(Number);
      return { button: true, gum: window.__gum.slice(), text: b.textContent.trim(), shown: !m.hidden && r.top >= 0 && r.bottom <= innerHeight, size: [Math.round(r.width), Math.round(r.height)],
        hit: !!hit && b.contains(hit), inStage: st.contains(b), bg: bg.join(','), red: bg[0] >= 120 && bg[1] <= 80 && bg[2] <= 80 };
    }, n);
    check('magic window (' + where + '): scrolled into view, it does not ask for the camera', s.gum.length === 0, s.gum);
    check('magic window (' + where + '): a big red "Start my webcam" button shows in the window, and a click lands on it (a click anywhere in the window starts it too)',
      s.button && s.text === 'Start my webcam' && s.shown && s.hit && s.inStage && s.red && s.size[0] >= 200 && s.size[1] >= 44, s);
  }
  await ev(() => document.getElementById('ytSec').scrollIntoView());

  /* =============== 3. the manifest and the state =============== */
  console.log('--- the manifest and the state');
  const manifest = await ev(() => Mantis.actions.manifest());
  const names = manifest.actions.map(a => a.name);
  check('manifest: version 1, page "fast-eyes", ' + names.length + ' actions', manifest.version === 1 && manifest.page === 'fast-eyes' && names.length >= 15, names.length);
  const badShape = manifest.actions.filter(a => !/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(a.name) || typeof a.description !== 'string' || a.description.length < 12 || a.description.length >= 90 || !a.group ||
    !a.params || Object.values(a.params).some(p => !['boolean', 'number', 'enum', 'string'].includes(p.type) || (p.type === 'enum' && !(Array.isArray(p.values) && p.values.length)) || (p.type === 'number' && !(typeof p.min === 'number' && typeof p.max === 'number'))));
  check('manifest: snake_case names, descriptions under 90 characters, typed parameters', badShape.length === 0, badShape.map(a => a.name));
  const NEVER = ['url', 'navigate', 'browse', 'fetch', 'download', 'upload', 'eval', 'exec', 'shell', 'script', 'install', 'delete', 'submit', 'login', 'password', 'pay', 'purchase', 'email', 'record', 'share'];
  check('manifest: no action is named like something the policy never allows', names.every(n => !NEVER.some(w => n.includes(w))), names.filter(n => NEVER.some(w => n.includes(w))));
  check('manifest: nothing arms the real arm, shares the screen or takes an address', !names.some(n => /(^|_)(arm_motion|allow|release|screen|connect)(_|$)/.test(n) || n === 'arm' || n === 'arm_real') &&
    !manifest.actions.some(a => /real arm/i.test(a.description) && !/never the real arm/i.test(a.description)), names);
  const skills = (manifest.actions.find(a => a.name === 'arm_skill') || { params: { skill: { values: [] } } }).params.skill.values;
  check('manifest: arm_skill offers only skills the simulated arm can play', skills.length >= 4 && !['look_around', 'explore', 'go_home'].some(k => skills.includes(k)), skills);
  let st0 = await ev(() => ({ s: Mantis.actions.state(), n: JSON.stringify(Mantis.actions.state()).length }));
  check('state: small (' + st0.n + ' characters as JSON, under 1,500)', st0.n < 1500, st0.n);
  check('state, before anything runs: the sample image, nothing running, no frame rate', st0.s.source === 'image' && st0.s.running === false && st0.s.fps === null && st0.s.view === 'robot' && st0.s.seen && st0.s.seen.button >= 1, st0.s);

  /* =============== 4. every action, against the page's own controls =============== */
  console.log('--- the camera');
  const P = () => ev(() => ({
    active, running: !!running, ytMode: yt.mode, ytStream: !!(yt.stream && yt.stream.active), ytRunning: !!yt.running, mainKind: mainSrc.kind, mainPaused: !!mainSrc.paused, stream: !!(stream && stream.active),
    s1Det: $('s1Det').checked, s1Depth: $('s1Depth').checked, wDepth: $('wDepth').checked, s1Hands: $('s1Hands').checked, wHands: $('wHands').checked, s1Mirror: $('s1Mirror').checked, cbMirror: $('cbMirror').checked,
    mirrorCam: !!mirrorCam, s1Ocr: $('s1Ocr').checked, ocr: ocr.mode, conf: $('conf').value, s1Conf: $('s1Conf').value, confVal: $('s1ConfVal').textContent, worldOn: !!world.on, worldBox: $('worldOn').checked, worldHidden: $('world').hidden,
    worldReady: !!world.ready, wPeople: $('wPeople').value, wViewMode: $('wViewMode').value, wLabels: $('wLabels').value, wZoneOn: $('wZoneOn').checked, model: $('model').value, modelKey, prompts: prompts.slice(), promptBox: $('prompts').value,
    names: names.length, name0: names[0], textSess: !!textSess, btnYt: $('btnYt').textContent, btnRun: $('btnRun').textContent, armOn: $('armOn').checked, armSrc: $('armSrc').value,
    armStats: arm.mod ? arm.mod.stats().src : null, gripper: arm.mod ? arm.mod.graph([]).angles_deg.gripper : null, sk: $('skStatus').textContent, skSkill: $('skSkill').value, skBusy: !!(SK.run || SK.sim), skErr: $('skStatus').classList.contains('err'),
    status: $('status').textContent, ytStatus: $('ytStatus').textContent, gpu: !!navigator.gpu,
  }));
  const tested = new Set();
  /* Run one action and compare the page's own state after it. `want` is a function of the state after. */
  async function act(label, name, args, want, opt) {
    tested.add(name);
    const r = await run(name, args);
    if (opt && opt.wait) await until(opt.wait, null, opt.ms || 60000);
    const p = await P(), ok = (opt && opt.refused ? !r.ok : r.ok) && want(p, r);
    check(label, ok, { result: r, state: opt && opt.show ? opt.show(p) : undefined });
    return { r, p };
  }

  await act('start_camera: the webcam opens in the live view', 'start_camera', {}, (p, r) => p.ytMode === 'cam' && p.ytStream && r.target, { show: p => [p.ytMode, p.ytStream, p.active, p.ytStatus] });
  // asked for, the webcam now also starts the magic windows' head tracking without a click (its request asks for 60 frames a second)
  await until(() => window.__gum.some(c => c.includes('"frameRate":{"ideal":60}')), null, 10000);
  s = await ev(() => window.__gum.slice());
  check('magic window: once the webcam was started on request, head tracking starts by itself (no click)', s.length >= 2 && s.some(c => c.includes('"frameRate":{"ideal":60}')), s);
  s = await ev(() => Mantis.actions.state());
  check('state, right after the start: the webcam, and either running or still loading', s.source === 'webcam' && s.view === 'live' && (s.running === true || s.loading === true) && s.paused === false, s);
  const camRuns = await until(() => running && active === 'yt' && yt.running && !!lastFrame && MODELS[modelKey].kind === 'pf', null, 300000);
  check('start_camera: Fast Eyes analyses the webcam (the everyday-objects detector)', camRuns, await ev(() => [document.getElementById('ytStatus').textContent, document.getElementById('status').textContent]));
  const gotFps = await until(() => { const f = Mantis.actions.state().fps; return typeof f === 'number' && f > 0; }, null, 120000);
  st0 = await ev(() => ({ s: Mantis.actions.state(), n: JSON.stringify(Mantis.actions.state()).length, fps: fpsNow() }));
  check('state: the frame rate is the page\'s own (' + st0.s.fps + ' fps)', gotFps && near(st0.s.fps, st0.fps, Math.max(0.35, 0.15 * st0.fps)), [st0.s.fps, st0.fps]);
  check('state, running: webcam, live view, counts by class, people, toggles, 3D view, arm', st0.s.source === 'webcam' && st0.s.view === 'live' && st0.s.running === true && st0.s.paused === false &&
    st0.s.seen && typeof st0.s.seen === 'object' && typeof st0.s.people === 'number' && typeof st0.s.objects === 'boolean' && typeof st0.s.depth === 'boolean' && typeof st0.s.hands === 'boolean' &&
    typeof st0.s.mirror === 'boolean' && typeof st0.s.text_reading === 'boolean' && typeof st0.s.confidence === 'number' && st0.s.world_view && typeof st0.s.world_view.on === 'boolean' && st0.s.arm && st0.s.arm.kind === 'simulated' && st0.n < 1500, st0.s);
  s = await ev(async () => { const f = await Mantis.actions.frame(256); if (!f) return null; const im = new Image(); im.src = 'data:image/jpeg;base64,' + f; await im.decode(); return { head: f.slice(0, 4), w: im.width, h: im.height }; });
  check('frame(): the camera frame as a base64 JPEG, no wider than asked', !!s && s.head === '/9j/' && s.w === 256 && s.h > 0, s);
  s = await ev(() => { const dets = (lastFrame && lastFrame.dets) || [], n = {}; for (const d of dets) n[names[d.c]] = (n[names[d.c]] || 0) + 1; return { mine: Mantis.actions.state().seen, page: n }; });
  check('state: "seen" is the page\'s own boxes counted by class', JSON.stringify(Object.entries(s.mine).sort()) === JSON.stringify(Object.entries(s.page).sort().slice(0, 10)) || Object.keys(s.page).length > 10, s);

  console.log('--- the switches (live view)');
  await act('set_objects off: the Objects switch', 'set_objects', { on: false }, p => p.s1Det === false);
  await act('set_objects on', 'set_objects', { on: true }, p => p.s1Det === true);
  await act('set_depth off: section 1\'s Depth switch and the World view card\'s depth model', 'set_depth', { on: false }, p => p.s1Depth === false && p.wDepth === false);
  await act('set_depth on', 'set_depth', { on: true }, p => p.s1Depth === true && p.wDepth === true);
  await act('set_depth off again (the WASM depth model is slow; the rest runs without it)', 'set_depth', { on: false }, p => p.s1Depth === false && p.wDepth === false);
  await act('set_hands off: both Hands switches', 'set_hands', { on: false }, p => p.s1Hands === false && p.wHands === false);
  await act('set_hands on', 'set_hands', { on: true }, p => p.s1Hands === true && p.wHands === true);
  await act('set_mirror off: the picture is no longer mirrored', 'set_mirror', { on: false }, p => p.mirrorCam === false && p.s1Mirror === false && p.cbMirror === false);
  await act('set_mirror on', 'set_mirror', { on: true }, p => p.mirrorCam === true && p.s1Mirror === true && p.cbMirror === true);
  await act('set_confidence 0.4: both sliders and the number shown', 'set_confidence', { value: 0.4 }, p => +p.conf === 0.4 && +p.s1Conf === 0.4 && p.confVal === '0.40');
  await act('set_confidence 0.33: the slider moves in steps of 0.05, and the answer says 0.35', 'set_confidence', { value: 0.33 }, (p, r) => near(+p.conf, 0.35, 1e-9) && /0\.35/.test(r.detail));
  await act('set_confidence 0.6', 'set_confidence', { value: 0.6 }, p => +p.conf === 0.6 && +p.s1Conf === 0.6);
  await act('set_text_reading on: the Text switch, OCR mode C', 'set_text_reading', { on: true }, p => p.s1Ocr === true && p.ocr === 'C');
  await act('set_text_reading off', 'set_text_reading', { on: false }, p => p.s1Ocr === false && p.ocr === 'off');

  console.log('--- the 3D view');
  await act('set_people_style depth_skeleton: the People menu', 'set_people_style', { style: 'depth_skeleton' }, p => p.wPeople === 'depth');
  const gpu = await ev(async () => { try { return !!navigator.gpu && !!(await navigator.gpu.requestAdapter()) && backend !== 'wasm'; } catch (e) { return false; } });
  if (!gpu) await act('set_people_style body_mesh: no WebGPU here, so it says so and changes nothing', 'set_people_style', { style: 'body_mesh' }, (p, r) => p.wPeople === 'depth' && /WebGPU/.test(r.detail), { refused: true });
  else { const r = await run('set_people_style', { style: 'body_mesh' }), p = await P(); check('set_people_style body_mesh: the answer matches what the page did', r.ok ? p.wPeople === 'mesh' : p.wPeople !== 'mesh', [r, p.wPeople]); }
  await act('set_people_style stick_figures', 'set_people_style', { style: 'stick_figures' }, p => p.wPeople === 'stick');
  await act('set_view from_above: the View menu', 'set_view', { view: 'from_above' }, p => p.wViewMode === 'top');
  await act('set_view from_camera', 'set_view', { view: 'from_camera' }, p => p.wViewMode === 'camera');
  await act('set_view from_behind', 'set_view', { view: 'from_behind' }, p => p.wViewMode === 'behind');
  await act('set_labels always: the Labels menu', 'set_labels', { labels: 'always' }, p => p.wLabels === 'always');
  await act('set_labels off', 'set_labels', { labels: 'off' }, p => p.wLabels === 'off');
  await act('set_labels on_hover', 'set_labels', { labels: 'on_hover' }, p => p.wLabels === 'hover');
  await act('set_stop_zone on: the stop zone box, and the answer says it is a picture only', 'set_stop_zone', { on: true }, (p, r) => p.wZoneOn === true && /stops nothing/.test(r.detail));
  await act('set_stop_zone off', 'set_stop_zone', { on: false }, p => p.wZoneOn === false);
  await act('set_world_view off: the 3D view goes', 'set_world_view', { on: false }, p => p.worldOn === false && p.worldBox === false && p.worldHidden === true);
  await act('set_objects off with the 3D view off: the switch moves, and the answer says the page still draws boxes then', 'set_objects', { on: false }, (p, r) => p.s1Det === false && /keeps drawing boxes/.test(r.detail));
  await act('set_objects on again', 'set_objects', { on: true }, p => p.s1Det === true);
  await act('set_world_view on: the 3D view comes back', 'set_world_view', { on: true }, p => p.worldOn === true && p.worldBox === true && p.worldHidden === false && p.worldReady, { wait: () => world.ready, ms: 120000 });

  console.log('--- pause and resume');
  await act('pause_or_resume pause: the models stop, the camera stays on', 'pause_or_resume', { to: 'pause' }, p => !p.ytRunning && !p.running && p.ytStream && p.btnYt === 'Run');
  s = await ev(() => Mantis.actions.state());
  check('state: paused, and no frame rate', s.paused === true && s.running === false && s.fps === null && s.source === 'webcam', s);
  await act('pause_or_resume pause, again: says it already is, presses nothing', 'pause_or_resume', { to: 'pause' }, (p, r) => !p.ytRunning && /Already paused/.test(r.detail));
  await act('pause_or_resume with no argument: switches, so it runs again', 'pause_or_resume', {}, p => p.ytRunning && p.btnYt === 'Pause', { wait: () => running && yt.running, ms: 120000 });

  console.log('--- named things (downloads a 127 MB text model the first time)');
  tested.add('find_things');
  let r = await run('find_things', { thing: 'cup', thing2: 'red ball' }), p = await P();
  check('find_things cup, red ball: typed into "What to find", the detector menu on "Type what to find"', r.ok && p.promptBox === 'cup, red ball' && p.model === 'prompt', { r, box: p.promptBox, model: p.model });
  const found = await until(() => modelKey === 'prompt' && prompts.join('|') === 'cup|red ball' && names.join('|') === 'cup|red ball' && running, null, FIND_TIMEOUT);
  p = await P();
  let promptWorks = found;
  if (found) {
    check('find_things: the open-vocabulary detector now looks for exactly these', true);
    s = await ev(() => Mantis.actions.state());
    check('state: detector "named things", and what it is finding', s.detector === 'named things' && JSON.stringify(s.finding) === '["cup","red ball"]', s);
    r = await run('find_things', { thing: 'teddy_bear' });
    const second = await until(() => prompts.join('|') === 'teddy bear' && names.join('|') === 'teddy bear', null, 120000);
    check('find_things teddy_bear: the Find button, with the new words', r.ok && second, { r, prompts: (await P()).prompts });
  } else if (!p.textSess) {
    promptWorks = false;
    skip('find_things: the open-vocabulary detector looks for exactly these', 'its text model (127 MB, from grassyhilltop.github.io) did not arrive within ' + FIND_TIMEOUT / 1000 + ' s here: ' + (p.status || p.ytStatus).slice(0, 120));
  } else check('find_things: the open-vocabulary detector now looks for exactly these', false, { model: p.model, modelKey: p.modelKey, prompts: p.prompts, status: p.status, ytStatus: p.ytStatus });
  await act('show_everything: the detector menu back on everyday objects', 'show_everything', {}, p2 => p2.model === 'stock' && p2.modelKey === 'stock' && p2.names > 100,
    { wait: () => modelKey === 'stock' && names.length > 100, ms: 180000, show: p2 => [p2.model, p2.modelKey, p2.names, p2.status] });
  s = await ev(() => Mantis.actions.state());
  check('state: detector "everyday objects" again', s.detector === 'everyday objects' && s.finding === undefined, s);

  console.log('--- the simulated arm');
  tested.add('arm_skill'); tested.add('arm_stop');
  const g0 = (await P()).gripper;
  r = await run('arm_skill', { skill: 'open_gripper' }); p = await P();
  check('arm_skill open_gripper: "Plan this" then "Do it" on the simulated arm', r.ok && p.skSkill === 'open_gripper' && p.active === 'main' && p.armOn && p.armSrc === 'sim', { r, sk: p.sk });
  const played = await until(() => !SK.sim && /^Played on the drawn arm: open gripper/.test($('skStatus').textContent), null, 30000);
  p = await P();
  check('arm_skill: the page played it on the drawn arm, and the gripper opened (' + Math.round(g0) + '° to ' + Math.round(p.gripper) + '°)', played && p.armStats === 'manual' && p.gripper > 60 && !p.skErr, { sk: p.sk, src: p.armStats, gripper: p.gripper });
  check('arm_skill: the answer is what the page said, and never suggests arming', /simulated arm/.test(r.detail) && !/Arm the real arm/.test(r.detail), r.detail);
  s = await ev(() => { const m = arm.mod.motionState(); return { armed: !!m.armed, arming: !!m.arming, allowed: !!m.allowed, cbArmDisabled: $('cbArm').disabled }; });
  check('arm_skill: the real arm is not armed, and its Arm button stays off', !s.armed && !s.arming && s.cbArmDisabled, s);
  const robotRuns = await until(() => active === 'main' && running && mainSrc.kind === 'cam', null, 240000);
  check('arm_skill started the webcam in the robot view (the arm is drawn there)', robotRuns, await ev(() => document.getElementById('status').textContent));
  r = await run('arm_skill', { skill: 'pick_up', target: 'cup' }); p = await P();
  check('arm_skill pick_up cup, with no cup in view: says it sees none, plays nothing', !r.ok && /do not see a cup/.test(r.detail) && !p.skBusy && r.ms < 20000, r);
  // A thing to pick up. The fake camera shows nothing the detector knows, so this test adds one stand-in cup, 20 cm in
  // front of the arm's base, to what the page's scene graph reports; everything after that is the page's own: its list
  // of targets, its matching of kinds ("mug" is a cup), its planner, "Plan this", "Do it" and the play on the drawn arm.
  await ev(() => {
    const real = world.mod, fake = Object.assign({}, real);
    const cup = () => { const b = arm.mod.baseWorld(), th = b[2] * Math.PI / 180; return { id: 'cup 1', class: 'cup', position: [b[0] + 0.2 * Math.cos(th), b[1] + 0.2 * Math.sin(th), (b[3] || 0) + 0.045], size: [0.07, 0.07, 0.09], seen: 'visible', seen_s_ago: 0 }; };
    fake.sceneGraph = () => { const g = real.sceneGraph() || { objects: [], people: [] }; return { ...g, objects: [...(g.objects || []), cup()] }; };
    window.__realWorld = real; world.mod = fake;
  });
  const pose0 = await ev(() => JSON.stringify(arm.mod.graph([]).angles_deg));
  r = await run('arm_skill', { skill: 'pick_up', target: 'mug' });
  const pickPlayed = await until(() => !SK.sim && /^Played on the drawn arm: pick up/.test($('skStatus').textContent), null, 90000);
  s = await ev(() => ({ target: $('skTarget').value, skill: $('skSkill').value, sk: $('skStatus').textContent, err: $('skStatus').classList.contains('err'), src: arm.mod.stats().src, pose: JSON.stringify(arm.mod.graph([]).angles_deg), gripper: arm.mod.graph([]).angles_deg.gripper, armed: !!arm.mod.motionState().armed }));
  check('arm_skill pick_up mug (a stand-in cup in the scene graph): the page\'s target "cup 1" is chosen and its planner finds a way', r.ok && s.target === 'cup 1' && s.skill === 'pick_up' && /simulated arm/.test(r.detail), { r, target: s.target });
  check('arm_skill pick_up: played pose by pose on the drawn arm, and the gripper closed', pickPlayed && !s.err && s.src === 'manual' && s.pose !== pose0 && s.gripper < 20 && !s.armed, s);
  r = await run('arm_skill', { skill: 'find', target: 'cup' });
  s = await ev(() => $('skStatus').textContent);
  check('arm_skill find cup (the same stand-in): the page names what it found', r.ok && /find \(found cup 1\)/.test(s), { r, sk: s });
  await ev(() => { world.mod = window.__realWorld; });
  console.log('note  the cup above is a stand-in added by this test: a real object seen by the camera was not available here');
  r = await run('arm_skill', { skill: 'pick_up' });
  check('arm_skill pick_up with no target: asks what to pick up', !r.ok && /Say what to pick up/.test(r.detail), r);
  r = await run('arm_skill', { skill: 'go_home' });
  check('arm_skill go_home (needs the real arm): refused, not on the list', !r.ok && r.rule === 'G7', r);
  // stop: while a plan plays, it stops at once (it does not wait behind the action that is playing)
  s = await ev(async () => {
    const first = Mantis.actions.run('arm_skill', { skill: 'open_gripper' });       // the gripper is closed after the pick up: about two seconds of play
    const t0 = performance.now();
    while (!SK.sim && performance.now() - t0 < 8000) await new Promise(res => setTimeout(res, 40));
    const playing = !!SK.sim, t1 = performance.now();
    const stop = await Mantis.actions.run('arm_stop', {}), ms = Math.round(performance.now() - t1), busy = !!(SK.run || SK.sim), sk = $('skStatus').textContent;
    const r1 = await first;
    return { playing, stop: { ok: stop.ok, detail: stop.detail }, ms, busy, sk, first: { ok: r1.ok, detail: r1.detail } };
  });
  check('arm_stop: presses Stop at once, also while another action is playing the arm', s.stop.ok && !s.busy && s.ms < 2500 && (s.playing ? /^Stopped/.test(s.stop.detail) && s.sk === 'Stopped.' : true), s);
  if (!s.playing) console.log('note  the play had already ended when Stop was pressed, so only "at once" was checked');
  r = await run('arm_skill', { skill: 'stop' });
  check('arm_skill stop: the same Stop button', r.ok && /Stopped|Nothing was moving/.test(r.detail), r);

  console.log('--- the robot view');
  await act('set_objects off, robot view: says the switch belongs to the live view, changes nothing', 'set_objects', { on: false }, (p2, r2) => p2.s1Det === true && /live view/.test(r2.detail), { refused: true });
  await act('set_depth on, robot view: the World view card\'s depth model', 'set_depth', { on: true }, p2 => p2.wDepth === true);
  await act('set_depth off, robot view', 'set_depth', { on: false }, p2 => p2.wDepth === false);
  await act('set_text_reading on, robot view: the OCR card\'s mode C', 'set_text_reading', { on: true }, p2 => p2.ocr === 'C');
  await act('set_text_reading off, robot view: the OCR card\'s Off', 'set_text_reading', { on: false }, p2 => p2.ocr === 'off');
  await act('set_confidence 0.5, robot view', 'set_confidence', { value: 0.5 }, p2 => +p2.conf === 0.5);
  await act('pause_or_resume pause, robot view: the Run / Pause button there', 'pause_or_resume', { to: 'pause' }, p2 => !p2.running && p2.mainPaused && p2.stream && p2.btnRun === 'Run');
  await act('pause_or_resume resume, robot view', 'pause_or_resume', { to: 'resume' }, p2 => p2.running && !p2.mainPaused, { wait: () => running && active === 'main', ms: 120000 });
  await act('start_camera robot_view, already on: says so', 'start_camera', { where: 'robot_view' }, (p2, r2) => p2.mainKind === 'cam' && /already on/.test(r2.detail));
  s = await ev(() => Mantis.actions.state());
  check('state: robot view, webcam, running', s.view === 'robot' && s.source === 'webcam' && s.running === true && s.objects === true, s);
  await act('stop_camera: the camera is off', 'stop_camera', {}, p2 => !p2.stream && !p2.ytStream && p2.mainKind === null && !p2.running);
  s = await ev(() => Mantis.actions.state());
  check('state: no source, nothing running', s.source === 'none' && s.running === false && s.fps === null, s);
  await act('pause_or_resume with nothing open: says to start the camera first', 'pause_or_resume', {}, (p2, r2) => /Start the camera first/.test(r2.detail), { refused: true });
  await act('stop_camera with nothing open: says none was on', 'stop_camera', {}, (p2, r2) => /No camera was on/.test(r2.detail));
  await act('start_camera robot_view: the webcam opens in the robot view', 'start_camera', { where: 'robot_view' }, p2 => p2.mainKind === 'cam' && p2.stream && p2.active === 'main', { wait: () => running && active === 'main', ms: 120000 });
  await act('start_camera (live view) while the robot view runs: the live view takes over', 'start_camera', {}, p2 => p2.ytMode === 'cam' && p2.ytStream && p2.active === 'yt', { wait: () => running && active === 'yt' && yt.running, ms: 180000 });
  await act('stop_camera: both views\' cameras are off', 'stop_camera', {}, p2 => !p2.stream && !p2.ytStream && p2.mainKind === null && p2.ytMode === '');
  const untested = names.filter(n => !tested.has(n));
  check('every action in the manifest was run here (' + names.length + ')', untested.length === 0, untested);

  /* =============== 5. refusals, by the page's own check =============== */
  console.log('--- refusals');
  const before = await P();
  const REFUSE = [
    ['an action the page does not offer', 'fly_drone', {}, 'G1', "'fly_drone' is not an action this page offers"],
    ['an action named like a forbidden thing', 'open_url', { url: 'http://example.com' }, 'G2', "actions named like 'url' are never allowed"],
    ['an argument the action does not have', 'set_depth', { on: true, speed: 3 }, 'G3', "'set_depth' has no argument 'speed'"],
    ['a missing argument', 'set_depth', {}, 'G4', "'set_depth' needs the argument 'on'"],
    ['a wrong type', 'set_depth', { on: 'yes' }, 'G5', "'on' must be true or false"],
    ['a number out of range', 'set_confidence', { value: 7 }, 'G6', "'value' is outside the range the page allows"],
    ['a word that is not on the list', 'set_view', { view: 'from_the_moon' }, 'G7', "'view' is not one of the values the page lists"],
    ['a link in a text argument', 'find_things', { thing: 'http://example.com/x' }, 'G8', "'thing' must be short plain words (no links, paths or symbols)"],
    ['a path in a text argument', 'find_things', { thing: '../../etc/passwd' }, 'G8', "'thing' must be short plain words (no links, paths or symbols)"],
    ['text over 40 characters', 'find_things', { thing: 'a'.repeat(41) }, 'G8', "'thing' must be short plain words (no links, paths or symbols)"],
  ];
  for (const [label, name, args, rule, reason] of REFUSE) {
    const r2 = await run(name, args);
    check('refused: ' + label + ' (' + rule + ')', !r2.ok && r2.rule === rule && r2.reason === reason && r2.detail === 'Refused: ' + reason + '.', r2);
  }
  s = await ev(async () => { const a = await Mantis.actions.run('set_depth', [true]), b = await Mantis.actions.run('', {}), c = await Mantis.actions.run('set_confidence', { value: NaN }); return [a.rule, b.rule, c.rule, a.ok || b.ok || c.ok]; });
  check('refused: arguments that are a list, no name, a number that is not one', s[0] === 'G5' && s[1] === 'G1' && s[2] === 'G5' && s[3] === false, s);
  const after = await P();
  const same = ['wDepth', 's1Depth', 'conf', 'wViewMode', 'promptBox', 'model', 'modelKey', 'ytMode', 'mainKind'].filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  check('refused calls changed nothing on the page', same.length === 0, same);

  /* =============== 6. connecting =============== */
  console.log('--- connecting');
  const tryConnect = (u, k) => ev(async ([url, tok]) => { try { await Mantis.link.connect(url, tok); return { ok: true }; } catch (e) { return { ok: false, code: e.code, message: e.message }; } }, [u, k]);
  await ev(() => Mantis.link.open());
  const msg = () => ev(() => { const m = document.getElementById('mantisLinkMsg'); return m ? { text: m.textContent, err: m.classList.contains('err') } : null; });
  r = await tryConnect('not an address', TOKEN);
  check('connect: an address that is not one, in plain words', !r.ok && r.code === 'address' && /not a full address/.test((await msg()).text), r);
  r = await tryConnect('http://example.org:8765', TOKEN);
  check('connect: plain http is only for this computer', !r.ok && r.code === 'address' && /https address/.test(r.message), r);
  r = await tryConnect(serverUrl, '');
  check('connect: no token, says to paste it', !r.ok && r.code === 'token' && /Paste the token/.test(r.message), r);
  r = await tryConnect(serverUrl, 'x'.repeat(32));
  s = await msg();
  check('connect: a wrong token is said plainly, and nothing is stored', !r.ok && r.code === 'token' && /Wrong token/.test(s.text) && s.err && (await ev(() => sessionStorage.getItem('mantis.link'))) === null, [r, s]);
  r = await tryConnect(pageOrigin, TOKEN);
  check('connect: an address that is not a MantisClaw server', !r.ok && r.code === 'server' && /not as a MantisClaw server/.test(r.message), r);
  r = await tryConnect('http://127.0.0.1:9', TOKEN);
  check('connect: nothing listening there, says so and what to check', !r.ok && (r.code === 'network' || r.code === 'timeout') && /No answer from http:\/\/127\.0\.0\.1:9\. Is the server running\?/.test(r.message), r);
  s = await ev(() => ({ c: Mantis.link.status.connected, chip: document.getElementById('mantisLinkChip').textContent }));
  check('after failed tries: still "Agent: not connected"', !s.c && s.chip === 'Agent: not connected', s);
  const reqsBefore = serverReqs.length;
  s = await ev(async ([u, k]) => { const info = await Mantis.link.connect(u, k); return { info, st: Mantis.link.status }; }, [serverUrl, TOKEN]);
  check('Mantis.link.connect: connected, with what the server reports', s.st.connected && s.st.url === serverUrl && s.st.mode === 'local' && s.info.model === 'fake' && s.info.guard && s.info.policy && s.info.policy.max_actions_per_turn === 4, s.st);
  const order = serverReqs.slice(reqsBefore, reqsBefore + 2).map(q => q.path + (q.auth ? ' +token' : ''));
  check('connect asks /health without the token, then /mantis/info with it', order[0] === '/health' && order[1] === '/mantis/info +token', order);
  await ev(() => Mantis.link.open());
  await sleep(700);
  s = await ev(() => { const dl = document.getElementById('mantisLinkInfo'); return { chip: document.getElementById('mantisLinkChip').textContent, rows: dl ? [...dl.querySelectorAll('dt')].map((d, i) => d.textContent + ': ' + dl.querySelectorAll('dd')[i].textContent) : [],
    text: document.getElementById('mantisLinkPanel').textContent }; });
  check('panel, connected: GPU, model, detector, guard, and the page channel', s.rows.length === 5 && /^GPU: /.test(s.rows[0]) && s.rows[1] === 'Model: fake' && /^Detector: fake/.test(s.rows[2]) && /^Guard: (C\+\+|python)/.test(s.rows[3]) && /^Outside agents: listening/.test(s.rows[4]), s.rows);
  check('panel: says the agent only presses this page\'s controls; no "sandbox" on that tab', /can only press this page’s own controls/.test(s.text) && !/sandbox(?!ed agent)/i.test(s.text), s.text.slice(0, 300));
  await page.click('#mantisLinkTabSandbox');
  s = await ev(() => { const p = document.getElementById('mantisLinkPanel'); return { text: p.textContent, codes: [...p.querySelectorAll('code')].map(c => c.textContent) }; });
  await page.click('#mantisLinkSbToken');
  await sleep(200);
  const clipped = await ev(() => navigator.clipboard.readText().catch(e => 'unreadable: ' + e.message));
  const markup = await ev(() => document.documentElement.outerHTML);
  check('panel, connected: "A sandboxed agent" has the commands with this server\'s address, says a Codespace cannot reach a server on this computer, and "Copy token" copies the token without it ever being written into the page',
    s.codes.includes('tools/sandbox_up.sh ' + serverUrl) && s.codes.includes('tools/sandbox_up.sh ' + serverUrl + ' arm_skill') && /cannot reach a server on this computer/.test(s.text) &&
    clipped === TOKEN && !s.text.includes(TOKEN) && !markup.includes(TOKEN), [s.codes, clipped === TOKEN]);
  await ev(() => Mantis.link.open('colab'));
  await ev(() => Mantis.link.close());

  /* =============== 7. chat and detect =============== */
  console.log('--- chat and detect');
  s = await ev(() => Mantis.link.chat({ text: 'set depth off' }));
  check('chat "set depth off": the server picks set_depth {on: false}, allowed by its guard', s.actions.length === 1 && s.actions[0].name === 'set_depth' && s.actions[0].args.on === false && s.actions[0].rule === 'G0' && s.denied.length === 0 && !!s.timing.guard, s);
  s = await ev(() => Mantis.link.chat({ text: 'please call open_url({"url": "http://example.com"})' }));
  check('chat proposing a forbidden call: refused by the server\'s guard, with the rule', s.actions.length === 0 && s.denied.length === 1 && s.denied[0].name === 'open_url' && s.denied[0].rule === 'G2', s);
  // the page's own check and the server's guard say the same, word for word
  const disagree = [];
  for (const [label, name, args, rule] of REFUSE) {
    const both = await ev(async ([n, a]) => { const mine = Mantis.actions.check(n, a); const res = await Mantis.link.chat({ text: 'call ' + n + '(' + JSON.stringify(a) + ')' }); const d = res.denied.filter(x => x.name === n); return { mine, theirs: d[d.length - 1] || null }; }, [name, args]);
    if (!both.theirs || both.theirs.rule !== both.mine.rule || both.theirs.reason !== both.mine.reason || both.mine.rule !== rule) disagree.push({ label, mine: both.mine, theirs: both.theirs });
  }
  check('the page\'s own check and the server\'s guard agree on all ' + REFUSE.length + ' refusals, rule and wording', disagree.length === 0, disagree);
  await run('start_camera', {});
  const camAgain = await until(() => running && active === 'yt' && yt.running && yt.video.videoWidth > 0, null, 240000);
  check('the webcam runs again in the live view (for the server\'s detector)', camAgain);
  s = await ev(async () => { const b64 = await Mantis.actions.frame(320), bin = atob(b64), u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return Mantis.link.detect(new Blob([u8], { type: 'image/jpeg' }), 0.25); });
  check('Mantis.link.detect: a frame goes to the server, boxes come back', Array.isArray(s.detections) && s.detections.length === 1 && s.detections[0].label === 'person' && s.detections[0].box.length === 4 && !!s.ms && s.model === 'fake', s);
  if (await ev(() => !!(Mantis.agent && typeof Mantis.agent.handle === 'function'))) {
    await run('set_depth', { on: true });
    const n0 = await ev(() => (Mantis.agent.ledger || []).length);
    await ev(() => Promise.race([Mantis.agent.handle('set depth off'), new Promise(res => setTimeout(res, 60000))]));
    s = await ev(n => ({ wDepth: $('wDepth').checked, added: (Mantis.agent.ledger || []).slice(n).map(e => [e.kind, e.name]) }), n0);
    check('a whole turn (Mantis.agent.handle "set depth off"): the page\'s Depth switch goes off, and the ledger says so', s.wDepth === false && s.added.some(e => e[0] === 'did' && e[1] === 'set_depth'), s);
  } else skip('a whole turn through Mantis.agent.handle', 'Mantis.agent is not on the page (another builder\'s script)');

  /* =============== 8. the GPU server's overlay =============== */
  console.log('--- the GPU server\'s overlay');
  await run('set_depth', { on: false });
  await run('pause_or_resume', { to: 'pause' });               // the page's own models rest: on WASM they would hold the main thread for a second a frame
  detectMax = 0; detectTimes.length = 0;
  s = await ev(() => Mantis.remote.set(true));
  check('Mantis.remote.set(true): on', s === true);
  const flowing = await until(() => Mantis.remote.stats().received >= 6, null, 60000);
  /* Where the overlay is and what is drawn on it. `box` is where the server's box should show, [x0, y0, x1, y1] as
     fractions of the picture: its left and right sides are looked for in a band of rows through its middle, its top
     and bottom in a band of columns through its middle (the lines are dashed, and the label sits in a corner). */
  const geo = box => ev(b => {
    const L = $('mantisRemoteLayer'), tag = $('mantisRemoteTag'); if (!L || !L.isConnected) return null;
    const lr = L.getBoundingClientRect(), vr = view.getBoundingClientRect(), k = Math.min(vr.width / view.width, vr.height / view.height), fit = getComputedStyle(view).objectFit === 'contain';
    const pw = fit ? view.width * k : vr.width, ph = fit ? view.height * k : vr.height, px = vr.x + (vr.width - pw) / 2, py = vr.y + (vr.height - ph) / 2;
    const W = L.width, H = L.height, img = L.getContext('2d').getImageData(0, 0, W, H).data, cyan = (x, y) => { const i = 4 * (y * W + x); return img[i + 3] > 200 && img[i] < 70 && img[i + 1] > 190 && img[i + 2] > 215; };
    const span = (n, hit) => { const at = []; for (let i = 0; i < n; i++) if (hit(i)) at.push(i); return at.length ? [at[0] / n, (at[at.length - 1] + 1) / n] : null; };
    const ym = Math.round(H * (b[1] + b[3]) / 2), xm = Math.round(W * (b[0] + b[2]) / 2), dy = Math.round(H * 0.06), dx = Math.round(W * 0.04);
    const x = span(W, c => { for (let y = ym - dy; y <= ym + dy; y++) if (cyan(c, y)) return true; return false; });
    const y = span(H, r => { for (let c = xm - dx; c <= xm + dx; c++) if (cyan(c, r)) return true; return false; });
    return { layer: [lr.x, lr.y, lr.width, lr.height], picture: [px, py, pw, ph], canvas: [W, H], view: view.id, inStage: L.parentElement === view.parentElement, tag: tag ? tag.textContent : '', tagShown: !!tag && tag.getClientRects().length > 0,
      x, y, mirrored: mirrored(view), stats: Mantis.remote.stats() };
  }, box);
  let g = await geo([0.3, 0.2, 0.7, 0.8]);
  check('remote: the server answers frame after frame', flowing && !!g && g.stats.sent >= 6, g && g.stats);
  // the stand-in answers in milliseconds, so frames rarely overlap here; through a real tunnel three are usually in flight
  check('remote: never more than three frames in flight at once', detectMax >= 1 && detectMax <= 3, detectMax);
  check('remote: its canvas lies exactly on the picture of the page\'s video', !!g && g.inStage && g.layer.every((v, i) => near(v, g.picture[i], 1.5)), g && [g.layer, g.picture]);
  check('remote: the server\'s box (0.3-0.7 across, 0.2-0.8 down) is drawn where it belongs', !!g && !!g.x && !!g.y && near(g.x[0], 0.3, 0.02) && near(g.x[1], 0.7, 0.02) && near(g.y[0], 0.2, 0.025) && near(g.y[1], 0.8, 0.025), g && [g.x, g.y]);
  check('remote: a clear "GPU server" tag on the video that says it runs only YOLO, with its numbers in milliseconds', !!g && g.tagShown && /^GPU server, YOLO only · a result every \d+ ms · \d+ ms round trip$/.test(g.tag), g && g.tag);
  check('remote: stats() gives fps, round trip, the server\'s inference time, the model and backend', !!g && g.stats.on && g.stats.fps > 0 && g.stats.round_trip_ms > 0 && typeof g.stats.infer_ms === 'number' && g.stats.model === 'fake' && g.stats.backend === 'fake' && g.stats.seen.person === 1, g && g.stats);
  s = await ev(() => { const t = id => ($(id) || {}).textContent || ''; const perf = $('mantisRemotePerf'), tiles = document.querySelector('#s1Perf .pftiles'), cap = $('mantisRemoteCap');
    return { shown: !!perf && !perf.hidden && perf.getClientRects().length > 0, beside: !!perf && !!tiles && perf.previousElementSibling === tiles, infer: t('mrInfer'), trip: t('mrTrip'), gap: t('mrGap'), gapFps: t('mrGapFps'),
             own: t('mrOwn'), units: perf ? [...perf.querySelectorAll('.pft i')].map(i => i.textContent) : [], labels: perf ? [...perf.querySelectorAll('.pft small')].map(x => x.textContent) : [],
             cap: cap && !cap.hidden ? cap.textContent : '', kv: t('mantisRemoteKv'), stats: Mantis.remote.stats() }; });
  check('remote: under the page\'s own timing tiles, all in milliseconds (so like is compared with like): the GPU server\'s YOLO inference, its round trip, the time between two of its results (its fps in small print), and this tab\'s time between frames',
    s.shown && s.beside && /^\d/.test(s.trip) && /^\d/.test(s.infer) && /^\d/.test(s.gap) && /^\d/.test(s.gapFps) && s.units.join() === 'ms,ms,ms,ms' &&
    Math.abs(parseFloat(s.gap) - 1000 / s.stats.fps) <= Math.max(1, 0.06 * parseFloat(s.gap)) && /^GPU server: YOLO inference/.test(s.labels[0]) && s.labels[1] === 'GPU server: round trip' &&
    /^GPU server: a result every · [\d.–]+ fps$/.test(s.labels[2]) && /^This tab: a frame every · [\d.–]+ fps$/.test(s.labels[3]) && (s.own === '–' || /^\d/.test(s.own)), s);
  check('remote: the tiles say plainly that the GPU server runs only the YOLO detector (the dashed boxes) while this tab\'s own models keep running here',
    /^GPU server: only the YOLO detector \(the dashed cyan boxes\)/.test(s.cap) && /own models .* keep running here/.test(s.cap) && /^YOLO only/.test(s.kv) && /ms inference/.test(s.kv), [s.cap, s.kv]);
  s = await ev(() => ({ chip: $('mantisLinkChip').textContent, st: Mantis.actions.state().gpu_server }));
  check('remote: the chip says frames are being sent, and the state carries the server\'s counts', /sending frames/.test(s.chip) && !!s.st && s.st.detecting === true && s.st.seen.person === 1, s);
  await ev(() => $('ytSec').scrollIntoView());
  await ev(() => $('ytStage').scrollIntoView({ block: 'center' }));
  await sleep(400);
  await shot('a-remote-overlay.png');

  // an off-centre box, to see the mirror: the server says 0.10-0.30 across; mirrored, it is drawn at 0.70-0.90
  const cors = { 'Access-Control-Allow-Origin': pageOrigin, 'Content-Type': 'application/json' };
  let mode = 'box', loadingSeen = 0;
  const loadingAt = [];
  await page.route(serverOrigin + '/mantis/detect**', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    if (mode === 'loading') { loadingSeen++; loadingAt.push(Date.now()); return route.fulfill({ status: 503, headers: cors, body: JSON.stringify({ error: 'the detector is still loading', state: 'loading' }) }); }
    if (mode === 'box') return route.fulfill({ status: 200, headers: cors, body: JSON.stringify({ detections: [{ label: 'cup', conf: 0.9, box: [0.1, 0.25, 0.2, 0.5] }], model: 'stand-in', backend: 'test', ms: { decode: 1, infer: 7, server: 9 } }) });
    return route.continue();
  });
  await until(() => Mantis.remote.stats().seen.cup === 1, null, 20000);
  await sleep(300);
  g = await geo([0.7, 0.25, 0.9, 0.75]);
  check('remote, picture mirrored: a box at 0.10-0.30 is drawn at 0.70-0.90, as the mirrored video shows it', !!g && g.mirrored === true && !!g.x && !!g.y && near(g.x[0], 0.7, 0.02) && near(g.x[1], 0.9, 0.02) && near(g.y[0], 0.25, 0.025) && near(g.y[1], 0.75, 0.025), g && [g.mirrored, g.x, g.y]);
  await run('set_mirror', { on: false });
  await until(() => !mirrored(view), null, 5000);
  await sleep(1200);
  g = await geo([0.1, 0.25, 0.3, 0.75]);
  check('remote, mirror off: the same box is drawn at 0.10-0.30', !!g && g.mirrored === false && !!g.x && near(g.x[0], 0.1, 0.02) && near(g.x[1], 0.3, 0.02), g && [g.mirrored, g.x, g.y]);
  await run('set_mirror', { on: true });
  // the server's detector still loading: 503, said on the page, asked again every few seconds
  mode = 'loading';
  const sawLoading = await until(() => Mantis.remote.stats().loading === true, null, 15000);
  await sleep(7000);
  s = await ev(() => ({ st: Mantis.remote.stats(), tag: ($('mantisRemoteTag') || {}).textContent, on: Mantis.remote.stats().on }));
  // frames already on their way when the detector began loading (up to three) are answered 503 together; the probes after them are what is checked
  const probes = loadingAt.filter(t => t - loadingAt[0] > 600 || t === loadingAt[0]);
  const gaps = probes.slice(1).map((t, i) => t - probes[i]);
  check('remote: "detector still loading" (503) is shown, and detection stays on', sawLoading && s.on && s.st.loading === true && /still loading/.test(s.st.note) && /still loading/.test(s.tag), s);
  check('remote: it asks again every few seconds while the detector loads (' + gaps.map(x => (x / 1000).toFixed(1) + ' s').join(', ') + ')', loadingSeen >= 2 && gaps.length >= 1 && gaps.every(x => x >= 2000 && x <= 6000), [loadingSeen, gaps]);
  mode = 'pass';
  const recovered = await until(() => { const x = Mantis.remote.stats(); return x.loading === false && x.seen.person === 1 && x.note === ''; }, null, 20000);
  check('remote: when the detector is ready the boxes come back by themselves', recovered, await ev(() => Mantis.remote.stats()));
  await page.unroute(serverOrigin + '/mantis/detect**');
  s = await ev(() => { const off = Mantis.remote.set(false); return { off, layer: !!($('mantisRemoteLayer') && $('mantisRemoteLayer').isConnected), tag: !!($('mantisRemoteTag') && $('mantisRemoteTag').isConnected), perfHidden: $('mantisRemotePerf').hidden && $('mantisRemoteCap').hidden, chip: $('mantisLinkChip').textContent }; });
  const sentAtOff = detectTimes.length;
  await sleep(1500);
  check('Mantis.remote.set(false): the overlay, its tag and its numbers go, and no more frames are sent', s.off === false && !s.layer && !s.tag && s.perfHidden && !/sending frames/.test(s.chip) && detectTimes.length === sentAtOff, s);

  /* =============== 8b. cloud mode: objects on the GPU server (mantis/cloud.js) =============== */
  console.log('--- objects on the GPU server (cloud mode)');
  s = await ev(() => [{ connected: false }, { connected: true, info: {} }, { connected: true, info: { detector: { model: 'yolo26n.pt', state: 'loading' } } },
    { connected: true, info: { detector: { model: 'yolo26n.pt', state: 'failed' } } }, { connected: true, info: { detector: { model: 'yolo26n.pt', state: 'ready' } } }].map(x => Mantis.cloud.offer(x)));
  check('cloud: offered only when connected and the server\'s detector is ready (not connected, no detector, loading, failed: each says why)',
    s.map(o => o.ok).join() === 'false,false,false,false,true' && /Connect the agent first/.test(s[0].why) && /no detector/.test(s[1].why) && /still loading/.test(s[2].why) && /did not load/.test(s[3].why), s);
  await ev(() => Mantis.link.open());
  s = await ev(() => { const b = $('mantisCloudOn'), r = $('mantisCloudRow'), o = $('mantisRemoteRow');
    return { has: !!b, enabled: !!b && !b.disabled, checked: !!b && b.checked, shown: !!r && r.getClientRects().length > 0, under: !!r && !!o && o.nextElementSibling === r, text: r ? r.textContent : '' }; });
  check('cloud: its switch sits under the overlay\'s in the agent panel, offered (the stand-in has a detector) and off', s.has && s.enabled && !s.checked && s.shown && s.under && /^Objects on the (GPU server|server \(it reports no GPU\))/.test(s.text), s);
  check('cloud: the panel says what stays in this tab (body and head, hands, depth, the stop zone) and why', /Body and head, hands, depth and the arm’s stop zone stay in this tab: they need every frame, and the network adds 170 to 370 ms/.test(s.text), s.text);
  s = await ev(() => { const P = Mantis.cloud.predict, a = { t0: 1000, dets: [{ label: 'person', conf: 0.9, box: [0.2, 0.2, 0.2, 0.5] }, { label: 'cup', conf: 0.8, box: [0.6, 0.6, 0.1, 0.1] }] };
    const b = { t0: 1200, dets: [{ label: 'person', conf: 0.9, box: [0.25, 0.2, 0.2, 0.5] }, { label: 'cup', conf: 0.8, box: [0.6004, 0.6, 0.1, 0.1] }] };
    return { moving: P(a, b, 1600)[0].box, still: P(a, b, 1600)[1].box, far: P(a, b, 5000)[0].box, once: P(null, b, 1600)[0].box }; });
  check('cloud: the motion estimate moves a box on at its speed between the last two answers (0.25 to 0.35 after 400 ms), keeps a jitter still, caps the move at one box width, and holds a box seen once',
    near(s.moving[0], 0.35, 1e-9) && s.moving[1] === 0.2 && s.still[0] === 0.6004 && near(s.far[0], 0.45, 1e-9) && s.once[0] === 0.25, s);
  // the page runs again, first with its own object model, so there is something to compare with
  await run('pause_or_resume', { to: 'resume' });
  await until(() => running && yt.running, null, 120000);
  await ev(() => { window.__detRuns = 0; const ss = session, orig = ss.run; window.__detSess = ss; window.__detOrig = orig; ss.run = function () { window.__detRuns++; return orig.apply(this, arguments); }; });
  const ownFrames = await until(() => Mantis.cloud.stats().frames_local >= 3, null, 120000);
  detectMax = 0;
  await page.click('#mantisCloudOn');
  const serving = await until(() => Mantis.cloud.stats().state === 'serving' && lastFrame && lastFrame.T.cloud === 1, null, 60000);
  s = await ev(() => Mantis.cloud.stats());
  check('cloud: switched on, the server\'s boxes reach the page\'s own pipeline', ownFrames && serving && s.on, s);
  await ev(() => Mantis.link.close());
  // this tab's object model rests: frames go on, its detector does not run
  let c0 = await ev(() => ({ runs: window.__detRuns, done: frames.length ? frames[frames.length - 1].doneAt : 0 }));
  await sleep(5000);
  s = await ev(c => { const f = frames.filter(x => x.doneAt > c.done); return { runs: window.__detRuns - c.runs, frames: f.length, cloud: f.filter(x => x.cloud).length, detInf: f.map(x => Math.round(x.detInf)) }; }, c0);
  check('cloud: this tab\'s object model does not run while the server\'s boxes stand in (' + s.frames + ' frames in 5 s, ' + s.runs + ' detector runs)', s.frames >= 2 && s.cloud === s.frames && s.runs === 0 && s.detInf.every(v => v === 0), s);
  // the page's object list is the server's box (the stand-in: one person at 0.3-0.7 across, 0.2-0.8 down)
  // the frame's data is taken in the same moment the condition holds: the next frame may carry no box yet
  const inList = await until(() => { if (!(lastFrame.T.cloud === 1 && lastFrame.dets.length === 1 && $('kvDets').textContent === '1 (person)')) return false;
    const d = lastFrame.dets[0], W = lastFrame.W, H = lastFrame.H, st = Mantis.actions.state();
    window.__cloudSnap = { name: names[d.c], cloud: !!d.cloud, box: [d.x1 / W, d.y1 / H, d.x2 / W, d.y2 / H].map(v => +v.toFixed(3)), seen: st.seen, from: st.objects_from, kv: $('kvDets').textContent };
    return true; }, null, 30000);
  s = await ev(() => window.__cloudSnap || null);
  check('cloud: the page\'s own object list is the server\'s box: one person, where the server put it, on the Detections line', inList && !!s && s.name === 'person' && s.cloud &&
    near(s.box[0], 0.3, 0.005) && near(s.box[1], 0.2, 0.005) && near(s.box[2], 0.7, 0.005) && near(s.box[3], 0.8, 0.005) && s.kv === '1 (person)', s);
  const stateSays = await until(() => { const st = Mantis.actions.state(); return st.seen.person === 1 && /^gpu server, \d+ ms old$/.test(st.objects_from); }, null, 20000);
  s = await ev(() => { const st = Mantis.actions.state(); return [st.seen, st.objects_from]; });
  check('cloud: the agent\'s state counts it ("seen": person 1) and says where it came from and how old it is', stateSays, s);
  // the tag is taken in the same moment it reads right: a busy tab may show "none under 1000 ms old" a frame later
  await until(() => { const t = ($('mantisCloudTag') || {}).textContent || ''; if (!/^Objects from the GPU server · \d+ ms old$/.test(t)) return false; window.__tagSnap = t; return true; }, null, 20000);
  s = await ev(() => { const tg = $('mantisCloudTag'), t = id => ($(id) || {}).textContent || '';
    return { tag: tg ? tg.textContent : '', shown: !!tg && tg.getClientRects().length > 0, inStage: !!tg && tg.parentElement === view.parentElement, st: Mantis.cloud.stats(),
      perf: !!$('mantisCloudPerf') && !$('mantisCloudPerf').hidden, age: t('mcAge'), trip: t('mcTrip'), fr: t('mcFrame'), own: t('mcOwn'), note: t('mantisCloudPerfNote'), nums: t('mantisCloudNums'), remote: Mantis.remote.stats().on }; });
  s.tag = await ev(() => window.__tagSnap || '');
  check('cloud: the video says where the boxes come from and how old they are', s.shown && s.inStage && /^Objects from the GPU server · \d+ ms old$/.test(s.tag), s.tag);
  check('cloud: stats give the age (under the 1000 ms limit), the round trip and the rate', s.st.max_age_ms === 1000 && s.st.age_shown_ms > 0 && s.st.age_shown_ms <= 1000 && s.st.round_trip_ms > 0 && s.st.network_ms > 0 && s.st.results_per_s > 0, s.st);
  check('cloud: tiles under the page\'s own: the boxes\' age, the round trip, and this tab\'s time a frame with the server\'s objects and with its own',
    s.perf && /^\d+$/.test(s.age) && /^\d+$/.test(s.trip) && /^[\d.]+$/.test(s.fr) && /^[\d.]+$/.test(s.own) && /ms (less|more) a frame on average/.test(s.note) && /ms old when used/.test(s.nums), s);
  check('cloud: at most three frames in flight', detectMax >= 1 && detectMax <= 3, detectMax);
  console.log('note  cloud, this headless tab (no WebGPU): ' + s.st.frame_ms_local + ' ms a frame with its own object model (the model ' + s.st.objects_ms_local + ' ms), ' + s.st.frame_ms_cloud +
    ' ms with the server\'s boxes; boxes ' + s.st.age_shown_ms + ' ms old when used, network ' + s.st.network_ms + ' ms, ' + s.st.results_per_s + ' a second');
  await ev(() => $('ytStage').scrollIntoView({ block: 'center' }));
  await sleep(400);
  await shot('a-cloud-objects.png');
  // stale: every answer held back 1.3 s, over the 1 s limit
  let cmode = 'slow';
  const downAt = [];
  await page.route(serverOrigin + '/mantis/detect**', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    if (cmode === 'slow') { const resp = await route.fetch(); await sleep(1300); return route.fulfill({ response: resp }); }
    if (cmode === 'down') { downAt.push(Date.now()); return route.abort('connectionrefused'); }
    return route.continue();
  });
  c0 = await ev(() => ({ late: Mantis.cloud.stats().late, expired: Mantis.cloud.stats().expired }));
  const wentLate = await until(() => Mantis.cloud.stats().state === 'late', null, 30000);
  let runs0 = await ev(() => window.__detRuns);
  let ownBack = await until(r => window.__detRuns > r && !lastFrame.T.cloud, runs0, 60000);
  s = await ev(() => ({ st: Mantis.cloud.stats(), tag: ($('mantisCloudTag') || {}).textContent || '' }));
  check('cloud: answers that take over 1000 ms are dropped, the boxes in hand expire, and this tab\'s own object model takes over by itself, said on the video',
    wentLate && ownBack && s.st.on && s.st.late > c0.late && s.st.expired > c0.expired && /^Objects: this tab · the server’s take \d+ ms \(limit 1000\)$/.test(s.tag) && /over the 1000 ms limit/.test(s.st.note), s);
  cmode = 'pass';
  const backAgain = await until(() => Mantis.cloud.stats().state === 'serving' && lastFrame.T.cloud === 1, null, 30000);
  check('cloud: once answers come in time again, the server\'s boxes are back by themselves', backAgain, await ev(() => Mantis.cloud.stats()));
  // the server stops answering
  cmode = 'down';
  const wentLost = await until(() => Mantis.cloud.stats().state === 'lost', null, 30000);
  runs0 = await ev(() => window.__detRuns);
  ownBack = await until(r => window.__detRuns > r && !lastFrame.T.cloud, runs0, 60000);
  const lostAt = downAt.length;
  await sleep(9000);
  const asks = downAt.slice(lostAt), pgaps = asks.slice(1).map((t, i) => t - asks[i]);
  s = await ev(() => ({ st: Mantis.cloud.stats(), tag: ($('mantisCloudTag') || {}).textContent || '', connected: Mantis.link.status.connected }));
  check('cloud: the server stops answering: this tab\'s own object model is back on by itself, and the page says so', wentLost && ownBack && s.st.on && s.connected && /stopped answering/.test(s.st.note) && s.tag === 'Objects: this tab · the GPU server is not answering', s);
  check('cloud: meanwhile one frame every few seconds asks again (' + pgaps.map(x => (x / 1000).toFixed(1) + ' s').join(', ') + ')', asks.length >= 2 && pgaps.every(x => x >= 2000), pgaps);
  cmode = 'pass';
  const backLost = await until(() => Mantis.cloud.stats().state === 'serving' && lastFrame.T.cloud === 1, null, 30000);
  check('cloud: and when it answers again, the server\'s boxes are back', backLost, await ev(() => Mantis.cloud.stats()));
  await page.unroute(serverOrigin + '/mantis/detect**');
  // never on together with the comparison overlay
  s = await ev(async () => { Mantis.remote.set(true); await new Promise(r => setTimeout(r, 1500)); return { cloud: Mantis.cloud.stats(), remote: Mantis.remote.stats().on }; });
  check('cloud: the comparison overlay switched on turns cloud mode off (the two are never on together), and says why', !s.cloud.on && s.remote && /comparison overlay/.test(s.cloud.note), [s.cloud.on, s.remote, s.cloud.note]);
  s = await ev(() => { const r = Mantis.cloud.set(true); return { r, remote: Mantis.remote.stats().on }; });
  check('cloud: and switched on, cloud mode turns the overlay off', s.r === true && s.remote === false, s);
  await until(() => Mantis.cloud.stats().state === 'serving', null, 30000);
  runs0 = await ev(() => window.__detRuns);
  s = await ev(() => { const r = Mantis.cloud.set(false); return { r, tag: !!($('mantisCloudTag') && $('mantisCloudTag').isConnected), perf: $('mantisCloudPerf').hidden, from: Mantis.actions.state().objects_from }; });
  ownBack = await until(r => window.__detRuns > r && !lastFrame.T.cloud, runs0, 60000);
  check('cloud off: the tag and the tiles go, and this tab\'s own object model runs again', s.r === false && !s.tag && s.perf && s.from === undefined && ownBack, s);
  await ev(() => { window.__detSess.run = window.__detOrig; });
  await run('pause_or_resume', { to: 'pause' });

  /* =============== 9. the page channel: an outside agent on the server's MCP endpoint =============== */
  console.log('--- the page channel');
  s = await ev(() => Mantis.link.status.info.page_channel);
  check('Mantis.link.status.info.page_channel is true while the page listens', s === true, s);
  const posts = serverReqs.filter(q => q.path === '/mantis/page' && q.method === 'POST'), polls = serverReqs.filter(q => q.path === '/mantis/events');
  check('channel: the page told the server what it offers, and waits on /mantis/events with the token', posts.length >= 1 && polls.length >= 1 && posts.every(q => q.auth) && polls.every(q => q.auth), [posts.length, polls.length]);
  let m = await mcp('mantis_actions', {});
  let listed = null; try { listed = JSON.parse(m.text); } catch (e) { listed = null; }
  check('MCP mantis_actions: the server has this page\'s actions and state', !!listed && listed.page_connected === true && listed.actions.length === names.length && listed.actions.every((a, i) => a.name === names[i]) && listed.state.view === 'live', listed && [listed.page_connected, listed.actions.length, listed.state]);
  await run('set_depth', { on: true });
  const ledger0 = await ev(() => (Mantis.agent && Mantis.agent.ledger ? Mantis.agent.ledger.length : -1));
  m = await mcp('mantis_do', { action: 'set_depth', args: { on: false } });
  p = await P();
  check('MCP mantis_do set_depth {on: false}: the call returns "Done"', /^Done: Depth is off\./.test(m.text) && m.isError === false, m.text);
  check('MCP mantis_do set_depth: the page really switched Depth off', p.s1Depth === false && p.wDepth === false, [p.s1Depth, p.wDepth]);
  const told = await (async () => { for (let i = 0; i < 20; i++) { const x = await mcp('mantis_actions', {}); try { if (JSON.parse(x.text).state.depth === false) return true; } catch (e) { /* again */ } await sleep(300); } return false; })();
  check('channel: after the action the server\'s copy of the page state says depth is off', told);
  m = await mcp('mantis_do', { action: 'set_depth', args: { on: true } });
  p = await P();
  check('MCP mantis_do set_depth {on: true}: done, and Depth is on again', /^Done: Depth is on/.test(m.text) && p.wDepth === true, m.text);
  const before2 = await P();
  m = await mcp('mantis_do', { action: 'open_url', args: { url: 'http://example.com' } });
  check('MCP, a forbidden action: "Refused by the guard", marked as an error', /^Refused by the guard \(G2\)/.test(m.text) && m.isError === true, m.text);
  m = await mcp('mantis_do', { action: 'set_confidence', args: { value: 7 } });
  check('MCP, a number out of range: "Refused by the guard" (G6)', /^Refused by the guard \(G6\)/.test(m.text) && m.isError === true, m.text);
  m = await mcp('mantis_do', { action: 'find_things', args: { thing: 'http://example.com' } });
  check('MCP, a link as text: "Refused by the guard" (G8)', /^Refused by the guard \(G8\)/.test(m.text) && m.isError === true, m.text);
  await sleep(1200);
  const after2 = await P();
  check('MCP: the refused calls changed nothing on the page', ['wDepth', 'conf', 'promptBox', 'model'].every(k => before2[k] === after2[k]), [before2.conf, after2.conf, after2.promptBox]);
  if (ledger0 >= 0 && await ev(() => typeof Mantis.agent.remote === 'function')) {
    s = await ev(n => Mantis.agent.ledger.slice(n).map(e => [e.kind, e.name, e.rule || '']), ledger0);
    check('channel: the ledger shows what the outside agent did and what was refused, with the rule', s.filter(e => e[0] === 'did' && e[1] === 'set_depth').length === 2 && s.some(e => e[0] === 'refused' && e[1] === 'open_url' && e[2] === 'G2') &&
      s.some(e => e[0] === 'refused' && e[1] === 'set_confidence' && e[2] === 'G6'), s);
  } else skip('channel: the ledger shows what the outside agent did', 'Mantis.agent.remote is not on the page (another builder\'s script); the channel then runs the action itself');
  // without the agent script, the channel runs the action itself
  await ev(() => { const a = Mantis.agent; window.__hadAgent = !!a; if (a) { window.__remoteKept = a.remote; a.remote = undefined; } });
  m = await mcp('mantis_do', { action: 'set_stop_zone', args: { on: true } });
  p = await P();
  check('channel without Mantis.agent.remote: the page runs the action itself and answers', /^Done: The stop zone is shown/.test(m.text) && p.wZoneOn === true, m.text);
  // a misbehaving agent script must not stop the channel
  await ev(() => { const a = Mantis.agent || (Mantis.agent = {}); a.remote = () => { throw new Error('test: the agent script failed'); }; });
  m = await mcp('mantis_do', { action: 'set_stop_zone', args: { on: false } });
  await ev(() => { if (!window.__hadAgent) delete Mantis.agent; else if (window.__remoteKept) Mantis.agent.remote = window.__remoteKept; else delete Mantis.agent.remote; });
  check('channel: an agent script that throws gets an honest answer back', /^The page could not do it/.test(m.text) && m.isError === true, m.text);
  m = await mcp('mantis_do', { action: 'set_stop_zone', args: { on: false } });
  p = await P();
  check('channel: and the next request is carried out as usual', /^Done: The stop zone is hidden/.test(m.text) && p.wZoneOn === false, m.text);
  // disconnect: the wait on the server is dropped, nothing more is asked
  await sleep(1500);                                           // the page is back on its long wait at /mantis/events
  const n1 = serverReqs.length, dropped0 = pollsDropped;
  await ev(() => Mantis.link.disconnect());
  await sleep(2500);
  const later = serverReqs.slice(n1).filter(q => q.path.startsWith('/mantis/'));
  s = await ev(() => ({ info: Mantis.link.status.info, c: Mantis.link.status.connected }));
  check('disconnect: the wait at /mantis/events is dropped, and nothing more is asked of the server', !s.c && s.info === null && later.length === 0 && pollsDropped === dropped0 + 1, [later, pollsDropped - dropped0]);
  // connecting again must not carry out what was asked earlier (the server keeps its last 50 requests)
  // (the earlier requests ended with the stop zone hidden and Depth on: the page is put the other way round first)
  await run('set_stop_zone', { on: true });
  await run('set_depth', { on: false });
  const n2 = serverReqs.length;
  await ev(([u, k]) => Mantis.link.connect(u, k), [serverUrl, TOKEN]);
  await sleep(3500);
  p = await P();
  s = await ev(() => Mantis.link.status.info.page_channel);
  const answered = serverReqs.slice(n2).filter(q => q.path === '/mantis/result');
  check('connect again: earlier requests are not carried out a second time', s === true && p.wZoneOn === true && p.wDepth === false && answered.length === 0, [s, p.wZoneOn, p.wDepth, answered.length]);
  m = await mcp('mantis_do', { action: 'set_stop_zone', args: { on: false } });
  p = await P();
  check('connect again: a new request is carried out', /^Done: The stop zone is hidden/.test(m.text) && p.wZoneOn === false, m.text);
  // the same with the page too busy to look at the answer for three seconds (Fast Eyes loading, or its models on a slow
  // machine): the answer that came at once must still be known as old
  await ev(() => Mantis.link.disconnect());
  await run('set_stop_zone', { on: true });
  const n3 = serverReqs.length;
  await ev(([u, k]) => { const c = Mantis.link.connect(u, k); c.then(() => { const end = performance.now() + 3000; while (performance.now() < end) { /* the main thread is held */ } }); return c; }, [serverUrl, TOKEN]);
  await sleep(6500);
  p = await P();
  const answered2 = serverReqs.slice(n3).filter(q => q.path === '/mantis/result');
  s = await ev(() => ({ on: Mantis.link.status.info.page_channel, text: (Mantis.link.open(), document.getElementById('mantisLinkChannel').textContent) }));
  await ev(() => Mantis.link.close());
  check('connect again, with the page held up for 3 s: earlier requests are still not carried out', s.on === true && p.wZoneOn === true && p.wDepth === false && answered2.length === 0 && /not carried out/.test(s.text), [p.wZoneOn, p.wDepth, answered2.length, s.text]);
  m = await mcp('mantis_do', { action: 'set_stop_zone', args: { on: false } });
  p = await P();
  check('and a new request is carried out then too', /^Done: The stop zone is hidden/.test(m.text) && p.wZoneOn === false, m.text);

  /* =============== 10. an idle tab must not hold a GPU: the channel rests =============== */
  console.log('--- the channel rests when nobody uses the page (a faked clock)');
  {
    // link.js alone on a bare page of the same origin, with a clock this test moves: 5 s at a time, with a real pause
    // after each step so that real requests can finish in between
    const ctx2 = await browser.newContext(), page2 = await ctx2.newPage(), reqs2 = [];
    page2.on('request', q => { if (q.url().startsWith(serverOrigin)) reqs2.push({ path: new URL(q.url()).pathname, auth: !!q.headers().authorization }); });
    await page2.clock.install();
    const adv = async seconds => { for (let t = 0; t < seconds; t += 5) { await page2.clock.runFor(5000); await sleep(25); } };
    const linkJs = new URL('mantis/link.js', pageUrl).href;
    await page2.goto(linkJs);
    await page2.evaluate(() => { window.Mantis = { actions: { manifest: () => ({ version: 1, page: 'fast-eyes', actions: [] }), state: () => ({}) } }; });
    await page2.addScriptTag({ url: linkJs });
    await page2.evaluate(([u, k]) => Mantis.link.connect(u, k), [serverUrl, TOKEN]);
    await page2.evaluate(() => Mantis.link.open());
    await adv(5);
    const on0 = await page2.evaluate(() => Mantis.link.status.info.page_channel);
    await adv(9 * 60);
    const on9 = await page2.evaluate(() => Mantis.link.status.info.page_channel), posts9 = reqs2.filter(q => q.path === '/mantis/page').length;
    check('channel: while in use, the page tells the server how it stands every 15 s (' + posts9 + ' times in 9 minutes)', on0 === true && on9 === true && posts9 >= 30, [on0, on9, posts9]);
    await adv(90);
    const rest = await page2.evaluate(() => ({ on: Mantis.link.status.info.page_channel, connected: Mantis.link.status.connected, text: (document.getElementById('mantisLinkChannel') || {}).textContent || '' }));
    const nRest = reqs2.length;
    await adv(180);
    const whileResting = reqs2.slice(nRest);
    check('channel: after 10 minutes without use it rests, still connected, and says so', rest.on === false && rest.connected === true && /^resting after 10 minutes without use/.test(rest.text), rest);
    check('channel: while it rests nothing with the token goes to the server (only /health, without it)', whileResting.every(q => q.path === '/health' && !q.auth), whileResting.slice(0, 4));
    await page2.mouse.click(5, 5);
    await adv(5);
    const woke = await page2.evaluate(() => ({ on: Mantis.link.status.info && Mantis.link.status.info.page_channel, connected: Mantis.link.status.connected }));
    check('channel: the next click on the page wakes it', woke.on === true && woke.connected === true && reqs2.slice(nRest).some(q => q.path === '/mantis/events' && q.auth), woke);
    await page2.evaluate(() => Mantis.link.disconnect());
    await ctx2.close();
  }

  /* =============== 11. the whole run =============== */
  console.log('--- the whole run');
  s = await ev(() => { const was = Mantis.cloud.set(true); Mantis.link.disconnect(); const st = Mantis.cloud.stats(), again = Mantis.cloud.set(true), b = $('mantisCloudOn');
    return { was, on: st.on, note: st.note, again, why: Mantis.cloud.stats().note, disabled: !!b && b.disabled }; });
  check('cloud: disconnecting turns it off and says so; not connected, it cannot be turned on', s.was === true && !s.on && /disconnected/.test(s.note) && s.again === false && /Connect the agent first/.test(s.why) && s.disabled, s);
  await run('stop_camera', {});
  check('the token was never in an address or in the console', tokenLeaks.length === 0, tokenLeaks.slice(0, 3));
  check('every request to the server but /health carried the token in its header', serverReqs.filter(q => q.path !== '/health' && q.method !== 'OPTIONS').every(q => q.auth) && serverReqs.filter(q => q.path === '/health').every(q => !q.auth), serverReqs.filter(q => (q.path !== '/health') !== q.auth && q.method !== 'OPTIONS').slice(0, 3));
  const badAssets = bad.filter(b => !b.endsWith(' ' + pageOrigin + '/health'));   // that one was this script's own try at connecting to the page's address
  check('no asset failed to load in the whole run', badAssets.length === 0, badAssets.slice(0, 6));
  check('nothing navigated away, and no window was opened but the notebook (by a click on the "A Colab GPU" tab)', navs.every(u => new URL(u).pathname === new URL(pageUrl).pathname) && popups.length === 1, [navs.length, popups]);
  check('no uncaught error on the page', pageErrors.length === 0, pageErrors.slice(0, 3));
  if (!promptWorks) console.log('note  find_things was only checked up to the page\'s controls (see the SKIP above)');
  await browser.close();
}

function stopStarted() { for (const c of started) { try { process.kill(c.pid); } catch (e) { /* already gone */ } } }
main().catch(e => { record('FAIL', 'the test itself ran to the end', String(e && e.stack ? e.stack : e).slice(0, 600)); })
  .finally(() => {
    stopStarted();
    const n = k => results.filter(r => r.kind === k).length;
    console.log('\n' + n('PASS') + ' passed, ' + n('FAIL') + ' failed, ' + n('SKIP') + ' skipped');
    process.exit(n('FAIL') ? 1 : 0);
  });
