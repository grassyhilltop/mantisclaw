#!/usr/bin/env node
/* End-to-end check of the agent's cursor, the input at the cursor and the ledger (mantis/cursor.js, chat.js, agent.js).

     node tests/e2e/b_agent.js

   It drives mantis/dev.html (stand-in controls, a link stand-in that really calls the server) in headless Chromium
   against the keyword stand-in for the model (MANTIS_FAKE_LLM=1), which picks the actions whose name words all appear
   in the text and lets "call some_name({...})" propose any call. The script starts both servers itself, on
   127.0.0.1, and stops them by process id when it is done. One line per check: PASS or FAIL. Exit code 1 if any failed.

   Environment: B_PAGE_PORT (8813), B_SERVER_PORT (8814), B_DEAD_PORT (8819, must have nothing listening),
   B_SHOTS (docs/img; "none" to skip the screenshots). */
"use strict";
const { chromium } = require("playwright");
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "..");
const PAGE_PORT = +(process.env.B_PAGE_PORT || 8813);
const SERVER_PORT = +(process.env.B_SERVER_PORT || 8814);
const DEAD_PORT = +(process.env.B_DEAD_PORT || 8819);
const SHOTS = process.env.B_SHOTS === "none" ? null : path.resolve(process.env.B_SHOTS || path.join(ROOT, "docs", "img"));
const PAGE = "http://127.0.0.1:" + PAGE_PORT + "/mantisclaw/mantis/dev.html";
const SERVER = "http://127.0.0.1:" + SERVER_PORT;

const results = [];
function check(name, ok, why) {
  results.push({ name: name, ok: !!ok });
  console.log((ok ? "PASS  " : "FAIL  ") + name + (!ok && why !== undefined ? "   [" + (typeof why === "string" ? why : JSON.stringify(why)) + "]" : ""));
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
async function ask(page, text, how) {
  const n = await page.evaluate(() => Mantis.agent.turns.length);
  await page.evaluate(() => Mantis.chat.open());
  const field = page.locator("#mantisChat .mantis-input");
  if (how === "type") { await field.click(); await page.keyboard.type(text); } else await field.fill(text);
  await page.keyboard.press("Enter");
  await page.waitForFunction((n0) => Mantis.agent.turns.length > n0 && !Mantis.agent.turns[Mantis.agent.turns.length - 1].running, n, { timeout: 30000 });
  return lastTurn(page);
}
function watchArrivals(page) {
  return page.evaluate(() => {
    window.__arrivals = [];
    Mantis.cursor.on("arrive", (a) => {
      const r = a.target ? a.target.getBoundingClientRect() : null;
      const vx = a.x - scrollX, vy = a.y - scrollY;
      window.__arrivals.push({
        id: a.target ? a.target.id : null, docked: a.docked,
        inside: r ? vx >= r.left - 1 && vx <= r.right + 1 && vy >= r.top - 1 && vy <= r.bottom + 1 : null,
        inView: r ? r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth : null,
        checked: a.target && "checked" in a.target ? a.target.checked : null,
        ring: !!document.querySelector("#mantisLayer .mantis-ring"),
      });
    });
  });
}
const arrivals = (page) => page.evaluate(() => window.__arrivals.slice());
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name) }); };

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
    const page = await ctx.newPage();
    page.on("pageerror", (e) => pageErrors.push(e.message));

    /* ---------- before any server is connected ---------- */
    await page.goto(PAGE);
    await page.waitForFunction(() => window.Mantis && Mantis.cursor && Mantis.cursor.state().docked && !Mantis.cursor.state().flying, null, { timeout: 15000 });
    let s = await page.evaluate(() => Object.assign(Mantis.cursor.state(), { w: innerWidth, h: innerHeight, flag: document.querySelector(".mantis-flag").textContent }));
    check("the cursor is on the page, at rest at the bottom right, labelled 'Mantis \u00b7 AI'",
          s.shown && s.docked && s.flag === "Mantis \u00b7 AI" && s.x > s.w * 0.75 && s.y > s.h * 0.85 && s.y < s.h, s);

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
               near: Math.abs(r.bottom - (c.y - scrollY)) < 40 && r.left < c.x - scrollX && r.right > c.x - scrollX,
               send: !!p.querySelector("button.mantis-send"), field: !!p.querySelector("input.mantis-input"),
               mic: !!p.querySelector("button.mantis-mic") };
    });
    check("a click on the resting cursor opens a small input right at the cursor (field, microphone, send)",
          onCursor && o.open && o.visible && o.near && o.send && o.field && o.mic && /mantis-input/.test(o.focus), o);

    let need = await page.evaluate(() => {
      const n = document.querySelector("#mantisChat .mantis-need");
      return { shown: !n.hidden && n.getBoundingClientRect().height > 0, text: n.textContent, button: !n.querySelector("button").hidden };
    });
    await page.locator("#mantisChat .mantis-need button").click();
    await page.locator("#mantisChat .mantis-input").fill("set depth off");
    await page.keyboard.press("Enter");
    await sleep(400);
    const idle = await page.evaluate(() => ({ opened: window.__dvPanelOpened || 0, turns: Mantis.agent.turns.length,
                                              kept: document.querySelector("#mantisChat .mantis-input").value, depth: document.getElementById("dvDepth").checked }));
    check("with no server the input still opens, says an agent server is needed and offers Connect (which opens the connect panel)",
          need.shown && /agent server/i.test(need.text) && need.button && idle.opened === 1, [need, idle]);
    check("with no server, sending does nothing and keeps the words in the field", idle.turns === 0 && idle.kept === "set depth off" && idle.depth === true, idle);
    await page.locator("#mantisChat .mantis-input").fill("");
    await shot(page, "dev-input-not-connected.png");
    await page.keyboard.press("Escape");

    /* ---------- connected: one allowed action ---------- */
    await page.evaluate(([u, k]) => Mantis.link.connect(u, k), [SERVER, token]);
    await watchArrivals(page);
    t = await tip(page);
    await page.mouse.click(t.x + 30, t.y + 27);                    // this time on the name tag
    await page.waitForFunction(() => Mantis.chat.isOpen, null, { timeout: 5000 }).catch(() => {});
    need = await page.evaluate(() => ({ open: Mantis.chat.isOpen, hidden: document.querySelector("#mantisChat .mantis-need").hidden }));
    check("a click on the name tag opens the input too, and the server line is gone once connected", need.open && need.hidden, need);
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
    let turn = await ask(page, "set depth off", "type");
    let arr = await arrivals(page);
    let a0 = arr.find((a) => a.id === "dvDepth");
    check("'set depth off': the cursor flew to the Depth control and landed just inside it, with a ring, before it changed",
          !!a0 && a0.inside === true && a0.checked === true && a0.ring === true, arr);
    check("'set depth off': the control changed", (await page.evaluate(() => document.getElementById("dvDepth").checked)) === false);
    let did = turn.entries.find((e) => e.kind === "did");
    check("'set depth off': Mantis.agent.ledger has did set_depth {on: false} and what was said",
          !!did && did.name === "set_depth" && did.args.on === false && turn.entries.some((e) => e.kind === "said") &&
          (await page.evaluate(() => Mantis.agent.ledger.some((e) => e.kind === "did" && e.name === "set_depth" && e.args.on === false && e.t > 0))), turn.entries);
    await page.evaluate(() => Mantis.agent.openLedger());
    let panel = await page.evaluate(() => {
      const l = document.querySelector(".mantis-ledger"), r = l.querySelector(".mantis-entry.mantis-did").getBoundingClientRect();
      return { text: l.innerText, seen: r.height > 0 && r.top >= 0 && r.bottom <= innerHeight };
    });
    check("the ledger panel 'What the agent did' shows it: did set_depth, on: false, with the server's timing",
          panel.seen && /What the agent did/.test(panel.text) && /Did\s*set_depth\s*on: false/.test(panel.text) && /model fake/.test(panel.text) && /ms on the server/.test(panel.text), panel.text);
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

    /* ---------- a forbidden call ---------- */
    const before = await page.evaluate(() => ({ state: JSON.stringify(Mantis.actions.state()), url: location.href, arrivals: window.__arrivals.length, opened: window.__opened || 0 }));
    await page.evaluate(() => { window.__opened = 0; const o = window.open; window.open = function () { window.__opened++; return o.apply(this, arguments); }; Mantis.agent.openLedger(false); });
    turn = await ask(page, 'call open_url({"url":"evil"})', "type");
    const ref = turn.entries.find((e) => e.kind === "refused");
    check("a forbidden call: the ledger has it as refused, with rule G2 and the reason",
          !!ref && ref.name === "open_url" && ref.rule === "G2" && /never allowed/.test(ref.reason) && !turn.entries.some((e) => e.kind === "did"), turn.entries);
    const after = await page.evaluate(() => ({ state: JSON.stringify(Mantis.actions.state()), url: location.href, arrivals: window.__arrivals.filter((a) => a.id).length, opened: window.__opened }));
    check("a forbidden call: nothing on the page changed (same state, same address, no window opened, the cursor went nowhere new)",
          after.state === before.state && after.url === before.url && after.opened === 0 && after.arrivals === arr.filter((a) => a.id).length, [before, after]);
    panel = await page.evaluate(() => {
      const l = document.querySelector(".mantis-ledger"), e = l.querySelector(".mantis-entry.mantis-refused"), r = e ? e.getBoundingClientRect() : null;
      const tally = l.querySelector(".mantis-tally-refused");
      return { open: l.classList.contains("mantis-open"), seen: !!r && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight, text: e ? e.innerText : "",
               tally: tally.hidden ? "" : tally.textContent, colour: e ? getComputedStyle(e.querySelector(".mantis-tag")).color : "",
               bubble: Mantis.cursor.state().saying, chat: document.querySelector("#mantisChat .mantis-entry.mantis-refused") ? document.querySelector("#mantisChat .mantis-entry.mantis-refused").innerText : "" };
    });
    check("a forbidden call: the refusal is plainly visible (the panel opens by itself and shows 'Refused open_url', 'rule G2' and the reason)",
          panel.open && panel.seen && /Refused\s*open_url/.test(panel.text) && /rule G2/.test(panel.text) && /never allowed/.test(panel.text) && panel.tally === "1 refused", panel);
    check("a forbidden call: the bubble at the cursor and the list above the input say so too",
          /Refused open_url \(rule G2\)/.test(panel.bubble) && /rule G2/.test(panel.chat), panel);
    await sleep(300);
    await shot(page, "dev-agent-refused.png");

    /* ---------- more turns ---------- */
    turn = await ask(page, "set confidence 5");
    const g6 = turn.entries.find((e) => e.kind === "refused");
    check("a value outside the page's range is refused (rule G6) and the slider stays where it was",
          !!g6 && g6.rule === "G6" && (await page.evaluate(() => document.getElementById("dvConf").value)) === "0.6", turn.entries);

    turn = await ask(page, "set confidence 0.3");
    check("'set confidence 0.3' moves the slider", turn.entries.some((e) => e.kind === "did" && e.args.value === 0.3) &&
          (await page.evaluate(() => document.getElementById("dvConf").value)) === "0.3", turn.entries);

    let n0 = (await arrivals(page)).length;
    turn = await ask(page, "hands objects off");
    arr = (await arrivals(page)).slice(n0).filter((a) => a.id);
    const two = turn.entries.filter((e) => e.kind === "did").map((e) => e.name);
    check("two actions in one request run in order, the cursor visiting each control first",
          two.join() === "set_hands,set_objects" && arr.map((a) => a.id).join() === "dvHands,dvObjects" && arr.every((a) => a.inside && a.checked === true) &&
          (await page.evaluate(() => !document.getElementById("dvHands").checked && !document.getElementById("dvObjects").checked)), [two, arr]);

    n0 = (await arrivals(page)).length;
    turn = await ask(page, "labels on");
    arr = (await arrivals(page)).slice(n0).filter((a) => a.id);
    check("a control that is off screen is scrolled into view before the cursor lands on it",
          arr.length === 1 && arr[0].id === "dvLabels" && arr[0].inView && arr[0].inside && (await page.evaluate(() => document.getElementById("dvLabels").checked && scrollY > 200)), arr);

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

    await page.waitForFunction(() => Mantis.cursor.state().docked && Mantis.cursor.state().interactive, null, { timeout: 20000 }).catch(() => {});
    s = await page.evaluate(() => Object.assign(Mantis.cursor.state(), { w: innerWidth, h: innerHeight, sy: scrollY }));
    check("afterwards the cursor goes back to its corner by itself and takes taps again", s.docked && s.interactive && s.y - s.sy > s.h * 0.85, s);

    /* ---------- keys ---------- */
    await page.locator("#mantisChat .mantis-input").focus();
    await page.keyboard.press("Escape");
    o = await page.evaluate(() => ({ open: Mantis.chat.isOpen, shown: document.getElementById("mantisChat").getBoundingClientRect().height > 0 }));
    check("Escape closes the input", !o.open && !o.shown, o);
    await page.keyboard.press("/");
    o = await page.evaluate(() => ({ open: Mantis.chat.isOpen, value: document.querySelector("#mantisChat .mantis-input").value, focus: document.activeElement.className }));
    check("'/' opens the input when no field has the focus (and the slash is not typed into it)", o.open && o.value === "" && /mantis-input/.test(o.focus), o);
    await page.keyboard.press("Escape");
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator("#dvFind").click();
    await page.keyboard.type("a/b");
    o = await page.evaluate(() => ({ open: Mantis.chat.isOpen, value: document.getElementById("dvFind").value }));
    check("'/' typed into one of the page's own fields is just a slash", !o.open && o.value === "a/b", o);
    await page.locator("#dvFind").fill("");
    await page.evaluate(() => document.activeElement.blur());

    /* ---------- the camera frame goes along only when asked and only to a model that takes pictures ---------- */
    const bodies = [];
    page.on("request", (r) => { if (r.method() === "POST" && /\/mantis\/chat$/.test(r.url())) { try { bodies.push(JSON.parse(r.postData())); } catch (e) { bodies.push(null); } } });
    await ask(page, "what is in view");
    await page.evaluate(() => { Mantis.link.status.info.model_capabilities = ["vision"]; });
    await ask(page, "what is in view");
    await ask(page, "set depth on");
    await page.evaluate(() => { Mantis.link.status.info.model_capabilities = []; });
    check("image_b64 is sent only for a look/see/what-is request and only when the model accepts images",
          bodies.length === 3 && !bodies[0].image_b64 && typeof bodies[1].image_b64 === "string" && bodies[1].image_b64.length > 100 &&
          !/^data:/.test(bodies[1].image_b64) && !bodies[2].image_b64, bodies.map((b) => b && (b.image_b64 ? b.image_b64.length : 0)));
    const h = bodies[2] ? bodies[2].history : [];
    check("each request carries a short history (at most 6 turns) and the page's manifest and state",
          Array.isArray(h) && h.length > 0 && h.length <= 12 && h[h.length - 2].role === "user" && h[h.length - 1].role === "assistant" &&
          !!bodies[2].manifest && !!bodies[2].state, h.length);

    /* ---------- errors, said plainly at the cursor ---------- */
    await page.evaluate(() => Mantis.link._set(null, "not-the-token-not-the-token-xx"));
    turn = await ask(page, "set depth off");
    let err = turn.entries.find((e) => e.kind === "error");
    let bub = await page.evaluate(() => ({ text: Mantis.cursor.state().saying, cls: (document.querySelector("#mantisLayer .mantis-bubble") || {}).className || "", depth: document.getElementById("dvDepth").checked }));
    check("a wrong token (401): a plain message at the cursor and in the ledger, nothing pressed",
          !!err && /token/i.test(err.detail) && /token/i.test(bub.text) && /mantis-error/.test(bub.cls) && bub.depth === true && turn.entries.length === 1, [turn.entries, bub]);
    await page.evaluate(([u, k]) => Mantis.link._set(u, k), ["http://127.0.0.1:" + DEAD_PORT, token]);
    turn = await ask(page, "set depth off");
    err = turn.entries.find((e) => e.kind === "error");
    bub = await page.evaluate(() => ({ text: Mantis.cursor.state().saying, depth: document.getElementById("dvDepth").checked }));
    check("a server that cannot be reached: a plain message at the cursor and in the ledger, nothing pressed",
          !!err && /reach the agent server/i.test(err.detail) && /reach the agent server/i.test(bub.text) && bub.depth === true, [turn.entries, bub]);
    await page.evaluate(([u, k]) => Mantis.link._set(u, k), [SERVER, token]);
    turn = await ask(page, "set depth off");
    check("after a failure the next request works again", turn.entries.some((e) => e.kind === "did") && !(await page.evaluate(() => document.getElementById("dvDepth").checked)), turn.entries);

    /* ---------- themes ---------- */
    await page.evaluate(() => { document.documentElement.setAttribute("data-theme", "dark"); Mantis.agent.openLedger(); Mantis.chat.open(); });
    await sleep(300);
    const lum = (rgb) => { const m = rgb.match(/[\d.]+/g).slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]; };
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const colours = () => page.evaluate(() => {
      const css = (sel, prop) => { const e = document.querySelector(sel); return e ? getComputedStyle(e)[prop] : ""; };
      return { chatBg: css("#mantisChat", "backgroundColor"), chatInk: css("#mantisChat .mantis-ask", "color"), field: css("#mantisChat .mantis-input", "color"),
               fieldBg: css("#mantisChat .mantis-input", "backgroundColor"), did: css(".mantis-ledger .mantis-did .mantis-tag", "color"),
               refused: css(".mantis-ledger .mantis-refused .mantis-tag", "color"), ledgerBg: css(".mantis-ledger-body", "backgroundColor"),
               why: css(".mantis-ledger .mantis-did .mantis-why", "color"), flag: css(".mantis-flag", "backgroundColor"), flagInk: css(".mantis-flag", "color") };
    });
    const readable = (c) => ({ field: ratio(c.field, c.fieldBg), did: ratio(c.did, c.ledgerBg), refused: ratio(c.refused, c.ledgerBg), why: ratio(c.why, c.ledgerBg), flag: ratio(c.flagInk, c.flag) });
    let c = await colours(), r = readable(c);
    check("dark theme: the panels turn dark and every kind of text keeps a contrast of 4.5 to 1 or better",
          lum(c.chatBg) < 0.05 && lum(c.ledgerBg) < 0.05 && Object.values(r).every((v) => v >= 4.5), [c, r]);
    await shot(page, "dev-dark.png");
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await sleep(200);
    c = await colours(); r = readable(c);
    check("light theme: the same texts keep a contrast of 4.5 to 1 or better", lum(c.chatBg) > 0.8 && Object.values(r).every((v) => v >= 4.5), [c, r]);
    await ctx.close();

    /* ---------- voice, with stand-ins for the browser's speech services ---------- */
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
    v = await npage.evaluate(() => { const m = document.querySelector("#mantisChat .mantis-mic"); return { hidden: m.hidden, width: m.getBoundingClientRect().width }; });
    check("where the browser has no speech recognition the microphone button is not shown", v.hidden && v.width === 0, v);
    await nctx.close();

    /* ---------- reduced motion ---------- */
    const rctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    const rpage = await rctx.newPage();
    rpage.on("pageerror", (e) => pageErrors.push(e.message));
    await rpage.goto(PAGE + "#u=" + SERVER + "&k=" + token);
    await rpage.waitForFunction(() => window.Mantis && Mantis.link.status.connected && Mantis.cursor.state().docked, null, { timeout: 15000 });
    const quick = await rpage.evaluate(async () => {
      const anim = getComputedStyle(Mantis.cursor.el.querySelector("svg")).animationName;   // at rest it would be breathing
      const t0 = performance.now();
      const ok = await Mantis.cursor.moveTo(document.getElementById("dvLook"), { note: "Look around" });
      const ms = performance.now() - t0, c = Mantis.cursor.state(), r = document.getElementById("dvLook").getBoundingClientRect();
      return { ok: ok, ms: Math.round(ms), inside: c.x - scrollX > r.left && c.x - scrollX < r.right && c.y - scrollY > r.top && c.y - scrollY < r.bottom, anim: anim, saying: c.saying };
    });
    turn = await ask(rpage, "look around");
    check("with reduced motion the cursor moves at once instead of flying, and a turn still works",
          quick.ok && quick.ms < 250 && quick.inside && quick.anim === "none" && quick.saying === "Look around" &&
          turn.entries.some((e) => e.kind === "did" && e.name === "look_around") && (await rpage.evaluate(() => Mantis.actions.state().sweeps)) === 1, [quick, turn.entries]);
    await rctx.close();

    /* ---------- a phone-sized window ---------- */
    const pctx = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    const ppage = await pctx.newPage();
    ppage.on("pageerror", (e) => pageErrors.push(e.message));
    await ppage.goto(PAGE + "#u=" + SERVER + "&k=" + token);
    await ppage.waitForFunction(() => window.Mantis && Mantis.link.status.connected && Mantis.cursor.state().docked && !Mantis.cursor.state().flying, null, { timeout: 15000 });
    t = await tip(ppage);
    await ppage.touchscreen.tap(t.x + 6, t.y + 8);
    await ppage.waitForFunction(() => Mantis.chat.isOpen, null, { timeout: 5000 }).catch(() => {});
    turn = await ask(ppage, 'depth off and call open_url({"url":"evil"})');
    const phone = await ppage.evaluate(() => {
      const box = (sel) => { const e = document.querySelector(sel); const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height }; };
      const chat = box("#mantisChat"), head = box(".mantis-ledger-head"), flag = box(".mantis-flag");
      const bubble = document.querySelector("#mantisLayer .mantis-bubble") ? box("#mantisLayer .mantis-bubble") : null;
      return { open: Mantis.chat.isOpen, w: innerWidth, h: innerHeight, chat: chat, head: head, flag: flag, bubble: bubble, overflow: document.documentElement.scrollWidth > innerWidth + 1,
               field: parseFloat(getComputedStyle(document.querySelector("#mantisChat .mantis-input")).fontSize),
               send: box("#mantisChat .mantis-send"), refusedShown: !!document.querySelector("#mantisChat .mantis-entry.mantis-refused") };
    });
    check("on a phone-sized window a tap opens the input, it fits the width, and the buttons are big enough to tap",
          phone.open && phone.chat.l >= 0 && phone.chat.r <= phone.w && !phone.overflow && phone.field >= 16 && phone.send.w >= 40 && phone.send.h >= 40 &&
          turn.entries.some((e) => e.kind === "did") && phone.refusedShown && (!phone.bubble || (phone.bubble.l >= 0 && phone.bubble.r <= phone.w)), phone);
    await sleep(300);
    await shot(ppage, "dev-phone.png");
    await pctx.close();

    check("no script errors on the page during the whole run", pageErrors.length === 0, pageErrors);
  } finally {
    if (browser) await browser.close().catch(() => {});
    try { process.kill(server.pid); } catch (e) { /* gone already */ }
    pages.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log("\n" + (results.length - failed) + " passed, " + failed + " failed" + (SHOTS ? "; screenshots in " + SHOTS : ""));
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error("FAIL  the test run itself broke: " + (e && e.stack || e)); process.exit(1); });
