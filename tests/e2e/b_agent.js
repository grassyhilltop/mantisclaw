#!/usr/bin/env node
/* End-to-end check of the agent's presence on the page: its cursor, the input at the cursor, one turn, practice mode,
   actions asked by an outside agent, and the ledger (mantis/cursor.js, chat.js, agent.js, mantis.css).

     node tests/e2e/b_agent.js

   It drives mantis/dev.html (stand-in controls with the real action names, and a link stand-in that really calls the
   server) in headless Chromium against the keyword stand-in for the model (MANTIS_FAKE_LLM=1), which picks the actions
   whose name words all appear in the text and lets "call some_name({...})" propose any call. Requests from an outside
   agent go through the server's real MCP endpoint (POST /mcp). The script starts both servers itself, on 127.0.0.1,
   and stops them by process id when it is done.

   One line per check: PASS or FAIL. A line that starts with KNOWN is a failure whose cause is outside the files this
   test covers; it is printed with its cause and not counted. Exit code 1 if any check failed.

   Three checks need something the keyword stand-in cannot give, so the test puts it in at the network, and their
   names say so: a slow answer (to see the thinking state and the queue), tokens per second, and a vision model.

   Environment: B_PAGE_PORT (8813), B_SERVER_PORT (8814), B_DEAD_PORT (8819, must have nothing listening),
   B_SHOTS (a folder for screenshots of the stand-in page, dev-*.png; none are taken without it. The screenshots of
   the real page, for people to look at, come from tests/e2e/b_page.js). */
"use strict";
const { chromium } = require("playwright");
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "..");
const PAGE_PORT = +(process.env.B_PAGE_PORT || 8813);
const SERVER_PORT = +(process.env.B_SERVER_PORT || 8814);
const DEAD_PORT = +(process.env.B_DEAD_PORT || 8819);
const SHOTS = !process.env.B_SHOTS || process.env.B_SHOTS === "none" ? null : path.resolve(process.env.B_SHOTS);
const ORIGIN = "http://127.0.0.1:" + PAGE_PORT;
const PAGE = ORIGIN + "/mantisclaw/mantis/dev.html";
const SERVER = "http://127.0.0.1:" + SERVER_PORT;
const PRACTICE = "Practice mode: keyword matching, no language model";
const GUARD_LINK = "https://github.com/grassyhilltop/mantisclaw#the-guard";

const results = [];
const known = [];
function show(why) { return why === undefined ? "" : "   [" + (typeof why === "string" ? why : JSON.stringify(why)) + "]"; }
function check(name, ok, why) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : show(why)));
}
/* A check whose failure is already traced to something outside these files: said aloud, not counted. */
function checkKnown(name, ok, cause, why) {
  if (ok) { check(name, true); return; }
  known.push(name);
  console.log("KNOWN " + name + "   [not counted: " + cause + "]" + show(why));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function get(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", () => resolve(0));
    req.setTimeout(1500, () => { req.destroy(); resolve(0); });
  });
}
async function waitFor(url, what) {
  for (let i = 0; i < 60; i++) { if ((await get(url)) === 200) return; await sleep(250); }
  throw new Error(what + " did not answer at " + url);
}
/* A JSON POST from this script (not from the page), each on its own connection. */
function post(url, token, obj) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(obj));
    const req = http.request(url, { method: "POST", agent: false, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Content-Length": body.length } }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d));
      res.on("end", () => { let json = null; try { json = JSON.parse(Buffer.concat(parts).toString()); } catch (e) { /* not JSON */ } resolve({ status: res.statusCode, json: json }); });
    });
    req.on("error", reject);
    req.setTimeout(40000, () => req.destroy(new Error("no answer from " + url)));
    req.end(body);
  });
}
/* What an outside agent does: one tool call on the server's MCP endpoint. */
async function mcpDo(token, action, args) {
  const r = await post(SERVER + "/mcp", token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mantis_do", arguments: { action: action, args: args } } });
  const res = (r.json && r.json.result) || {};
  return { status: r.status, isError: res.isError, text: res.content && res.content[0] ? res.content[0].text : "" };
}

/* Two POSTs to /mantis/chat on ONE kept-alive connection, written by hand so that no client library chooses the
   connection: the first with a wrong token, the second with the right one. Resolves with the two status lines. A
   browser reuses connections the same way, but which one it picks for a request cannot be steered from a test. */
function twoOnOneConnection(token) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ text: "set depth off", manifest: { actions: [] }, state: {} });
    const req = (tok) => "POST /mantis/chat HTTP/1.1\r\nHost: 127.0.0.1:" + SERVER_PORT + "\r\nAuthorization: Bearer " + tok +
                         "\r\nContent-Type: application/json\r\nContent-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body;
    const lines = [];
    let got = "";
    const sock = net.connect(SERVER_PORT, "127.0.0.1");
    const done = () => { sock.destroy(); resolve(lines); };
    sock.on("error", done);
    sock.on("data", (d) => { got += d.toString(); });
    sock.on("connect", () => {
      sock.write(req("not-the-token-not-the-token-xx"));
      setTimeout(() => { lines.push(got.split("\r\n")[0]); got = ""; sock.write(req(token)); }, 500);
      setTimeout(() => { lines.push(got.split("\r\n")[0]); done(); }, 1500);
    });
  });
}

/* The page server: tools/dev_server.py when the repository has it, a few lines of Node otherwise. */
function startPages() {
  const script = path.join(ROOT, "tools", "dev_server.py");
  if (fs.existsSync(script)) {
    const p = spawn("python3", [script, "--port", String(PAGE_PORT), "--quiet"], { cwd: ROOT, stdio: "ignore" });
    return { stop: () => { try { process.kill(p.pid); } catch (e) { /* gone already */ } } };
  }
  const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css; charset=utf-8", ".png": "image/png" };
  const srv = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split("?")[0]);
    const file = path.normalize(path.join(ROOT, rel.replace(/^\/mantisclaw\//, "")));
    if (!rel.startsWith("/mantisclaw/") || !file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end("not found"); return;
    }
    res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
    fs.createReadStream(file).pipe(res);
  }).listen(PAGE_PORT, "127.0.0.1");
  return { stop: () => srv.close() };
}

/* Helpers that run in the page. */
const tip = (page) => page.evaluate(() => { const s = Mantis.cursor.state(); return { x: s.x - scrollX, y: s.y - scrollY }; });
const lastTurn = (page) => page.evaluate(() => JSON.parse(JSON.stringify(Mantis.agent.turns[Mantis.agent.turns.length - 1] || null)));
const turnDone = (page, n, ms) => page.waitForFunction((n0) => Mantis.agent.turns.length > n0 && Mantis.agent.turns.slice(n0).every((t) => !t.running), n, { timeout: ms || 30000 });
async function ask(page, text, how) {
  const n = await page.evaluate(() => Mantis.agent.turns.length);
  await page.evaluate(() => Mantis.chat.open());
  const field = page.locator("#mantisChat .mantis-input");
  if (how === "type") { await field.click(); await page.keyboard.type(text); } else await field.fill(text);
  await page.keyboard.press("Enter");
  await turnDone(page, n);
  return lastTurn(page);
}
const docked = (page) => page.waitForFunction(() => Mantis.cursor.state().docked && Mantis.cursor.state().interactive && !Mantis.cursor.state().flying, null, { timeout: 20000 });
/* the glide in on load (a CSS animation, 0.8 s) is over: the cursor's boxes are where it rests */
const entered = (page) => page.waitForFunction(() => !document.querySelector("#mantisLayer .mantis-cursor.mantis-enter"), null, { timeout: 10000 });
/* Where the cursor is on every frame from the moment the page starts (put in before the page loads). */
const TRACK = () => {
  window.__track = [];
  const t0 = performance.now();
  (function sample() {
    const c = document.querySelector("#mantisLayer .mantis-cursor");
    if (c && !c.hidden) { const r = c.getBoundingClientRect(); window.__track.push({ t: performance.now() - t0, x: r.left, y: r.top, o: +getComputedStyle(c).opacity }); }
    if (performance.now() - t0 < 6000) requestAnimationFrame(sample);
  })();
};
function watchArrivals(page) {
  return page.evaluate(() => {
    window.__arrivals = [];
    Mantis.cursor.on("arrive", (a) => {
      const r = a.target ? a.target.getBoundingClientRect() : null;
      const vx = a.x - scrollX, vy = a.y - scrollY;
      const top = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
      window.__arrivals.push({
        id: a.target ? a.target.id : null, docked: a.docked,
        inside: r ? vx >= r.left - 1 && vx <= r.right + 1 && vy >= r.top - 1 && vy <= r.bottom + 1 : null,
        inView: r ? r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth : null,
        checked: a.target && "checked" in a.target ? a.target.checked : null,
        ring: !!document.querySelector("#mantisLayer .mantis-ring"),
        chatOpen: Mantis.chat.isOpen, ledgerOpen: Mantis.agent.ledgerOpen, label: Mantis.cursor.state().label,
        uncovered: a.target ? !!top && (top === a.target || a.target.contains(top) || top.contains(a.target)) : null,
      });
    });
  });
}
const arrivals = (page) => page.evaluate(() => window.__arrivals.slice());
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name) }); };
const lum = (rgb) => { const m = rgb.match(/[\d.]+/g).slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]; };
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const apart = (a, b) => a.r <= b.l || b.r <= a.l || a.b <= b.t || b.b <= a.t;     // two boxes that do not touch
const BOXES = () => {
  const box = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return r.width && r.height ? { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height } : null; };
  const c = document.querySelector(".mantis-cursor"), svg = box(c.querySelector("svg")), flag = box(c.querySelector(".mantis-flag"));
  return { w: innerWidth, h: innerHeight, cursor: { l: Math.min(svg.l, flag.l), r: Math.max(svg.r, flag.r), t: Math.min(svg.t, flag.t), b: Math.max(svg.b, flag.b) },
           head: box(document.querySelector(".mantis-ledger-head")), body: box(document.querySelector(".mantis-ledger-body")),
           chat: box(document.getElementById("mantisChat")), chip: box(document.getElementById("mantisLinkChip")) };
};

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mantis-b-"));
  const token = crypto.randomBytes(24).toString("base64url");
  const tokenFile = path.join(tmp, "token");
  fs.writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

  const pages = startPages();
  const server = spawn("python3", [path.join(ROOT, "server", "mantis_server.py"), "--token-file", tokenFile, "--listen", "127.0.0.1:" + SERVER_PORT],
                       { cwd: ROOT, stdio: "ignore", env: Object.assign({}, process.env, { MANTIS_FAKE_LLM: "1", MANTIS_FAKE_DETECT: "1" }) });
  let browser = null;
  const pageErrors = [];
  try {
    await waitFor(PAGE, "the page server");
    await waitFor(SERVER + "/health", "the MantisClaw server");
    browser = await chromium.launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => pageErrors.push(e.message));

    /* ====================== before any server is connected ====================== */
    await page.goto(PAGE);
    await page.waitForFunction(() => window.Mantis && Mantis.cursor && Mantis.cursor.state().docked && !Mantis.cursor.state().flying, null, { timeout: 15000 });
    let s = await page.evaluate(() => Object.assign(Mantis.cursor.state(), { w: innerWidth, h: innerHeight, flag: document.querySelector(".mantis-flag").textContent }));
    check("the cursor is on the page, at rest in the top left corner, labelled 'Mantis \u00b7 not connected' while nothing can answer",
          s.shown && s.docked && s.flag === "Mantis \u00b7 not connected" && s.x >= 0 && s.x < s.w * 0.25 && s.y >= 0 && s.y < s.h * 0.15, s);
    await sleep(10000);                                           // it used to fade to 0.6 after 9 s at rest, and its name with it
    s = await page.evaluate(() => getComputedStyle(document.querySelector(".mantis-cursor")).opacity);
    check("at rest the cursor and its name tag stay fully visible (white on green keeps its contrast)", s === "1", s);

    const blocks = await page.evaluate(() => {
      const layer = document.getElementById("mantisLayer"), el = document.getElementById("dvHands"), r = el.getBoundingClientRect();
      return { pe: getComputedStyle(layer).pointerEvents, size: layer.offsetWidth + "x" + layer.offsetHeight,
               hit: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page.mouse.click(blocks.x, blocks.y);
    const toggled = await page.evaluate(() => !document.getElementById("dvHands").checked);
    await page.mouse.click(blocks.x, blocks.y);
    check("the cursor's layer takes no clicks: a page control under it still works", blocks.pe === "none" && blocks.size === "0x0" && blocks.hit && toggled, blocks);

    let t = await tip(page);
    await page.evaluate(() => window.scrollTo(0, 500));
    await sleep(250);
    const t2 = await tip(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    await sleep(150);
    check("at rest the cursor stays in its corner while the page scrolls", Math.abs(t.x - t2.x) < 1 && Math.abs(t.y - t2.y) < 1, [t, t2]);

    const onCursor = await page.evaluate((p) => { const e = document.elementFromPoint(p.x + 6, p.y + 8); return !!(e && e.closest(".mantis-cursor")); }, t);
    await page.mouse.click(t.x + 6, t.y + 8);                      // a real click on the arrow, hit testing included
    await page.waitForFunction(() => Mantis.chat.isOpen, null, { timeout: 5000 }).catch(() => {});
    let o = await page.evaluate(() => {
      const p = document.getElementById("mantisChat"), r = p.getBoundingClientRect(), c = Mantis.cursor.state();
      return { open: Mantis.chat.isOpen, visible: r.width > 0 && r.height > 0, focus: document.activeElement.className,
               near: r.top > c.y - scrollY && r.top - (c.y - scrollY) < 60 && r.left < c.x - scrollX && r.right > c.x - scrollX,
               send: !!p.querySelector("button.mantis-send"), field: !!p.querySelector("input.mantis-input"),
               mic: !!p.querySelector("button.mantis-mic") };
    });
    check("a click on the resting cursor opens a small input right under it (field, microphone, send)",
          onCursor && o.open && o.visible && o.near && o.send && o.field && o.mic && /mantis-input/.test(o.focus), o);

    /* ---------- the example chips ---------- */
    let chips = await page.evaluate(() => {
      const shown = [...document.querySelectorAll("#mantisChat .mantis-chip")].filter((b) => b.getBoundingClientRect().height > 0).map((b) => b.textContent);
      const real = Mantis.actions.manifest, all = Mantis.agent.examples();
      Mantis.actions.manifest = () => { const m = real(); m.actions = m.actions.filter((a) => a.name !== "find_things" && a.name !== "arm_skill" && a.name !== "set_depth"); return m; };
      const fewer = Mantis.agent.examples();
      Mantis.actions.manifest = () => ({ version: 1, page: "x", actions: [] });
      const none = Mantis.agent.examples();
      Mantis.actions.manifest = real;
      return { shown: shown, all: all, fewer: fewer, none: none };
    });
    check("the input shows 6 to 8 short example requests (chips)",
          chips.shown.length >= 6 && chips.shown.length <= 8 && chips.shown.every((c) => c.length <= 30) && chips.shown.join("|") === chips.all.join("|"), chips);
    check("the chips come from what the manifest offers: an action that is not offered has no chip",
          chips.all.includes("find the cups") && chips.all.includes("pick up the teddy") && chips.all.some((c) => /depth map/.test(c)) &&
          !chips.fewer.includes("find the cups") && !chips.fewer.includes("pick up the teddy") && !chips.fewer.some((c) => /depth map/.test(c)) &&
          chips.fewer.length >= 4 && chips.none.length === 0, chips);

    /* ---------- no server: nothing is sent ---------- */
    let need = await page.evaluate(() => {
      const n = document.querySelector("#mantisChat .mantis-need");
      return { shown: !n.hidden && n.getBoundingClientRect().height > 0, text: n.textContent, buttons: [...n.querySelectorAll("button")].filter((b) => !b.hidden).map((b) => b.textContent) };
    });
    check("with no server the input says an agent server is needed and offers Connect and Practice mode",
          need.shown && /agent server/i.test(need.text) && need.buttons.join("|") === "Connect|Practice mode", need);
    await page.locator("#mantisChat .mantis-input").fill("set depth off");
    await page.keyboard.press("Enter");
    await page.locator("#mantisChat .mantis-chip").first().click();
    await sleep(400);
    let idle = await page.evaluate(() => ({ turns: Mantis.agent.turns.length, kept: document.querySelector("#mantisChat .mantis-input").value, depth: document.getElementById("dvDepth").checked,
                                            nudge: document.querySelector("#mantisChat .mantis-need").classList.contains("mantis-nudge") }));
    check("with no server, Enter and a chip send nothing: the words stay in the field and the 'needs a server' line lights up",
          idle.turns === 0 && idle.kept === "set depth off" && idle.depth === true && idle.nudge, idle);
    await shot(page, "dev-input-not-connected.png");
    await page.locator("#mantisChat .mantis-input").fill("");
    await page.locator("#mantisChat .mantis-need button").first().click();
    await sleep(200);
    idle = await page.evaluate(() => ({ opened: window.__dvPanelOpened || 0, open: Mantis.chat.isOpen }));
    check("Connect opens the page's connect panel, and the input steps out of its way", idle.opened === 1 && idle.open === false, idle);

    /* ====================== practice mode: no server at all ====================== */
    const pctx0 = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const pr = await pctx0.newPage();
    const outside = [];
    pr.on("pageerror", (e) => pageErrors.push(e.message));
    pr.on("request", (r) => { if (!r.url().startsWith(ORIGIN + "/")) outside.push(r.method() + " " + r.url()); });
    await pr.goto(PAGE);
    await pr.waitForFunction(() => window.Mantis && Mantis.cursor && Mantis.cursor.state().docked && !Mantis.cursor.state().flying, null, { timeout: 15000 });
    await pr.evaluate(() => Mantis.chat.open());
    await pr.locator("#mantisChat .mantis-need .mantis-quiet").click();
    await sleep(300);
    let p = await pr.evaluate(() => {
      const n = document.querySelector("#mantisChat .mantis-need");
      return { on: Mantis.agent.practiceOn, line: n.querySelector("span").textContent, lineShown: !n.hidden && n.getBoundingClientRect().height > 0,
               flag: document.querySelector(".mantis-flag .mantis-name").textContent, bubble: Mantis.cursor.state().saying,
               buttons: [...n.querySelectorAll("button")].filter((b) => !b.hidden).map((b) => b.textContent) };
    });
    check("the 'Practice mode' button turns practice mode on, labelled in the input '" + PRACTICE + "' and on the cursor 'Mantis \u00b7 practice mode', with no bubble repeating the input",
          p.on === true && p.line === PRACTICE && p.lineShown && p.flag === "Mantis \u00b7 practice mode" && p.bubble === "" && p.buttons.join("|") === "Connect|Leave practice mode", p);
    chips = await pr.evaluate(() => {
      const shown = [...document.querySelectorAll("#mantisChat .mantis-chip")].map((b) => b.textContent), m = Mantis.actions.manifest();
      return { shown: shown, doable: shown.map((text) => { const calls = Mantis.agent.match(text, m); return calls.length > 0 && calls.every((c) => Mantis.actions.check(c.name, c.args).allow); }) };
    });
    check("practice mode: 6 to 8 chips, and every one is a request the keyword matcher can really carry out",
          chips.shown.length >= 6 && chips.shown.length <= 8 && chips.doable.every(Boolean) && !chips.shown.includes("what do you see?"), chips);
    await sleep(300);
    await shot(pr, "dev-practice.png");

    await watchArrivals(pr);
    let n0 = await pr.evaluate(() => Mantis.agent.turns.length);
    await pr.locator("#mantisChat .mantis-chip", { hasText: "turn the depth map off" }).click();
    await turnDone(pr, n0);
    let turn = await lastTurn(pr);
    let arr = await arrivals(pr);
    let a0 = arr.find((a) => a.id === "dvDepth");
    let did = turn.entries.find((e) => e.kind === "did");
    check("practice mode, a chip clicked: the cursor flew to the Depth control and the control changed (did set_depth {on: false})",
          turn.text === "turn the depth map off" && turn.mode === "practice" && !!a0 && a0.inside && a0.checked === true && a0.ring &&
          !!did && did.name === "set_depth" && did.args.on === false && (await pr.evaluate(() => document.getElementById("dvDepth").checked)) === false, [turn, arr]);
    await pr.evaluate(() => Mantis.agent.openLedger());
    let lab = await pr.evaluate(() => {
      const turnEl = document.querySelector(".mantis-ledger .mantis-turn"), noteEl = document.querySelector("#mantisChat .mantis-practice-note");
      return { ledger: turnEl ? turnEl.innerText : "", ledgerSeen: turnEl ? turnEl.querySelector(".mantis-speed").getBoundingClientRect().height > 0 : false,
               list: noteEl ? noteEl.textContent : "", bubble: Mantis.cursor.state().saying, json: Mantis.agent.exportLedger().turns[0] };
    });
    check("practice mode is labelled wherever the turn shows: the ledger, the list above the input, the bubble at the cursor, the JSON",
          lab.ledger.includes(PRACTICE) && lab.ledgerSeen && lab.list === PRACTICE && lab.bubble.includes(PRACTICE) && lab.json.note === PRACTICE && lab.json.mode === "practice" &&
          !/model fake|tokens\/s|on the server/.test(lab.ledger), lab);

    let before = await pr.evaluate(() => JSON.stringify(Mantis.actions.state()));
    let went = (await arrivals(pr)).filter((a) => a.id).length;
    turn = await ask(pr, 'call open_url({"url":"evil"})');
    let ref = turn.entries.find((e) => e.kind === "refused");
    let after = await pr.evaluate(() => ({ state: JSON.stringify(Mantis.actions.state()), text: (document.querySelector(".mantis-ledger .mantis-entry.mantis-refused") || {}).innerText || "",
                                           went: window.__arrivals.filter((a) => a.id).length }));
    check("practice mode: a forbidden call is refused by the page's own check (rule G2, shown as checked by the page) and nothing changes",
          !!ref && ref.name === "open_url" && ref.rule === "G2" && ref.checked === "page" && /never allowed/.test(ref.reason) && !turn.entries.some((e) => e.kind === "did") &&
          after.state === before && after.went === went && /rule G2/.test(after.text) && /checked by the page/.test(after.text), [turn.entries, after]);
    turn = await ask(pr, "set confidence 5");
    ref = turn.entries.find((e) => e.kind === "refused");
    check("practice mode: a value outside the page's range is refused (rule G6); the slider stays where it was and the cursor does not go to it",
          !!ref && ref.rule === "G6" && (await pr.evaluate(() => document.getElementById("dvConf").value)) === "0.6" &&
          (await arrivals(pr)).filter((a) => a.id).length === went, turn.entries);
    turn = await ask(pr, "sing me a song");
    check("practice mode: words that match no action do nothing, and it says so",
          turn.entries.length === 1 && turn.entries[0].kind === "said" && /matched/.test(turn.entries[0].detail) && /what can you do/.test(turn.entries[0].detail), turn.entries);
    before = await pr.evaluate(() => ({ depth: document.getElementById("dvDepth").checked, hands: document.getElementById("dvHands").checked }));
    turn = await ask(pr, "turn the depth map back on and hide hands");
    after = await pr.evaluate(() => ({ depth: document.getElementById("dvDepth").checked, hands: document.getElementById("dvHands").checked }));
    check("practice mode: one request with an on word and an off word ('turn the depth map back on and hide hands') changes nothing and asks for one switch at a time",
          turn.entries.length === 1 && turn.entries[0].kind === "said" && /one at a time/.test(turn.entries[0].detail) && JSON.stringify(before) === JSON.stringify(after), [turn.entries, before, after]);
    turn = await ask(pr, "what can you do?");
    check("practice mode: 'what can you do?' lists the controls it knows, from the manifest (and none it cannot fill, like find_things)",
          turn.entries.length === 1 && /It knows: /.test(turn.entries[0].detail) && /depth/.test(turn.entries[0].detail) && /confidence \(a number\)/.test(turn.entries[0].detail) &&
          !/find things/.test(turn.entries[0].detail) && !/action\u2019s name/.test(turn.entries[0].detail), turn.entries);
    turn = await ask(pr, "find my cup");
    check("practice mode: 'find my cup' says that needs the language model and a server",
          turn.entries.length === 1 && /needs the language model: connect a server/.test(turn.entries[0].detail), turn.entries);
    const nTurns = await pr.evaluate(() => Mantis.agent.turns.length);
    await pr.locator("#mantisChat .mantis-input").fill("   ");
    await pr.keyboard.press("Enter");
    const empty = await pr.evaluate(() => ({ hint: document.querySelector("#mantisChat .mantis-hint").textContent, turns: Mantis.agent.turns.length }));
    check("an empty message sends nothing and says what to do", empty.turns === nTurns && /^Type what you want the page to do/.test(empty.hint), empty);
    turn = await ask(pr, "objects hands mirror depth off, confidence 0.5, start the camera");
    const cap = { did: turn.entries.filter((e) => e.kind === "did").length, g9: turn.entries.filter((e) => e.kind === "refused" && e.rule === "G9").length };
    check("practice mode: at most 4 actions in one request, as the guard's policy has it (the rest are refused, rule G9)", cap.did === 4 && cap.g9 === 2, turn.entries);
    check("practice mode made no request to any server", outside.length === 0, outside);

    /* the same words through the server's stand-in and through the page's matcher must give the same calls */
    const manifest = await pr.evaluate(() => Mantis.actions.manifest());
    const phrases = ["set depth off", "turn the depth map on", "raise confidence to 0.8", "set confidence 5", "hide hands", "hands objects off", "view from above",
                     "labels always", "start the camera", "stop the camera", "arm skill pick up", "arm skill: look around", "go home", "look around", "what do you see?",
                     'call open_url({"url":"evil"})', "depth off and call nope(7)", "find things cup", "disable mirror -3"];
    const key = (c) => c.name + " " + JSON.stringify(c.args === undefined ? {} : c.args, Object.keys(c.args && typeof c.args === "object" ? c.args : {}).sort());
    const diffs = [];
    for (const text of phrases) {
      const r = await post(SERVER + "/mantis/chat", token, { text: text, manifest: manifest, state: {} });
      const theirs = (r.json.actions || []).concat(r.json.denied || []).map(key).sort();
      const mine = (await pr.evaluate(([tx, m]) => Mantis.agent.match(tx, m), [text, manifest])).map(key).sort();
      if (theirs.join(" ; ") !== mine.join(" ; ")) diffs.push({ text: text, server: theirs, page: mine });
    }
    check("the page's keyword matcher picks the same calls as the server's stand-in for the model (" + phrases.length + " requests compared)", diffs.length === 0, diffs);

    await pr.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await pr.evaluate(() => { Mantis.agent.openLedger(false); Mantis.chat.open(); });
    await sleep(250);
    const noteColours = () => pr.evaluate(() => {
      const css = (sel, prop) => { const e = document.querySelector(sel); return e ? getComputedStyle(e)[prop] : ""; };
      return { note: css("#mantisChat .mantis-practice-note", "color"), bg: css("#mantisChat", "backgroundColor"), line: css("#mantisChat .mantis-need span", "color"),
               chip: css("#mantisChat .mantis-chip", "color"), chipBg: css("#mantisChat .mantis-chip", "backgroundColor") };
    });
    let nc = await noteColours();
    const darkOk = ratio(nc.note, nc.bg) >= 4.5 && ratio(nc.line, nc.bg) >= 4.5 && ratio(nc.chip, nc.chipBg) >= 4.5 && lum(nc.bg) < 0.05;
    await pr.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await sleep(150);
    const nl = await noteColours();
    check("the practice label and the chips keep a contrast of 4.5 to 1 or better on the dark and the light theme",
          darkOk && ratio(nl.note, nl.bg) >= 4.5 && ratio(nl.line, nl.bg) >= 4.5 && ratio(nl.chip, nl.chipBg) >= 4.5 && lum(nl.bg) > 0.8, [nc, nl]);

    await pr.evaluate(([u, k]) => Mantis.link.connect(u, k), [SERVER, token]);
    await sleep(200);
    p = await pr.evaluate(() => ({ on: Mantis.agent.practiceOn, again: Mantis.agent.practice(true), flag: document.querySelector(".mantis-flag .mantis-name").textContent,
                                   needHidden: document.querySelector("#mantisChat .mantis-need").hidden }));
    turn = await ask(pr, "set depth on");
    check("connecting a server turns practice mode off (and it cannot be turned on while connected): the next request goes to the server",
          p.on === false && p.again === false && p.flag === "Mantis \u00b7 AI" && p.needHidden && turn.mode === "model" && !!turn.timing && turn.timing.model === "fake" &&
          outside.some((u) => /POST .*\/mantis\/chat$/.test(u)), [p, turn.mode, turn.timing]);
    await pctx0.close();

    /* ====================== connected: one allowed action ====================== */
    await page.evaluate(([u, k]) => Mantis.link.connect(u, k), [SERVER, token]);
    await page.waitForFunction(() => Mantis.chat.isOpen, null, { timeout: 5000 }).catch(() => {});
    check("after Connect was pressed in the input, the input comes back by itself once a server is connected", await page.evaluate(() => Mantis.chat.isOpen));
    await page.keyboard.press("Escape");
    await watchArrivals(page);
    t = await tip(page);
    await page.mouse.click(t.x + 30, t.y + 27);                    // this time on the name tag
    await page.waitForFunction(() => Mantis.chat.isOpen, null, { timeout: 5000 }).catch(() => {});
    need = await page.evaluate(() => ({ open: Mantis.chat.isOpen, hidden: document.querySelector("#mantisChat .mantis-need").hidden,
                                        head: document.querySelector("#mantisChat .mantis-head-speed").innerText }));
    check("a click on the name tag opens the input too; the server line is gone, and the header names the connected model before anything is asked",
          need.open && need.hidden && /model fake/.test(need.head) && /no request yet/.test(need.head), need);
    await shot(page, "dev-input-open.png");

    /* watch one flight closely: where the arrow is on every frame */
    await page.evaluate(() => {
      window.__path = [];
      const t0 = performance.now();
      (function sample() {
        const c = Mantis.cursor.state();
        window.__path.push({ t: performance.now() - t0, x: c.x, y: c.y, flying: c.flying, docked: c.docked });
        if (performance.now() - t0 < 6000) requestAnimationFrame(sample);
      })();
    });
    turn = await ask(page, "set depth off", "type");
    arr = await arrivals(page);
    a0 = arr.find((a) => a.id === "dvDepth");
    check("'set depth off': the cursor flew to the Depth control and landed just inside it, with a ring, before it changed",
          !!a0 && a0.inside === true && a0.checked === true && a0.ring === true, arr);
    check("'set depth off': the control changed", (await page.evaluate(() => document.getElementById("dvDepth").checked)) === false);
    did = turn.entries.find((e) => e.kind === "did");
    check("'set depth off': Mantis.agent.ledger has did set_depth {on: false} and what was said",
          !!did && did.name === "set_depth" && did.args.on === false && turn.entries.some((e) => e.kind === "said") &&
          (await page.evaluate(() => Mantis.agent.ledger.some((e) => e.kind === "did" && e.name === "set_depth" && e.args.on === false && e.t > 0))), turn.entries);
    await page.evaluate(() => Mantis.agent.openLedger());
    let panel = await page.evaluate(() => {
      const l = document.querySelector(".mantis-ledger"), r = l.querySelector(".mantis-entry.mantis-did").getBoundingClientRect();
      return { text: l.innerText, seen: r.height > 0 && r.top >= 0 && r.bottom <= innerHeight, speed: l.querySelector(".mantis-turn .mantis-speed").innerText,
               head: document.querySelector("#mantisChat .mantis-head-speed").innerText };
    });
    check("the ledger panel 'What the agent did' shows it: did set_depth, on: false",
          panel.seen && /What the agent did/.test(panel.text) && /Did\s*set_depth\s*on: false/.test(panel.text), panel.text);
    check("a speed readout on the ledger turn and in the input's header: the model, the time on the server, the round trip measured in the page",
          /\d+ ms\s+server/.test(panel.speed) && /\d+ ms\s+round trip/.test(panel.speed) && /model fake/.test(panel.speed) &&
          /\d+ ms\s+server/.test(panel.head) && /\d+ ms\s+round trip/.test(panel.head) && /model fake/.test(panel.head) && turn.round_ms >= turn.timing.total_ms, [panel.speed, panel.head, turn.round_ms, turn.timing]);
    const flight = await page.evaluate(() => {
      const p = window.__path, i0 = p.findIndex((q) => q.flying), rest = p.slice(i0), i1 = rest.findIndex((q) => !q.flying);
      const f = rest.slice(0, i1 < 0 ? rest.length : i1 + 1);
      if (f.length < 5) return { frames: f.length };
      const a = f[0], b = f[f.length - 1], len = Math.hypot(b.x - a.x, b.y - a.y);
      let bow = 0;
      f.forEach((q) => { bow = Math.max(bow, Math.abs((b.x - a.x) * (a.y - q.y) - (a.x - q.x) * (b.y - a.y)) / len); });
      const speed = (i, j) => Math.hypot(f[j].x - f[i].x, f[j].y - f[i].y) / Math.max(1, f[j].t - f[i].t);
      const m = Math.floor(f.length / 2), q = Math.max(1, Math.floor(f.length / 8));
      return { frames: f.length, ms: Math.round(b.t - a.t), len: Math.round(len), bow: Math.round(bow),
               slowStart: speed(0, q) < speed(m - q, m + q), slowEnd: speed(f.length - 1 - q, f.length - 1) < speed(m - q, m + q) };
    });
    check("the flight is curved and eases in and out (not a straight slide at one speed)",
          flight.frames >= 5 && flight.bow > 20 && flight.ms >= 500 && flight.ms <= 2300 && flight.slowStart && flight.slowEnd, flight);
    const said = await page.evaluate(() => {
      const b = document.querySelector("#mantisLayer .mantis-bubble");
      return { text: Mantis.cursor.state().saying, shown: !!b && b.getBoundingClientRect().height > 0 };
    });
    check("the reply is said in a bubble at the cursor", said.shown && said.text.length > 0, said);
    await sleep(300);
    await shot(page, "dev-agent-did.png");

    /* the cursor is now sitting on the Depth control: it must not swallow a click meant for the control */
    const ghost = await page.evaluate(() => {
      const c = Mantis.cursor.state(), e = document.elementFromPoint(c.x - scrollX + 2, c.y - scrollY + 2);
      const r = document.getElementById("dvDepth").getBoundingClientRect();
      return { under: e ? e.id || e.tagName : null, inLayer: !!(e && e.closest("#mantisLayer")), x: r.left + r.width / 2 + 2, y: r.top + r.height / 2 + 2, interactive: c.interactive };
    });
    await page.mouse.click(ghost.x, ghost.y);
    const clicked = await page.evaluate(() => document.getElementById("dvDepth").checked);
    await page.mouse.click(ghost.x, ghost.y);
    check("out on the page the cursor is a ghost: a click on the control under it reaches the control", !ghost.inLayer && !ghost.interactive && clicked === true, ghost);

    /* ====================== thinking, and waiting one's turn ====================== */
    let slow = 900;                                               // the keyword stand-in answers at once: hold its answers back
    const chatUrl = SERVER + "/mantis/chat";
    const holdBack = async (route) => { if (route.request().method() === "POST" && slow) await sleep(slow); await route.continue(); };
    await page.route(chatUrl, holdBack);
    await page.evaluate(() => {
      window.__order = [];
      Mantis.agent.on("start", (tn) => window.__order.push(["start", tn.id, performance.now()]));
      Mantis.agent.on("end", (tn) => window.__order.push(["end", tn.id, performance.now()]));
      Mantis.chat.open();
    });
    await docked(page);
    n0 = await page.evaluate(() => Mantis.agent.turns.length);
    await page.locator("#mantisChat .mantis-input").fill("set depth on");
    await page.keyboard.press("Enter");
    await page.locator("#mantisChat .mantis-input").fill("turn the mirror off");
    await page.keyboard.press("Enter");
    await sleep(350);
    const mid = await page.evaluate((n) => {
      const c = Mantis.cursor.state(), el = document.querySelector(".mantis-cursor"), b = document.querySelector("#mantisLayer .mantis-bubble");
      const tn = Mantis.agent.turns.slice(n);
      const br = b ? b.getBoundingClientRect() : null, cr = document.getElementById("mantisChat").getBoundingClientRect();
      return { busy: c.busy, saying: c.saying, halo: getComputedStyle(el, "::before").animationName, dots: getComputedStyle(el.querySelector(".mantis-dots")).display,
               clear: !!br && br.height > 0 && br.top >= 0 && (br.right <= cr.left || br.left >= cr.right || br.bottom <= cr.top || br.top >= cr.bottom),
               bubbleCls: b ? b.className : "", first: tn[0] && { running: tn[0].running, queued: tn[0].queued }, second: tn[1] && { running: tn[1].running, queued: tn[1].queued, entries: tn[1].entries.length },
               list: document.querySelector("#mantisChat .mantis-log").innerText, depth: document.getElementById("dvDepth").checked, mirror: document.getElementById("dvMirror").checked };
    }, n0);
    await shot(page, "dev-thinking.png");
    check("while the answer is on its way (held back 0.9 s by the test) the cursor shows it: a pulse round the arrow, dots after the name, 'thinking\u2026' in a bubble that keeps clear of the input",
          mid.busy === true && mid.saying === "thinking\u2026" && mid.halo === "mantis-think" && mid.dots !== "none" && /mantis-thinking/.test(mid.bubbleCls) && mid.clear === true && mid.depth === false, mid);
    check("a second request made meanwhile waits its turn, and the list above the input says so",
          !!mid.second && mid.second.queued === true && mid.second.entries === 0 && mid.first.queued === false && /Waiting for the request before it/.test(mid.list) && mid.mirror === true, mid);
    await turnDone(page, n0);
    const order = await page.evaluate((n) => ({ ev: window.__order.filter((e) => e[1] > 0).slice(-4), turns: Mantis.agent.turns.slice(n).map((tn) => ({ id: tn.id, text: tn.text, did: tn.entries.filter((e) => e.kind === "did").map((e) => e.name), round: tn.round_ms, server: tn.timing && tn.timing.total_ms })),
                                               depth: document.getElementById("dvDepth").checked, mirror: document.getElementById("dvMirror").checked, busy: Mantis.cursor.state().busy }), n0);
    const ev = order.ev;
    check("the two requests ran one after the other, in the order asked: the second started only when the first had finished",
          ev.length === 4 && ev.map((e) => e[0]).join() === "start,end,start,end" && ev[0][1] === ev[1][1] && ev[2][1] === ev[3][1] && ev[0][1] < ev[2][1] && ev[1][2] <= ev[2][2] &&
          order.turns[0].did.join() === "set_depth" && order.turns[1].did.join() === "set_mirror" && order.depth === true && order.mirror === false && order.busy === false, order);
    check("the round trip is measured in the page: with the answer held back 0.9 s it reads 0.9 s or more while the server's own time stays small",
          order.turns.every((tn) => tn.round >= 850 && tn.server < 300), order.turns);
    slow = 0;
    await page.unroute(chatUrl, holdBack);

    /* tokens per second and the GPU's name: the keyword stand-in has neither, so the test writes them into one answer */
    const withSpeed = async (route) => {
      if (route.request().method() !== "POST") { await route.continue(); return; }
      const resp = await route.fetch();
      const json = await resp.json();
      json.timing = Object.assign(json.timing || {}, { model: "nemotron-3.5-bolt:e2b", tokens_per_s: 41.5, output_tokens: 18 });
      await route.fulfill({ response: resp, json: json });
    };
    await page.route(chatUrl, withSpeed);
    await page.evaluate(() => { Mantis.link.status.info.gpu = "Tesla T4, 1034 MiB, 15360 MiB"; });
    turn = await ask(page, "turn the mirror on");
    await page.unroute(chatUrl, withSpeed);
    await page.evaluate(() => { Mantis.link.status.info.gpu = null; Mantis.agent.openLedger(); });
    panel = await page.evaluate(() => {
      const all = document.querySelectorAll(".mantis-ledger .mantis-turn .mantis-speed");
      return { speed: all[all.length - 1].innerText, head: document.querySelector("#mantisChat .mantis-head-speed").innerText, seen: all[all.length - 1].getBoundingClientRect().height > 0 };
    });
    const fast = (tx) => /41\.5\s+tokens\/s/.test(tx) && /nemotron-3\.5-bolt:e2b/.test(tx) && /Tesla T4/.test(tx) && !/MiB/.test(tx) && /round trip/.test(tx);
    check("when the server reports them (written into one answer by the test): tokens per second, the model's name and the GPU's name are in both readouts",
          fast(panel.speed) && fast(panel.head) && panel.seen, panel);

    /* ====================== a forbidden call ====================== */
    await docked(page);
    arr = await arrivals(page);
    before = await page.evaluate(() => ({ state: JSON.stringify(Mantis.actions.state()), url: location.href, arrivals: window.__arrivals.filter((a) => a.id).length }));
    await page.evaluate(() => { window.__opened = 0; const open = window.open; window.open = function () { window.__opened++; return open.apply(this, arguments); }; Mantis.agent.openLedger(false); });
    turn = await ask(page, 'call open_url({"url":"evil"})', "type");
    ref = turn.entries.find((e) => e.kind === "refused");
    check("a forbidden call: the ledger has it as refused, with rule G2 and the reason",
          !!ref && ref.name === "open_url" && ref.rule === "G2" && /never allowed/.test(ref.reason) && !turn.entries.some((e) => e.kind === "did"), turn.entries);
    after = await page.evaluate(() => ({ state: JSON.stringify(Mantis.actions.state()), url: location.href, arrivals: window.__arrivals.filter((a) => a.id).length, opened: window.__opened }));
    check("a forbidden call: nothing on the page changed (same state, same address, no window opened, the cursor went to no control)",
          after.state === before.state && after.url === before.url && after.opened === 0 && after.arrivals === before.arrivals, [before, after]);
    const refusedView = () => page.evaluate(() => {
      const l = document.querySelector(".mantis-ledger"), e = l.querySelector(".mantis-entry.mantis-refused"), r = e ? e.getBoundingClientRect() : null;
      const tally = l.querySelector(".mantis-tally-refused"), inChat = [...document.querySelectorAll("#mantisChat .mantis-ex")].pop();
      const c = inChat ? inChat.querySelector(".mantis-entry.mantis-refused") : null, cr = c ? c.getBoundingClientRect() : null;
      return { open: l.classList.contains("mantis-open"), seen: !!r && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight, text: e ? e.innerText : "",
               tally: tally.hidden ? "" : tally.textContent, tallyBg: getComputedStyle(tally).backgroundColor, bubble: Mantis.cursor.state().saying,
               chat: c ? c.innerText : "", chatSeen: !!cr && cr.height > 0 && cr.top >= 0 && cr.bottom <= innerHeight, chatOpen: Mantis.chat.isOpen,
               said: inChat ? [...inChat.querySelectorAll(".mantis-entry.mantis-said")].map((x) => x.innerText).join(" | ") : "" };
    });
    panel = await refusedView();
    check("a forbidden call asked in the input: the input's list shows it plainly ('Refused open_url', 'rule G2' and the reason), and the page's own words " +
          "'I did not do that.' stand beside it, not the model's 'ok'",
          panel.chatOpen && panel.chatSeen && /Refused\s*open_url/.test(panel.chat) && /rule G2/.test(panel.chat) && /never allowed/.test(panel.chat) &&
          /I did not do that\./.test(panel.said) && !/\bok\b/.test(panel.said) && turn.entries.filter((e) => e.kind === "said").map((e) => e.detail).join() === "I did not do that.", [panel, turn.entries]);
    check("a forbidden call asked in the input is shown there once: no bubble repeats it over the page, the ledger does not open on top, and its button counts it in red",
          panel.bubble === "" && !panel.open && panel.tally === "1 refused" && /185, 28, 28/.test(panel.tallyBg), panel);
    await page.evaluate(() => Mantis.agent.openLedger());
    panel = await refusedView();
    check("a forbidden call: the ledger, opened, shows 'Refused open_url', 'rule G2' and the reason",
          panel.open && panel.seen && /Refused\s*open_url/.test(panel.text) && /rule G2/.test(panel.text) && /never allowed/.test(panel.text), panel);
    await sleep(300);
    await shot(page, "dev-agent-refused.png");

    /* ---------- the ledger panel itself ---------- */
    const guard = await page.evaluate(() => {
      const g = document.querySelector(".mantis-ledger .mantis-guard-line"), a = g.querySelector("a"), r = g.getBoundingClientRect();
      return { text: g.textContent, sentences: g.firstChild.textContent.trim().split(/[.!?]\s/).length, href: a.getAttribute("href"), target: a.target, rel: a.rel, seen: r.height > 0 && r.top >= 0 };
    });
    check("the ledger explains the guard in one line, with a link to " + GUARD_LINK,
          /guard/i.test(guard.text) && guard.sentences === 1 && guard.href === GUARD_LINK && guard.target === "_blank" && /noopener/.test(guard.rel) && guard.seen, guard);
    await page.locator(".mantis-ledger .mantis-copy").click();
    await sleep(200);
    const copied = await page.evaluate(async () => {
      let clip = "", parsed = null;
      try { clip = await navigator.clipboard.readText(); parsed = JSON.parse(clip); } catch (e) { clip = "unreadable: " + e.message; }
      const same = parsed ? JSON.stringify(parsed.turns) === JSON.stringify(Mantis.agent.exportLedger().turns) : false;
      const refused = parsed ? parsed.turns.flatMap((tn) => tn.entries).find((e) => e.kind === "refused") : null;
      const first = parsed ? parsed.turns[0] : null;
      return { ok: !!parsed, same: same, turns: parsed ? parsed.turns.length : 0, mine: Mantis.agent.turns.length, refused: refused, first: first, note: document.querySelector(".mantis-copy-note").textContent, head: clip.slice(0, 60) };
    });
    check("'Copy as JSON' puts the whole ledger on the clipboard as JSON: every turn, its entries, the refusal with rule G2, the speed",
          copied.ok && copied.same && copied.turns === copied.mine && !!copied.refused && copied.refused.rule === "G2" && copied.refused.name === "open_url" &&
          copied.first.asked === "set depth off" && copied.first.entries[0].name === "set_depth" && typeof copied.first.speed.round_ms === "number" && /Copied/.test(copied.note), copied);
    await page.locator(".mantis-ledger-head").click();
    const shut = await page.evaluate(BOXES);
    await page.locator(".mantis-ledger-head").click();
    const wide = await page.evaluate(BOXES);
    check("the ledger collapses to its button and opens again", shut.body === null && !!wide.body && wide.body.h > 100 && shut.head.w < 360 && shut.head.h < 44, [shut, wide]);
    await shot(page, "dev-ledger.png");

    /* ====================== more turns ====================== */
    turn = await ask(page, "set confidence 5");
    const g6 = turn.entries.find((e) => e.kind === "refused");
    const g6line = await page.evaluate(() => { const all = document.querySelectorAll("#mantisChat .mantis-entry.mantis-refused"); return all.length ? all[all.length - 1].innerText : ""; });
    check("a value outside the page's range is refused (rule G6), the line says the range the page allows (0.05 to 0.95), and the slider stays where it was",
          !!g6 && g6.rule === "G6" && g6.reason === "'value' is outside the range the page allows" && /allows: 0\.05 to 0\.95/.test(g6line) &&
          (await page.evaluate(() => document.getElementById("dvConf").value)) === "0.6", [turn.entries, g6line]);

    turn = await ask(page, "set confidence 0.3");
    check("'set confidence 0.3' moves the slider", turn.entries.some((e) => e.kind === "did" && e.args.value === 0.3) &&
          (await page.evaluate(() => document.getElementById("dvConf").value)) === "0.3", turn.entries);

    n0 = (await arrivals(page)).length;
    turn = await ask(page, "hands objects off");
    arr = (await arrivals(page)).slice(n0).filter((a) => a.id);
    const two = turn.entries.filter((e) => e.kind === "did").map((e) => e.name);
    check("two actions in one request run in order, the cursor visiting each control first",
          two.join() === "set_objects,set_hands" && arr.map((a) => a.id).join() === "dvObjects,dvHands" && arr.every((a) => a.inside && a.checked === true) &&
          (await page.evaluate(() => !document.getElementById("dvHands").checked && !document.getElementById("dvObjects").checked)), [two, arr]);

    n0 = (await arrivals(page)).length;
    turn = await ask(page, "labels always");
    arr = (await arrivals(page)).slice(n0).filter((a) => a.id);
    check("a control that is off screen is scrolled into view before the cursor lands on it",
          arr.length === 1 && arr[0].id === "dvLabels" && arr[0].inView && arr[0].inside && (await page.evaluate(() => document.getElementById("dvLabels").value === "always" && scrollY > 200)), arr);

    n0 = (await arrivals(page)).length;
    turn = await ask(page, "go home");
    arr = (await arrivals(page)).slice(n0).filter((a) => a.id);
    check("an action with no control to point at still runs, and the cursor stays put",
          turn.entries.some((e) => e.kind === "did" && e.name === "go_home") && arr.length === 0 && (await page.evaluate(() => Mantis.actions.state().home)) === 1, [turn.entries, arr]);

    const list = await page.evaluate(() => {
      const ex = document.querySelectorAll("#mantisChat .mantis-ex");
      return { n: ex.length, last: ex.length ? ex[ex.length - 1].querySelector(".mantis-ask").textContent : "" };
    });
    check("the last few exchanges stay in view above the input (three at most)", list.n === 3 && list.last === "go home", list);

    await docked(page).catch(() => {});
    s = await page.evaluate(() => Object.assign(Mantis.cursor.state(), { w: innerWidth, h: innerHeight, sx: scrollX, sy: scrollY }));
    check("afterwards the cursor goes back to its corner by itself and takes taps again", s.docked && s.interactive && s.x - s.sx < s.w * 0.25 && s.y - s.sy < s.h * 0.15, s);

    /* ---------- the input steps aside when the control is under it ---------- */
    await page.evaluate(() => { window.scrollTo(0, 0); Mantis.agent.openLedger(false); Mantis.chat.open(); });
    await sleep(200);
    const under = await page.evaluate(() => {                    // the Depth switch is on screen already, and the input lies over it
      const a = document.getElementById("mantisChat").getBoundingClientRect(), el = document.getElementById("dvDepth"), b = el.getBoundingClientRect();
      const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return { over: a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top, covered: !!top && !!top.closest("#mantisChat"), onScreen: b.top > 60 && b.bottom < innerHeight - 60 };
    });
    n0 = (await arrivals(page)).length;
    turn = await ask(page, "set depth off");
    arr = (await arrivals(page)).slice(n0);
    const landed = arr.find((a) => a.id === "dvDepth");
    await page.waitForFunction(() => Mantis.cursor.state().docked && !Mantis.cursor.state().flying, null, { timeout: 20000 }).catch(() => {});
    await sleep(300);
    const back = await page.evaluate(() => ({ open: Mantis.chat.isOpen, focus: document.activeElement.className, depth: document.getElementById("dvDepth").checked }));
    check("a control that lies under the open input: the input steps aside before the cursor lands, so the control is seen changing, and comes back when the cursor is home",
          under.over && under.covered && under.onScreen && !!landed && landed.inside && landed.chatOpen === false && landed.uncovered === true && back.depth === false &&
          back.open === true && /mantis-input/.test(back.focus), [under, landed, back]);
    n0 = (await arrivals(page)).length;
    turn = await ask(page, "view from above");
    arr = (await arrivals(page)).slice(n0);
    const stayed = arr.find((a) => a.id === "dvView");
    check("a control that is not under the input: the input stays open", !!stayed && stayed.chatOpen === true && stayed.uncovered === true && stayed.inside, stayed);

    /* ---------- the open ledger steps aside in the same way ---------- */
    await docked(page).catch(() => {});
    await page.evaluate(() => { Mantis.chat.close(); Mantis.agent.openLedger(); });
    await sleep(150);
    const laid = await page.evaluate(() => {                     // bring the Objects switch under the open ledger
      const body = document.querySelector(".mantis-ledger-body").getBoundingClientRect(), el = document.getElementById("dvObjects");
      window.scrollBy(0, el.getBoundingClientRect().top - (body.top + 90));
      const b = el.getBoundingClientRect(), top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return { covered: !!top && !!top.closest(".mantis-ledger"), open: Mantis.agent.ledgerOpen, was: el.checked };
    });
    n0 = (await arrivals(page)).length;
    turn = await page.evaluate(async () => JSON.parse(JSON.stringify(await Mantis.agent.handle("set objects on"))));
    arr = (await arrivals(page)).slice(n0);
    const lo = arr.find((a) => a.id === "dvObjects");
    const tallies = await page.evaluate(() => ({ open: Mantis.agent.ledgerOpen, did: document.querySelector(".mantis-tally-did").textContent, objects: document.getElementById("dvObjects").checked }));
    check("a control that lies under the open ledger: the ledger folds to its button before the cursor lands, so the control is seen changing",
          laid.covered && laid.open && laid.was === false && !!lo && lo.inside && lo.ledgerOpen === false && lo.uncovered === true && tallies.objects === true && /done/.test(tallies.did), [laid, lo, tallies]);
    await page.evaluate(() => window.scrollTo(0, 0));

    /* ====================== keys ====================== */
    await page.evaluate(() => Mantis.chat.open());
    await page.locator("#mantisChat .mantis-input").focus();
    await page.keyboard.press("Escape");
    o = await page.evaluate(() => ({ open: Mantis.chat.isOpen, shown: document.getElementById("mantisChat").getBoundingClientRect().height > 0, bubble: !!Mantis.cursor.state().saying }));
    check("Escape closes the input (and the bubble)", !o.open && !o.shown && !o.bubble, o);
    await page.keyboard.press("/");
    o = await page.evaluate(() => ({ open: Mantis.chat.isOpen, value: document.querySelector("#mantisChat .mantis-input").value, focus: document.activeElement.className }));
    check("'/' opens the input when no field has the focus (and the slash is not typed into it)", o.open && o.value === "" && /mantis-input/.test(o.focus), o);
    await page.keyboard.press("Escape");
    o = await page.evaluate(() => ({ open: Mantis.chat.isOpen, focus: document.activeElement.className, role: document.getElementById("mantisChat").getAttribute("role") }));
    check("Escape gives the focus back to what opened the input (here the cursor), not to the top of the page; the input is a labelled region, not a dialog that would have to hold the focus",
          !o.open && /mantis-cursor/.test(o.focus) && o.role === "region", o);
    await page.evaluate(() => Mantis.agent.openLedger());
    await page.keyboard.press("Escape");
    o = { closed: await page.evaluate(() => !Mantis.agent.ledgerOpen) };
    await page.evaluate(() => { Mantis.agent.openLedger(); Mantis.chat.open(); document.querySelector(".mantis-ledger .mantis-copy").focus(); });
    await page.keyboard.press("Escape");
    Object.assign(o, await page.evaluate(() => ({ ledger: Mantis.agent.ledgerOpen, chat: Mantis.chat.isOpen, focus: document.activeElement.className })));
    await page.keyboard.press("Escape");
    o.chatAfter = await page.evaluate(() => Mantis.chat.isOpen);
    check("Escape folds the open ledger: at once when the focus is in it (the focus goes to its button and the input stays), otherwise once the input is closed",
          o.closed && o.ledger === false && o.chat === true && /mantis-ledger-head/.test(o.focus) && o.chatAfter === false, o);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator("#dvFind").click();
    await page.keyboard.type("a/b");
    o = await page.evaluate(() => ({ open: Mantis.chat.isOpen, value: document.getElementById("dvFind").value }));
    check("'/' typed into one of the page's own fields is just a slash", !o.open && o.value === "a/b", o);
    await page.locator("#dvFind").fill("");
    await page.evaluate(() => document.activeElement.blur());

    /* ====================== an outside agent, through the server's MCP endpoint ====================== */
    await docked(page).catch(() => {});
    await page.evaluate(() => { document.getElementById("dvHands").checked = true; Mantis.link._listen(true); });
    await page.waitForFunction(() => window.__dvListening === true, null, { timeout: 10000 });
    n0 = (await arrivals(page)).length;
    let led0 = await page.evaluate(() => Mantis.agent.ledger.length);
    let mcp = await mcpDo(token, "set_hands", { on: false });
    let rem = await page.evaluate((n) => {
      const e = Mantis.agent.ledger.slice(n), tn = Mantis.agent.turns[Mantis.agent.turns.length - 1];
      return { entries: JSON.parse(JSON.stringify(e)), hands: document.getElementById("dvHands").checked, label: Mantis.cursor.state().label,
               flag: document.querySelector(".mantis-flag .mantis-name").textContent, source: tn.source };
    }, led0);
    arr = (await arrivals(page)).slice(n0).filter((a) => a.id);
    check("an outside agent calls mantis_do on the server's MCP endpoint: the cursor flies to the control, the page does it, and the agent is told 'Done'",
          mcp.status === 200 && mcp.isError === false && /^Done: Hands is off/.test(mcp.text) && rem.hands === false &&
          arr.length === 1 && arr[0].id === "dvHands" && arr[0].inside && arr[0].checked === true, [mcp, rem, arr]);
    check("while that agent is driving the cursor is labelled 'Outside agent \u00b7 via MCP'",
          rem.label === "Outside agent \u00b7 via MCP" && rem.flag === "Outside agent \u00b7 via MCP" && arr[0] && arr[0].label === "Outside agent \u00b7 via MCP", rem);
    await page.evaluate(() => Mantis.agent.openLedger());
    let line = await page.evaluate(() => { const all = document.querySelectorAll(".mantis-ledger .mantis-entry.mantis-did"); return all[all.length - 1].innerText; });
    check("the ledger line for it is marked 'asked through the MCP endpoint'",
          rem.entries.length === 1 && rem.entries[0].kind === "did" && rem.entries[0].name === "set_hands" && rem.entries[0].by === "remote" && rem.source === "remote" &&
          /set_hands/.test(line) && /asked through the MCP endpoint/.test(line), [rem.entries, line]);
    await sleep(400);
    await shot(page, "dev-remote.png");

    await page.evaluate(() => { Mantis.agent.openLedger(false); Mantis.chat.close(); });   // as a person would have it: nothing open
    await docked(page).catch(() => {});
    before = await page.evaluate(() => JSON.stringify(Mantis.actions.state()));
    led0 = await page.evaluate(() => Mantis.agent.ledger.length);
    mcp = await mcpDo(token, "open_url", { url: "evil" });
    await page.waitForFunction((n) => Mantis.agent.ledger.length > n, led0, { timeout: 10000 }).catch(() => {});
    rem = await page.evaluate((n) => {
      const all = document.querySelectorAll(".mantis-ledger .mantis-entry.mantis-refused"), last = all[all.length - 1];
      return { entries: JSON.parse(JSON.stringify(Mantis.agent.ledger.slice(n))), state: JSON.stringify(Mantis.actions.state()), text: last ? last.innerText : "", seen: last ? last.getBoundingClientRect().height > 0 : false };
    }, led0);
    check("the outside agent asks for a forbidden action: the guard refuses it (the agent is told so), the ledger shows it with rule G2 and the reason, nothing changes",
          mcp.isError === true && /Refused by the guard \(G2\)/.test(mcp.text) && rem.entries.length === 1 && rem.entries[0].kind === "refused" && rem.entries[0].rule === "G2" &&
          rem.entries[0].by === "remote" && /never allowed/.test(rem.entries[0].reason) && rem.state === before && /rule G2/.test(rem.text) && /asked through the MCP endpoint/.test(rem.text) && rem.seen, [mcp, rem]);
    {
      const opened = await page.evaluate(() => ({ ledger: Mantis.agent.ledgerOpen, chat: Mantis.chat.isOpen }));
      await page.mouse.move(700, 5);                              // the pointer away from the ledger: nobody is reading it
      await sleep(13000);
      const later = await page.evaluate(() => Mantis.agent.ledgerOpen);
      check("with the input closed a refusal opens the ledger by itself, and the ledger folds again after 12 s (it does not stay over the page on later turns)",
            opened.ledger === true && opened.chat === false && later === false, [opened, later]);
    }
    await page.evaluate(() => Mantis.link._listen(false));

    led0 = await page.evaluate(() => Mantis.agent.ledger.length);
    const direct = await page.evaluate(async () => {
      const a = await Mantis.agent.remote({ id: 901, kind: "do", name: "set_confidence", args: { value: 0.5 } });
      const b = await Mantis.agent.remote({ id: 902, kind: "refused", name: "delete_files", args: { path: "x" }, rule: "G2", reason: "actions named like 'delete' are never allowed" });
      const c = await Mantis.agent.remote({ id: 903, kind: "do", name: "set_confidence", args: { value: 7 } });
      const d = await Mantis.agent.remote({ id: 904, kind: "sing" });
      return { a: a, b: b, c: c, d: d, conf: document.getElementById("dvConf").value };
    });
    const dl = await page.evaluate((n) => JSON.parse(JSON.stringify(Mantis.agent.ledger.slice(n))), led0);
    check("Mantis.agent.remote(ev) by hand: 'do' returns {ok: true, detail}, 'refused' writes the rule and reason, a 'do' the page will not take returns {ok: false}, anything else is ignored",
          direct.a.ok === true && /Confidence is 0.50/.test(direct.a.detail) && direct.conf === "0.5" && direct.b.ok === false && direct.c.ok === false && /range/.test(direct.c.detail) && direct.d.ok === false &&
          dl.length === 3 && dl.map((e) => e.kind).join() === "did,refused,refused" && dl[1].rule === "G2" && dl[2].rule === "G6" && dl.every((e) => e.by === "remote"), [direct, dl]);
    turn = await ask(page, "set hands on");
    s = await page.evaluate(() => ({ label: Mantis.cursor.state().label, source: Mantis.agent.turns[Mantis.agent.turns.length - 1].source }));
    check("when the person asks next, the cursor is 'Mantis \u00b7 AI' again and the turn is theirs", s.label === "Mantis \u00b7 AI" && s.source === "you" && turn.entries.some((e) => e.kind === "did" && !e.by), s);

    /* ====================== looking at the picture ====================== */
    const bodies = [], looks = [];
    page.on("request", (r) => { if (r.method() === "POST" && /\/mantis\/chat$/.test(r.url())) { try { bodies.push(JSON.parse(r.postData())); } catch (e) { bodies.push(null); } } });
    const visionStub = async (route) => {                        // the keyword stand-in has no vision model: the test answers for one
      if (route.request().method() !== "POST") { await route.continue(); return; }
      looks.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": ORIGIN },
                            body: JSON.stringify({ answer: "A green square on a dark table.", ms: 321, model: "vision-stub", tokens_per_s: 12.5 }) });
    };
    await page.route(SERVER + "/mantis/look", visionStub);
    const seeChip = () => page.evaluate(() => [...document.querySelectorAll("#mantisChat .mantis-chip")].map((b) => b.textContent).includes("what do you see?"));
    await page.evaluate(() => Mantis.chat.open());
    const chipWithout = await seeChip();
    await page.evaluate(() => { Mantis.link.status.info.vision_model = "vision-stub"; });
    turn = await ask(page, "what do you see?");
    let saidE = turn.entries.find((e) => e.kind === "said");
    let bub = await page.evaluate(() => ({ bubble: Mantis.cursor.state().saying, list: [...document.querySelectorAll("#mantisChat .mantis-entry.mantis-said")].map((x) => x.innerText).pop() || "" }));
    const chipWith = await seeChip();
    check("with a vision model on the server (answered by the test), 'what do you see?' sends the current frame to /mantis/look and says the answer in the input's list: ledger kind 'said', with its ms",
          looks.length === 1 && typeof looks[0].image_b64 === "string" && looks[0].image_b64.length > 100 && !/^data:/.test(looks[0].image_b64) && looks[0].question === "what do you see?" &&
          bodies.length === 0 && turn.entries.length === 1 && !!saidE && saidE.detail === "A green square on a dark table." && saidE.ms === 321 && saidE.via === "look" &&
          /A green square on a dark table\./.test(bub.list) && bub.bubble === "" && turn.mode === "vision" && turn.round_ms >= 0, [looks.length, bodies.length, turn.entries, bub]);
    check("the 'what do you see?' example is offered only while the server can look at the picture", chipWithout === false && chipWith === true, [chipWithout, chipWith]);
    turn = await ask(page, "look around");
    check("'look around' names an action of the page, so it is an ordinary turn (the arm sweeps), not a question for the vision model",
          looks.length === 1 && bodies.length === 1 && turn.entries.some((e) => e.kind === "did" && e.name === "look_around") && (await page.evaluate(() => Mantis.actions.state().sweeps)) === 1, [looks.length, bodies.length, turn.entries]);
    await page.evaluate(() => { Mantis.link.status.info.vision_model = null; });
    await page.unroute(SERVER + "/mantis/look", visionStub);
    bodies.length = 0;

    /* ---------- the camera frame goes along with a chat turn only when asked and only to a model that takes pictures ---------- */
    const blind = await ask(page, "what do you see");
    await page.evaluate(() => { Mantis.link.status.info.model_capabilities = ["vision"]; });
    await ask(page, "what do you see");
    await ask(page, "set depth on");
    await page.evaluate(() => { Mantis.link.status.info.model_capabilities = []; });
    check("with nothing on the server that can see, 'what do you see' is answered by the page itself (no vision model; nothing is sent); " +
          "image_b64 goes along only for such a request and only when the chat model accepts images",
          looks.length === 1 && bodies.length === 2 && blind.entries.length === 1 && /no vision model/.test(blind.entries[0].detail) &&
          typeof bodies[0].image_b64 === "string" && bodies[0].image_b64.length > 100 && !/^data:/.test(bodies[0].image_b64) && !bodies[1].image_b64,
          [blind.entries, bodies.map((b) => b && (b.image_b64 ? b.image_b64.length : 0))]);
    const h = bodies[1] ? bodies[1].history : [];
    check("each request carries a short history (at most 6 turns) and the page's manifest and state",
          Array.isArray(h) && h.length > 0 && h.length <= 12 && h[h.length - 2].role === "user" && h[h.length - 1].role === "assistant" &&
          !!bodies[1].manifest && !!bodies[1].state, h.length);

    /* ---------- a server that sends more actions than the policy allows ---------- */
    const tooMany = async (route) => {
      if (route.request().method() !== "POST") { await route.continue(); return; }
      const resp = await route.fetch(), json = await resp.json();
      json.actions = [0, 1, 2, 3, 4, 5].map((i) => ({ name: "set_hands", args: { on: i % 2 === 1 }, rule: "G0", reason: "allowed" }));
      json.denied = []; json.reply = "Done, all six.";
      await route.fulfill({ response: resp, json: json });
    };
    await page.route(SERVER + "/mantis/chat", tooMany);
    await page.evaluate(() => { Mantis.link.status.info.policy.max_actions_per_turn = 99; });
    turn = await ask(page, "hands, six times");
    await page.unroute(SERVER + "/mantis/chat", tooMany);
    await page.evaluate(() => { Mantis.link.status.info.policy.max_actions_per_turn = 4; });
    check("a server that claims 99 actions a turn and sends 6: the page carries out 4 and refuses the rest itself (rule G9, checked by the page)",
          turn.entries.filter((e) => e.kind === "did").length === 4 &&
          turn.entries.filter((e) => e.kind === "refused" && e.rule === "G9" && e.checked === "page" && /more than 4 actions/.test(e.reason)).length === 2, turn.entries);

    /* ---------- the round trip is the network's, not the page's own stalls ---------- */
    await page.evaluate(() => {
      window.__chat = Mantis.link.chat;
      Mantis.link.chat = async (req) => { const r = await window.__chat(req); const end = performance.now() + 1500; while (performance.now() < end) { /* the page is busy */ } return r; };
    });
    turn = await ask(page, "set depth on");
    await sleep(1200);
    const stall = await page.evaluate((id) => { Mantis.link.chat = window.__chat; const tn = Mantis.agent.turns.find((x) => x.id === id); return { round: tn.round_ms, server: tn.timing && tn.timing.total_ms, speed: Mantis.agent.speed.round_ms }; }, turn.id);
    check("the round trip is the browser's network timing: with the page held up 1.5 s after the answer arrived it still reads under 1 s",
          stall.round < 1000 && stall.speed === stall.round, stall);

    /* ====================== errors, said plainly at the cursor ====================== */
    await page.evaluate(([u, k]) => Mantis.link._set(u, k), ["http://127.0.0.1:" + DEAD_PORT, token]);
    turn = await ask(page, "set depth off");
    /* the input had stepped aside for the Depth switch, which lies under it: opening it again brings the cursor home,
       and a cursor in flight speaks when it lands */
    await page.waitForFunction(() => !Mantis.cursor.state().flying && !!Mantis.cursor.state().saying, null, { timeout: 5000 }).catch(() => {});
    let err = turn.entries.find((e) => e.kind === "error");
    bub = await page.evaluate(() => ({ text: Mantis.cursor.state().saying, cls: (document.querySelector("#mantisLayer .mantis-bubble") || {}).className || "", depth: document.getElementById("dvDepth").checked, busy: Mantis.cursor.state().busy }));
    check("a server that cannot be reached: a plain message at the cursor and in the ledger, nothing pressed, no 'thinking' left behind",
          !!err && /reach the agent server/i.test(err.detail) && /reach the agent server/i.test(bub.text) && /mantis-error/.test(bub.cls) && bub.depth === true && bub.busy === false && turn.entries.length === 1, [turn.entries, bub]);
    await page.evaluate(([u, k]) => Mantis.link._set(u, k), [SERVER, token]);
    turn = await ask(page, "set depth off");
    check("after a failure the next request works again", turn.entries.some((e) => e.kind === "did") && !(await page.evaluate(() => document.getElementById("dvDepth").checked)), turn.entries);
    const coded = await page.evaluate(async () => {
      const real = Mantis.link.chat, out = {};
      for (const code of ["network", "timeout", "token", "not_connected"]) {
        Mantis.link.chat = () => Promise.reject(Object.assign(new Error("x"), { name: "LinkError", code: code }));
        const tn = await Mantis.agent.handle("set depth on");
        out[code] = tn.entries.map((e) => e.kind + ": " + e.detail).join(" | ");
      }
      Mantis.link.chat = real;
      return out;
    });
    check("errors as mantis/link.js labels them (code network, timeout, token, not_connected) are each said in plain words",
          /^error: Could not reach the agent server/.test(coded.network) && /^error: Could not reach the agent server/.test(coded.timeout) &&
          /^error: The agent server did not accept the token/.test(coded.token) && /^error: No agent server is connected/.test(coded.not_connected), coded);

    /* ====================== themes ====================== */
    await page.evaluate(() => { document.documentElement.setAttribute("data-theme", "dark"); Mantis.agent.openLedger(); Mantis.chat.open(); });
    await sleep(300);
    const colours = () => page.evaluate(() => {
      const css = (sel, prop) => { const e = document.querySelector(sel); return e ? getComputedStyle(e)[prop] : ""; };
      return { chatBg: css("#mantisChat", "backgroundColor"), chatInk: css("#mantisChat .mantis-ask", "color"), field: css("#mantisChat .mantis-input", "color"),
               fieldBg: css("#mantisChat .mantis-input", "backgroundColor"), did: css(".mantis-ledger .mantis-did .mantis-tag", "color"),
               refused: css(".mantis-ledger .mantis-refused .mantis-tag", "color"), ledgerBg: css(".mantis-ledger-body", "backgroundColor"),
               why: css(".mantis-ledger .mantis-did .mantis-why", "color"), flag: css(".mantis-flag", "backgroundColor"), flagInk: css(".mantis-flag", "color"),
               chip: css("#mantisChat .mantis-chip", "color"), chipBg: css("#mantisChat .mantis-chip", "backgroundColor"), stat: css("#mantisChat .mantis-speed", "color"),
               statB: css("#mantisChat .mantis-stat b", "color"), guard: css(".mantis-guard-line", "color"), link: css(".mantis-guard-line a", "color"),
               by: css(".mantis-ledger .mantis-by", "color"), copy: css(".mantis-ledger .mantis-copy", "color"), copyBg: css(".mantis-ledger .mantis-copy", "backgroundColor") };
    });
    const readable = (c) => ({ field: ratio(c.field, c.fieldBg), did: ratio(c.did, c.ledgerBg), refused: ratio(c.refused, c.ledgerBg), why: ratio(c.why, c.ledgerBg), flag: ratio(c.flagInk, c.flag),
                               chip: ratio(c.chip, c.chipBg), stat: ratio(c.stat, c.chatBg), statB: ratio(c.statB, c.chatBg), guard: ratio(c.guard, c.ledgerBg), link: ratio(c.link, c.ledgerBg),
                               by: ratio(c.by, c.ledgerBg), copy: ratio(c.copy, c.copyBg) });
    let c = await colours(), r = readable(c);
    check("dark theme: the panels turn dark and every kind of text keeps a contrast of 4.5 to 1 or better",
          lum(c.chatBg) < 0.05 && lum(c.ledgerBg) < 0.05 && Object.values(r).every((v) => v >= 4.5), [c, r]);
    await shot(page, "dev-dark.png");
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await sleep(200);
    c = await colours(); r = readable(c);
    check("light theme: the same texts keep a contrast of 4.5 to 1 or better", lum(c.chatBg) > 0.8 && Object.values(r).every((v) => v >= 4.5), [c, r]);
    await ctx.close();

    /* ====================== a wrong token ====================== */
    const tctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const tpage = await tctx.newPage();
    tpage.on("pageerror", (e) => pageErrors.push(e.message));
    await tpage.goto(PAGE + "#u=" + SERVER + "&k=" + token);
    await tpage.waitForFunction(() => window.Mantis && Mantis.link.status.connected && Mantis.cursor.state().docked, null, { timeout: 15000 });
    await tpage.evaluate(() => Mantis.link._set(null, "not-the-token-not-the-token-xx"));
    turn = await ask(tpage, "set depth off");
    err = turn.entries.find((e) => e.kind === "error");
    bub = await tpage.evaluate(() => ({ text: Mantis.cursor.state().saying, cls: (document.querySelector("#mantisLayer .mantis-bubble") || {}).className || "", depth: document.getElementById("dvDepth").checked }));
    check("a wrong token (401): a plain message at the cursor and in the ledger, nothing pressed",
          !!err && /token/i.test(err.detail) && /token/i.test(bub.text) && /mantis-error/.test(bub.cls) && bub.depth === true && turn.entries.length === 1, [turn.entries, bub]);
    await tctx.close();
    /* Whether the page's next request then works depends on which connection the browser picks for it, so the test
       asks the server directly instead. */
    const pair = await twoOnOneConnection(token);
    checkKnown("the server, after answering 401 to a request with a wrong token, serves the next request on the same connection",
               /^HTTP\/1\.1 401/.test(pair[0] || "") && /^HTTP\/1\.1 200/.test(pair[1] || ""),
               "server/mantis_server.py answers 401 (and 413) before it has read the request body, so the unread body is taken for the start of the next request on the kept-alive connection. " +
               "That request gets '400 Bad request syntax' with no CORS headers, which a page sees as a failed fetch: after a wrong token the next request can fail once however right its token is",
               pair);

    /* ====================== voice, with stand-ins for the browser's speech services ====================== */
    const vctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await vctx.addInitScript(() => {
      window.__spoken = [];
      class FakeRecognition {
        start() {
          window.__recStarted = (window.__recStarted || 0) + 1;
          const result = (text, isFinal) => ({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: isFinal })] });
          setTimeout(() => this.onresult && this.onresult(result("set depth", false)), 150);
          setTimeout(() => { window.__interim = document.querySelector("#mantisChat .mantis-input").value; this.onresult && this.onresult(result("set depth off", true)); }, 500);
        }
        stop() { setTimeout(() => this.onend && this.onend(), 10); }
        abort() { setTimeout(() => this.onend && this.onend(), 10); }
      }
      window.SpeechRecognition = FakeRecognition;
      window.webkitSpeechRecognition = FakeRecognition;
      window.SpeechSynthesisUtterance = function (text) { this.text = text; };
      Object.defineProperty(window, "speechSynthesis", { configurable: true, value: { speak: (u) => window.__spoken.push(u.text), cancel: () => {} } });
    });
    const vpage = await vctx.newPage();
    vpage.on("pageerror", (e) => pageErrors.push(e.message));
    await vpage.goto(PAGE + "#u=" + SERVER + "&k=" + token);
    await vpage.waitForFunction(() => window.Mantis && Mantis.link.status.connected && Mantis.cursor.state().docked, null, { timeout: 15000 });
    const hash = await vpage.evaluate(() => location.hash + "|" + document.getElementById("dvToken").value);
    await vpage.evaluate(() => Mantis.chat.open());
    let v = await vpage.evaluate(() => ({ mic: !document.querySelector("#mantisChat .mantis-mic").hidden, speak: document.querySelector("#mantisChat .mantis-speak").getAttribute("aria-pressed") }));
    await vpage.locator("#mantisChat .mantis-mic").click();
    const listening = await vpage.evaluate(() => ({ pressed: document.querySelector("#mantisChat .mantis-mic").getAttribute("aria-pressed"), hint: document.querySelector("#mantisChat .mantis-hint").textContent }));
    await vpage.waitForFunction(() => Mantis.agent.turns.length === 1 && !Mantis.agent.turns[0].running, null, { timeout: 20000 }).catch(() => {});
    const heard = await vpage.evaluate(() => ({ interim: window.__interim, text: Mantis.agent.turns[0] && Mantis.agent.turns[0].text, depth: document.getElementById("dvDepth").checked,
                                               pressed: document.querySelector("#mantisChat .mantis-mic").getAttribute("aria-pressed"), spoken: window.__spoken.length }));
    check("the microphone: press to listen, the words appear in the field as they are heard, the final result is sent",
          v.mic && listening.pressed === "true" && /Listening/.test(listening.hint) && heard.interim === "set depth" && heard.text === "set depth off" && heard.depth === false && heard.pressed === "false", [v, listening, heard]);
    check("replies are not read aloud unless the speaker button is on (it starts off)", v.speak === "false" && heard.spoken === 0, [v, heard]);
    await vpage.locator("#mantisChat .mantis-speak").click();
    await ask(vpage, "set depth on");
    const spoken = await vpage.evaluate(() => ({ on: document.querySelector("#mantisChat .mantis-speak").getAttribute("aria-pressed"), said: window.__spoken.slice() }));
    check("with the speaker button on, the reply is read aloud", spoken.on === "true" && spoken.said.length === 1 && spoken.said[0].length > 0, spoken);
    check("the test page takes the server link out of the address bar and does not leave the token in its field", hash === "|", hash);
    await vctx.close();

    const nctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await nctx.addInitScript(() => { delete window.SpeechRecognition; delete window.webkitSpeechRecognition; Object.defineProperty(window, "webkitSpeechRecognition", { value: undefined }); Object.defineProperty(window, "SpeechRecognition", { value: undefined }); });
    const npage = await nctx.newPage();
    npage.on("pageerror", (e) => pageErrors.push(e.message));
    await npage.goto(PAGE);
    await npage.waitForFunction(() => window.Mantis && Mantis.chat, null, { timeout: 15000 });
    await npage.evaluate(() => Mantis.chat.open());
    v = await npage.evaluate(() => { const m = document.querySelector("#mantisChat .mantis-mic"); return { hidden: m.hidden, width: m.getBoundingClientRect().width, hint: document.querySelector("#mantisChat .mantis-hint").textContent }; });
    check("where the browser has no speech recognition the microphone button is not shown, and a quiet line says voice needs a browser that has it",
          v.hidden && v.width === 0 && /^Voice input needs a browser with speech recognition/.test(v.hint), v);
    await nctx.close();

    /* a recognition service that never answers: listening must not stay on for ever */
    const sctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await sctx.addInitScript(() => {
      class SilentRecognition { start() { window.__silentStarted = true; } stop() { setTimeout(() => this.onend && this.onend(), 10); } abort() { setTimeout(() => this.onend && this.onend(), 10); } }
      window.SpeechRecognition = SilentRecognition;
      window.webkitSpeechRecognition = SilentRecognition;
    });
    const spage = await sctx.newPage();
    spage.on("pageerror", (e) => pageErrors.push(e.message));
    await spage.goto(PAGE);
    await spage.waitForFunction(() => window.Mantis && Mantis.chat && Mantis.cursor.state().docked, null, { timeout: 15000 });
    await spage.evaluate(() => Mantis.chat.open());
    await spage.locator("#mantisChat .mantis-mic").click();
    const hearing = await spage.evaluate(() => ({ pressed: document.querySelector("#mantisChat .mantis-mic").getAttribute("aria-pressed"), hint: document.querySelector("#mantisChat .mantis-hint").textContent }));
    await sleep(8800);
    const silent = await spage.evaluate(() => ({ pressed: document.querySelector("#mantisChat .mantis-mic").getAttribute("aria-pressed"), hint: document.querySelector("#mantisChat .mantis-hint").textContent, started: window.__silentStarted }));
    check("a speech service that never answers: after 8 s of hearing nothing the microphone stops and says so, instead of 'Listening\u2026' for ever",
          hearing.pressed === "true" && /Listening/.test(hearing.hint) && silent.started === true && silent.pressed === "false" && /^Heard nothing/.test(silent.hint), [hearing, silent]);
    await sctx.close();

    /* ====================== reduced motion ====================== */
    const rctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    await rctx.addInitScript(TRACK);
    const rpage = await rctx.newPage();
    rpage.on("pageerror", (e) => pageErrors.push(e.message));
    await rpage.goto(PAGE + "#u=" + SERVER + "&k=" + token);
    await rpage.waitForFunction(() => window.Mantis && Mantis.link.status.connected && Mantis.cursor.state().docked, null, { timeout: 15000 });
    await sleep(1500);
    const calm = await rpage.evaluate(() => {
      const f = window.__track, s = Mantis.cursor.state(), xs = f.map((q) => q.x), ys = f.map((q) => q.y);
      return { frames: f.length, spread: Math.round(Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys)), first: f[0], x: s.x - scrollX, y: s.y - scrollY,
               anim: getComputedStyle(Mantis.cursor.el).animationName, focus: document.activeElement === document.body };
    });
    check("with reduced motion the cursor does not move on load: from its first frame it is at rest in the top left corner (no glide), and it takes no focus",
          calm.frames >= 5 && calm.spread < 1 && calm.first.o === 1 && Math.abs(calm.first.x - calm.x) < 1 && Math.abs(calm.first.y - calm.y) < 1 && calm.y < 60 && calm.anim === "none" && calm.focus, calm);
    const quick = await rpage.evaluate(async () => {
      const anim = getComputedStyle(Mantis.cursor.el.querySelector("svg")).animationName;   // at rest it would be breathing
      Mantis.cursor.busy(true);
      const halo = getComputedStyle(Mantis.cursor.el, "::before"), still = { name: halo.animationName, opacity: +halo.opacity };
      Mantis.cursor.busy(false);
      const t0 = performance.now();
      const ok = await Mantis.cursor.moveTo(document.getElementById("dvLook"), { note: "Look around" });
      const ms = performance.now() - t0, c = Mantis.cursor.state(), r = document.getElementById("dvLook").getBoundingClientRect();
      return { ok: ok, ms: Math.round(ms), inside: c.x - scrollX > r.left && c.x - scrollX < r.right && c.y - scrollY > r.top && c.y - scrollY < r.bottom, anim: anim, saying: c.saying, halo: still };
    });
    turn = await ask(rpage, "look around");
    check("with reduced motion the cursor moves at once instead of flying, 'thinking' is a still halo instead of a pulse, and a turn still works",
          quick.ok && quick.ms < 250 && quick.inside && quick.anim === "none" && quick.saying === "Look around" && quick.halo.name === "none" && quick.halo.opacity > 0.1 &&
          turn.entries.some((e) => e.kind === "did" && e.name === "look_around") && (await rpage.evaluate(() => Mantis.actions.state().sweeps)) === 1, [quick, turn.entries]);
    await rctx.close();

    /* ====================== a laptop-sized window: 1440 x 860 ====================== */
    const dctx = await browser.newContext({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: 2 });
    await dctx.addInitScript(TRACK);
    const dpage = await dctx.newPage();
    dpage.on("pageerror", (e) => pageErrors.push(e.message));
    await dpage.goto(PAGE + "#u=" + SERVER + "&k=" + token);
    await dpage.waitForFunction(() => window.Mantis && Mantis.link.status.connected && Mantis.cursor.state().docked && !Mantis.cursor.state().flying, null, { timeout: 15000 });
    await entered(dpage);
    await sleep(1500);
    const alive = await dpage.evaluate(() => {
      const f = window.__track, s = Mantis.cursor.state(), x = s.x - scrollX, y = s.y - scrollY;
      const home = (q) => Math.abs(q.x - x) < 0.5 && Math.abs(q.y - y) < 0.5;
      const i = f.findIndex(home), after = f.slice(i);
      return { frames: f.length, first: f[0], rest: { x: x, y: y }, ms: i > 0 ? Math.round(f[i].t - f[0].t) : null, still: i > 0 && after.every(home),
               moved: f.slice(0, Math.max(0, i)).filter((q) => !home(q)).length, interactive: s.interactive, focus: document.activeElement === document.body };
    });
    check("on load, once, a sign of life: the cursor glides in from just off the top left edge to its resting place in under a second, then stays still; it takes no focus",
          alive.frames >= 10 && alive.first.x < alive.rest.x - 30 && alive.first.y < alive.rest.y - 30 && alive.first.o < 0.5 && alive.moved >= 3 &&
          alive.ms > 300 && alive.ms < 1000 && alive.still && alive.interactive && alive.focus, alive);
    let bx = await dpage.evaluate(BOXES);
    check("1440 x 860, at rest: only the cursor (top left corner) and the ledger's button (bottom left corner) are on the page, and both are small",
          bx.chat === null && bx.body === null && bx.cursor.l >= 0 && bx.cursor.r < 240 && bx.cursor.t >= 0 && bx.cursor.b < 60 && bx.head.r < 240 && bx.head.t > bx.h - 60 && bx.head.h < 44, bx);
    await ask(dpage, "set depth off");
    await ask(dpage, 'call open_url({"url":"evil"})');
    await dpage.evaluate(() => { Mantis.chat.open(); Mantis.agent.openLedger(); });
    await docked(dpage).catch(() => {});                          // the cursor goes home from the control it pressed
    await sleep(250);
    bx = await dpage.evaluate(BOXES);
    const chipsFit = await dpage.evaluate(() => { const pr2 = document.getElementById("mantisChat").getBoundingClientRect(); return [...document.querySelectorAll("#mantisChat .mantis-chip")].every((b) => { const q = b.getBoundingClientRect(); return q.left >= pr2.left && q.right <= pr2.right && q.height >= 22; }); });
    check("1440 x 860, input and ledger both open: the input under the cursor (top left), the ledger above its button (bottom left), each under 400 px wide (the rest of the window stays clear), and none of the four touches another",
          !!bx.chat && !!bx.body && bx.chat.w <= 372 && bx.body.w <= 392 && bx.chat.r < 400 && bx.body.r < 400 && bx.chat.t > bx.cursor.b && bx.chat.t - bx.cursor.b < 20 &&
          bx.body.t > 0 && bx.body.b <= bx.head.t && apart(bx.chat, bx.body) && apart(bx.chat, bx.cursor) && apart(bx.chat, bx.head) && apart(bx.body, bx.cursor) && chipsFit, bx);
    await shot(dpage, "dev-1440.png");
    await dctx.close();

    /* ====================== a phone-sized window: 390 x 844 ====================== */
    const pctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const ppage = await pctx.newPage();
    ppage.on("pageerror", (e) => pageErrors.push(e.message));
    await ppage.goto(PAGE + "#u=" + SERVER + "&k=" + token);
    await ppage.waitForFunction(() => window.Mantis && Mantis.link.status.connected && Mantis.cursor.state().docked && !Mantis.cursor.state().flying, null, { timeout: 15000 });
    await entered(ppage);
    bx = await ppage.evaluate(BOXES);
    check("390 x 844, at rest: the cursor in the top left corner and the ledger's button in the bottom left, apart",
          bx.chat === null && bx.body === null && apart(bx.cursor, bx.head) && bx.cursor.l >= 0 && bx.cursor.r <= bx.w / 2 && bx.cursor.t >= 0 && bx.cursor.b < 60 &&
          bx.head.l >= 0 && bx.head.h < 48 && bx.head.t > bx.h - 80, bx);
    t = await tip(ppage);
    await ppage.touchscreen.tap(t.x + 6, t.y + 8);
    await ppage.waitForFunction(() => Mantis.chat.isOpen, null, { timeout: 5000 }).catch(() => {});
    const phone = await ppage.evaluate(() => {
      const box = (sel) => { const e = document.querySelector(sel); const q = e.getBoundingClientRect(); return { l: q.left, r: q.right, t: q.top, b: q.bottom, w: q.width, h: q.height }; };
      const chat = box("#mantisChat");
      const chipBoxes = [...document.querySelectorAll("#mantisChat .mantis-chip")].map((b) => { const q = b.getBoundingClientRect(); return { l: q.left, r: q.right, h: q.height }; });
      return { open: Mantis.chat.isOpen, w: innerWidth, h: innerHeight, chat: chat, overflow: document.documentElement.scrollWidth > innerWidth + 1,
               field: parseFloat(getComputedStyle(document.querySelector("#mantisChat .mantis-input")).fontSize), send: box("#mantisChat .mantis-send"), chips: chipBoxes };
    });
    check("on a phone-sized window a tap opens the input, it fits the width, and the field, the buttons and the chips are big enough to tap",
          phone.open && phone.chat.l >= 0 && phone.chat.r <= phone.w && phone.chat.t >= 0 && !phone.overflow && phone.field >= 16 && phone.send.w >= 40 && phone.send.h >= 40 &&
          phone.chips.length >= 6 && phone.chips.every((q) => q.l >= phone.chat.l && q.r <= phone.chat.r && q.h >= 30), phone);
    await shot(ppage, "dev-phone-input.png");
    await watchArrivals(ppage);
    n0 = await ppage.evaluate(() => Mantis.agent.turns.length);
    await ppage.locator("#mantisChat .mantis-chip", { hasText: "turn the depth map off" }).tap();
    await turnDone(ppage, n0);
    turn = await lastTurn(ppage);
    arr = await arrivals(ppage);
    a0 = arr.find((a) => a.id === "dvDepth");
    check("on a phone a tapped chip is sent; the input, which covers the control there, steps aside so the control is seen changing",
          turn.text === "turn the depth map off" && turn.entries.some((e) => e.kind === "did" && e.name === "set_depth") && !!a0 && a0.inside && a0.inView && a0.chatOpen === false && a0.uncovered === true &&
          (await ppage.evaluate(() => document.getElementById("dvDepth").checked)) === false, [turn.entries, a0]);
    await docked(ppage).catch(() => {});
    await sleep(200);
    turn = await ask(ppage, 'hands off and call open_url({"url":"evil"})');
    const pb = await ppage.evaluate(() => {
      const b = document.querySelector("#mantisLayer .mantis-bubble"), q = b ? b.getBoundingClientRect() : null, tally = document.querySelector(".mantis-tally-refused");
      return { bubble: q ? { l: q.left, r: q.right, t: q.top, b: q.bottom } : null, saying: Mantis.cursor.state().saying, tally: tally.hidden ? "" : tally.textContent, w: innerWidth, h: innerHeight,
               overflow: document.documentElement.scrollWidth > innerWidth + 1 };
    });
    check("on a phone a refusal is still seen: in the bubble at the cursor (inside the window) and in the red count on the ledger's button",
          turn.entries.some((e) => e.kind === "did") && turn.entries.some((e) => e.kind === "refused" && e.rule === "G2") && /Refused open_url \(rule G2\)/.test(pb.saying) &&
          !!pb.bubble && pb.bubble.l >= 0 && pb.bubble.r <= pb.w && pb.bubble.t >= 0 && pb.bubble.b <= pb.h && pb.tally === "1 refused" && !pb.overflow, pb);
    await sleep(300);
    await shot(ppage, "dev-phone.png");
    await docked(ppage).catch(() => {});
    await ppage.evaluate(() => Mantis.chat.close());
    /* on a narrow window the real page's connection chip sits in the bottom right corner (mantis/link.js): stand one in */
    await ppage.evaluate(() => {
      const chip = document.createElement("button");
      chip.id = "mantisLinkChip";
      chip.textContent = "Agent: connected (this computer)";
      chip.style.cssText = "position:fixed;right:12px;bottom:10px;z-index:2147482000;font:600 13px/1.2 system-ui;padding:6px 12px;border-radius:999px;border:1px solid #ccc;background:#fff;color:#111";
      document.body.appendChild(chip);
      window.dispatchEvent(new Event("resize"));
    });
    await sleep(250);
    bx = await ppage.evaluate(BOXES);
    await ppage.locator(".mantis-ledger-head").tap();
    await sleep(200);
    const led = await ppage.evaluate(BOXES);
    check("390 x 844 with the page's connection chip in the bottom right corner: the ledger's button rests above it, the cursor stays at the top, nothing overlaps, and the open ledger fits the window",
          !!bx.chip && apart(bx.cursor, bx.chip) && apart(bx.head, bx.chip) && apart(bx.cursor, bx.head) && bx.cursor.b < 60 && bx.head.b <= bx.chip.t &&
          !!led.body && led.body.l >= 0 && led.body.r <= led.w && led.body.t >= 0 && apart(led.body, led.chip), [bx, led]);
    await shot(ppage, "dev-phone-ledger.png");
    await ppage.evaluate(() => Mantis.chat.open());
    await sleep(200);
    const both = await ppage.evaluate(() => ({ chat: Mantis.chat.isOpen, ledger: Mantis.agent.ledgerOpen }));
    await ppage.locator(".mantis-ledger-head").tap();
    await sleep(200);
    const swap = await ppage.evaluate(() => ({ chat: Mantis.chat.isOpen, ledger: Mantis.agent.ledgerOpen }));
    check("on a phone the input and the open ledger never lie on top of each other: opening one folds the other away",
          both.chat === true && both.ledger === false && swap.chat === false && swap.ledger === true, [both, swap]);
    await pctx.close();

    check("no script errors on the page during the whole run", pageErrors.length === 0, pageErrors);
  } finally {
    if (browser) await browser.close().catch(() => {});
    try { process.kill(server.pid); } catch (e) { /* gone already */ }
    pages.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log("\n" + (results.length - failed) + " passed, " + failed + " failed" + (known.length ? ", " + known.length + " known issue outside these files (not counted)" : "") +
              (SHOTS ? "; screenshots in " + SHOTS : ""));
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error("FAIL  the test run itself broke: " + (e && e.stack || e)); process.exit(1); });
