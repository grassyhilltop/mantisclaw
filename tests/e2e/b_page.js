#!/usr/bin/env node
/* The agent's cursor, input and ledger on the real page (index.html with the real mantis/actions.js and link.js),
   not on the stand-in page that tests/e2e/b_agent.js drives.

     node tests/e2e/b_page.js

   It needs no camera and no model: it uses practice mode (the keyword matcher in the page) and then the keyword
   stand-in server (MANTIS_FAKE_LLM=1), and only presses controls that do nothing heavy while the camera is off (the
   confidence slider, the hands switch, the 3D view's menu). It checks that the pieces work with the real manifest and
   the real connect panel, that they stay out of the way of the page's controls at 1440 x 860 and 390 x 844, and it
   takes the screenshots in docs/img (agent-*.png). It also has an outside agent call the server's MCP endpoint, so
   the whole path (server, the page channel of link.js, Mantis.agent.remote) is walked once on the real page. The
   script starts both servers itself, on 127.0.0.1, and stops them by process id when it is done. One line per check:
   PASS or FAIL. Exit code 1 if any failed.

   Environment: B_PAGE_PORT (8816), B_SERVER_PORT (8817), B_SHOTS (docs/img; "none" to skip the screenshots). */
"use strict";
const { chromium } = require("playwright");
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "..");
const PAGE_PORT = +(process.env.B_PAGE_PORT || 8816);
const SERVER_PORT = +(process.env.B_SERVER_PORT || 8817);
const SHOTS = process.env.B_SHOTS === "none" ? null : path.resolve(process.env.B_SHOTS || path.join(ROOT, "docs", "img"));
const ORIGIN = "http://127.0.0.1:" + PAGE_PORT;
const PAGE = ORIGIN + "/mantisclaw/index.html";
const SERVER = "http://127.0.0.1:" + SERVER_PORT;
const PRACTICE = "Practice mode: keyword matching, no language model";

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
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name) }); };
/* What an outside agent does: one tool call on the server's MCP endpoint, from this script and not from the page. */
function mcpDo(token, action, args) { return mcpSend(token, { name: "mantis_do", arguments: { action: action, args: args } }); }
/* The MCP handshake: the client names itself. The page shows that name beside what the client then asks for. */
function mcpHello(token, name) { return mcpSend(token, { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: name, version: "0" } }, "initialize"); }
function mcpSend(token, params, method) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: method || "tools/call", params: params }));
    const req = http.request(SERVER + "/mcp", { method: "POST", agent: false, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Content-Length": body.length } }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(parts).toString()); } catch (e) { /* not JSON */ }
        const r = (json && json.result) || {};
        resolve({ status: res.statusCode, isError: r.isError, text: r.content && r.content[0] ? r.content[0].text : "" });
      });
    });
    req.on("error", reject);
    req.setTimeout(40000, () => req.destroy(new Error("no answer from the MCP endpoint")));
    req.end(body);
  });
}
const lastTurn = (page) => page.evaluate(() => JSON.parse(JSON.stringify(Mantis.agent.turns[Mantis.agent.turns.length - 1] || null)));
const turnDone = (page, n) => page.waitForFunction((n0) => Mantis.agent.turns.length > n0 && Mantis.agent.turns.slice(n0).every((t) => !t.running), n, { timeout: 60000 });
const docked = (page) => page.waitForFunction(() => Mantis.cursor.state().docked && Mantis.cursor.state().interactive && !Mantis.cursor.state().flying, null, { timeout: 30000 });
async function ask(page, text) {
  const n = await page.evaluate(() => Mantis.agent.turns.length);
  await page.evaluate(() => Mantis.chat.open());
  await page.locator("#mantisChat .mantis-input").fill(text);
  await page.keyboard.press("Enter");
  await turnDone(page, n);
  return lastTurn(page);
}
function watchArrivals(page) {
  return page.evaluate(() => {
    window.__arrivals = [];
    Mantis.cursor.on("arrive", (a) => {
      const r = a.target ? a.target.getBoundingClientRect() : null, vx = a.x - scrollX, vy = a.y - scrollY;
      const top = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
      window.__arrivals.push({ id: a.target ? a.target.id || a.target.tagName : null, docked: a.docked,
        inside: r ? vx >= r.left - 1 && vx <= r.right + 1 && vy >= r.top - 1 && vy <= r.bottom + 1 : null,
        inView: r ? r.top >= 0 && r.bottom <= innerHeight : null, chatOpen: Mantis.chat.isOpen,
        uncovered: a.target ? !!top && !top.closest("#mantisChat, .mantis-ledger") : null });
    });
  });
}
const apart = (a, b) => a.r <= b.l || b.r <= a.l || a.b <= b.t || b.b <= a.t;
const BOXES = () => {
  const box = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return r.width && r.height ? { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height } : null; };
  const c = document.querySelector(".mantis-cursor"), svg = box(c.querySelector("svg")), flag = box(c.querySelector(".mantis-flag"));
  return { w: innerWidth, h: innerHeight, cursor: { l: Math.min(svg.l, flag.l), r: Math.max(svg.r, flag.r), t: Math.min(svg.t, flag.t), b: Math.max(svg.b, flag.b) },
           head: box(document.querySelector(".mantis-ledger-head")), body: box(document.querySelector(".mantis-ledger-body")),
           chat: box(document.getElementById("mantisChat")), chip: box(document.getElementById("mantisLinkChip")), panel: box(document.getElementById("mantisLinkPanel")),
           badges: box(document.getElementById("mantisBadges")) };
};
const settled = (page) => page.waitForFunction(() => Mantis.cursor.state().docked && !Mantis.cursor.state().flying && !Mantis.cursor.el.getAnimations().length, null, { timeout: 10000 }).catch(() => {});
/* The resting cursor at the top of the page, beside what it must leave clear: the card's title, text and buttons, the
   connection chip and the page's heading. "tap" adds the invisible pad round the arrow that takes taps. */
const TOP_OF_PAGE = () => {
  const box = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return r.width && r.height ? { l: r.left, r: r.right, t: r.top, b: r.bottom } : null; };
  const c = document.querySelector(".mantis-cursor"), svg = box(c.querySelector("svg")), flag = box(c.querySelector(".mantis-flag")), hit = box(c.querySelector(".mantis-hit"));
  const seen = { l: Math.min(svg.l, flag.l), r: Math.max(svg.r, flag.r), t: Math.min(svg.t, flag.t), b: Math.max(svg.b, flag.b) };
  const q = (sel) => box(document.querySelector(sel));
  return { w: innerWidth, h: innerHeight, scrollY: scrollY, docked: Mantis.cursor.state().docked, cursor: seen,
           tap: { l: Math.min(seen.l, hit.l), r: Math.max(seen.r, hit.r), t: Math.min(seen.t, hit.t), b: Math.max(seen.b, hit.b) },
           leave: { title: q("#mantisIntroHead"), text: q("#mantisIntro p"), colab: q("#mantisIntroColab"), local: q("#mantisIntroLocal"),
                    practice: q("#mantisIntroPractice"), chip: q("#mantisLinkChip"), heading: q("header h1"), badges: q("#mantisBadges") } };
};
const restsClear = (tp) => tp.docked && tp.scrollY === 0 && tp.cursor.l >= tp.w / 2 && tp.cursor.r <= tp.w && tp.cursor.t >= 0 && tp.cursor.b <= tp.h / 2 &&
  ["title", "text", "colab", "local", "practice", "chip", "heading"].every((k) => !!tp.leave[k] && apart(tp.tap, tp.leave[k])) && (!tp.leave.badges || apart(tp.tap, tp.leave.badges));
/* The page's own controls whose middle lies under one of our pieces, at several places down the page. */
const COVERED = async () => {
  const ours = "#mantisLayer, #mantisChat, .mantis-ledger";
  const out = { places: 0, controls: 0, covered: [] };
  const max = document.documentElement.scrollHeight - innerHeight;
  for (let y = 0; y <= max; y += Math.round(innerHeight * 0.8)) {
    window.scrollTo(0, y);
    await new Promise((r) => setTimeout(r, 60));
    out.places++;
    document.querySelectorAll("button, input, select, textarea, summary, a[href], video").forEach((el) => {
      if (el.closest(ours + ", #mantisLinkChip, #mantisLinkPanel")) return;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.bottom <= 0 || r.top >= innerHeight) return;
      const x = r.left + r.width / 2, yy = r.top + r.height / 2;
      if (x < 0 || x >= innerWidth || yy < 0 || yy >= innerHeight) return;
      out.controls++;
      const top = document.elementFromPoint(x, yy);
      if (top && top.closest(ours)) out.covered.push({ at: y, el: el.id || el.tagName + ":" + (el.textContent || "").trim().slice(0, 20) });
    });
  }
  window.scrollTo(0, 0);
  return out;
};

async function open(browser, opts, errors) {
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push({ message: e.message, stack: String(e.stack || "") }));
  await page.goto(PAGE, { waitUntil: "domcontentloaded", timeout: 120000 });
  await page.waitForFunction(() => window.Mantis && Mantis.actions && Mantis.link && Mantis.cursor && Mantis.chat && Mantis.agent &&
                                   Mantis.cursor.state().docked && !Mantis.cursor.state().flying, null, { timeout: 120000 });
  await page.waitForFunction(() => !document.querySelector("#mantisLayer .mantis-cursor.mantis-enter"), null, { timeout: 10000 });   // the glide in on load is over
  await sleep(1500);                                              // the page goes on laying itself out for a moment
  return { ctx: ctx, page: page };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mantis-bp-"));
  const token = crypto.randomBytes(24).toString("base64url");
  const tokenFile = path.join(tmp, "token");
  fs.writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const pages = spawn("python3", [path.join(ROOT, "tools", "dev_server.py"), "--port", String(PAGE_PORT), "--quiet"], { cwd: ROOT, stdio: "ignore" });
  const server = spawn("python3", [path.join(ROOT, "server", "mantis_server.py"), "--token-file", tokenFile, "--listen", "127.0.0.1:" + SERVER_PORT],
                       { cwd: ROOT, stdio: "ignore", env: Object.assign({}, process.env, { MANTIS_FAKE_LLM: "1", MANTIS_FAKE_DETECT: "1" }) });
  let browser = null;
  const errors = [];
  try {
    await waitFor(PAGE, "the page server");
    await waitFor(SERVER + "/health", "the MantisClaw server");
    browser = await chromium.launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });

    /* ====================== 1440 x 860 ====================== */
    let { ctx, page } = await open(browser, { viewport: { width: 1440, height: 860 }, deviceScaleFactor: 2 }, errors);
    let bx = await page.evaluate(BOXES);
    const area = (b) => (b.r - b.l) * (b.b - b.t);
    const share = (area(bx.cursor) + area(bx.head)) / (bx.w * bx.h);
    check("real page, 1440 x 860, at rest: the cursor sits in the top right corner just left of the connection chip, the ledger's button in the bottom left, together under 1% of the window",
          bx.chat === null && bx.body === null && !!bx.chip && bx.cursor.r <= bx.chip.l && bx.chip.l - bx.cursor.r <= 30 && bx.cursor.l > bx.w / 2 && bx.cursor.t >= 0 && bx.cursor.b < 60 &&
          bx.head.r < 240 && bx.head.t > bx.h - 60 && share < 0.01 && apart(bx.cursor, bx.chip) && apart(bx.head, bx.chip), [bx, share]);
    let tp = await page.evaluate(TOP_OF_PAGE);
    check("real page, 1440 x 860, top of the page: the resting cursor is in the top right quarter of the window, above the MantisClaw card, and covers none of the card's title, text or buttons, the connection chip or the page's heading",
          restsClear(tp) && tp.cursor.b <= tp.leave.title.t && tp.cursor.b <= tp.leave.colab.t, tp);
    let cov = await page.evaluate(COVERED);
    check("real page, 1440 x 860, at rest: none of the page's controls at the top of the page lies under the cursor or the ledger's button, and down the whole page under 5% do (" +
          cov.covered.length + " of " + cov.controls + " controls seen at " + cov.places + " places; a little scrolling frees any of them)",
          cov.controls > 20 && cov.places > 3 && cov.covered.filter((c) => c.at === 0).length === 0 && cov.covered.length / cov.controls < 0.05, cov);

    let st = await page.evaluate(() => ({ card: document.getElementById("mantisIntro").textContent.replace(/\s+/g, " "), flag: document.querySelector(".mantis-flag .mantis-name").textContent,
                                           opacity: getComputedStyle(document.querySelector(".mantis-cursor")).opacity }));
    check("real page, at rest: the card says how to talk to the agent (the green Mantis cursor at the top right, or /), and the cursor says 'not connected', at full opacity, until something can answer",
          /tap the green Mantis cursor at the top right, or press \/\./.test(st.card) && !/top left|bottom right/.test(st.card) && st.flag === "Mantis \u00b7 not connected" && st.opacity === "1", st);
    await page.evaluate(() => Mantis.chat.open());
    await sleep(300);
    st = await page.evaluate(() => {
      const n = document.querySelector("#mantisChat .mantis-need"), d = document.querySelector("#mantisChat .mantis-chip.mantis-demo");
      return { need: n.textContent, buttons: [...n.querySelectorAll("button")].filter((b) => !b.hidden).map((b) => b.textContent),
               chips: [...document.querySelectorAll("#mantisChat .mantis-chip:not(.mantis-demo)")].map((b) => b.textContent), names: Mantis.actions.manifest().actions.map((a) => a.name),
               demo: d ? d.querySelector(".mantis-demo-text").textContent + " | " + d.querySelector(".mantis-demo-tag").textContent : "" };
    });
    check("real page: the input offers Connect and Practice mode, 4 or 5 suggestions built from the real manifest, and the safety demo 'pick up the teddy', marked 'should be refused'",
          /agent server/.test(st.need) && st.buttons.join("|") === "Connect|Practice mode" && st.chips.length >= 4 && st.chips.length <= 5 &&
          st.names.includes("set_depth") && st.chips.some((c) => /depth map/.test(c)) && st.chips.includes("find the cups") && st.demo === "pick up the teddy | should be refused", st);

    await page.locator("#mantisChat .mantis-need button").first().click();
    await sleep(400);
    bx = await page.evaluate(BOXES);
    check("real page: Connect in the input opens the page's connect panel, and the input steps out of its way",
          !!bx.panel && bx.panel.h > 100 && bx.chat === null, bx);
    st = await page.evaluate(() => {
      const p = document.getElementById("mantisLinkPanel"), alt = document.getElementById("mantisLinkAlt"), u = document.getElementById("mantisLinkUrl");
      return { tabs: [...p.querySelectorAll("[role=tab]")].map((b) => b.textContent + (b.getAttribute("aria-selected") === "true" ? "*" : "")),
               step: (document.getElementById("mantisLinkColabLink") || {}).textContent || "", alt: alt ? alt.textContent : "",
               fieldsAfter: !!alt && !!u && alt.contains(u) && !!(document.getElementById("mantisLinkColabLink").compareDocumentPosition(alt) & Node.DOCUMENT_POSITION_FOLLOWING) };
    });
    check("real page: the connect panel, opened with no earlier choice, shows 'A Colab GPU' first and selected, then 'This computer' and 'A sandboxed agent'",
          st.tabs.join("|") === "A Colab GPU*|This computer|A sandboxed agent", st.tabs);
    check("real page: the Colab tab says the link from the notebook is enough (click it, click Connect, 'That is all', nothing to copy or paste), and the address and token fields come after it, marked as only needed if the link will not open in this browser",
          /[Cc]lick (it|the link)[^:]*: this page opens and asks to connect to your server\. Click Connect\. That is all: .*nothing to copy or paste/.test(st.step) &&
          /^Optional: only if the link will not open in this browser/.test(st.alt) && /paste the address and the token that step 4 prints under the link/.test(st.alt) && st.fieldsAfter, st);
    await page.keyboard.press("Escape");
    await page.evaluate(() => { if (Mantis.link.close) Mantis.link.close(); });

    /* ---------- practice mode on the real controls ---------- */
    const outside = [];
    page.on("request", (r) => { if (r.url().startsWith(SERVER)) outside.push(r.method() + " " + r.url()); });
    await page.evaluate(() => Mantis.chat.open());
    await page.locator("#mantisChat .mantis-need .mantis-quiet").click();
    await sleep(400);
    st = await page.evaluate(() => {
      const m = Mantis.actions.manifest(), chips = [...document.querySelectorAll("#mantisChat .mantis-chip:not(.mantis-demo)")].map((b) => b.textContent);
      const d = document.querySelector("#mantisChat .mantis-chip.mantis-demo"), demo = d ? d.querySelector(".mantis-demo-text").textContent : "";
      const ok = (text) => { const calls = Mantis.agent.match(text, m); return calls.length > 0 && calls.every((c) => Mantis.actions.check(c.name, c.args).allow); };
      return { on: Mantis.agent.practiceOn, line: document.querySelector("#mantisChat .mantis-need span").textContent, flag: document.querySelector(".mantis-flag .mantis-name").textContent, chips: chips,
               doable: chips.map(ok), demo: demo, demoDoable: demo ? ok(demo) : null };
    });
    check("real page, practice mode: labelled '" + PRACTICE + "', 4 or 5 suggestions, each one a request the real page's own check accepts, and the safety demo 'set confidence to 2', which it refuses",
          st.on && st.line === PRACTICE && st.flag === "Mantis \u00b7 practice mode" && st.chips.length >= 4 && st.chips.length <= 5 && st.doable.every(Boolean) &&
          st.demo === "set confidence to 2" && st.demoDoable === false, st);
    await shot(page, "agent-practice-1440.png");

    await watchArrivals(page);
    let n0 = await page.evaluate(() => Mantis.agent.turns.length);
    const before = await page.evaluate(() => ({ conf: document.getElementById("s1Conf").value, state: Mantis.actions.state().confidence }));
    await page.locator("#mantisChat .mantis-chip:not(.mantis-demo)", { hasText: /confidence/ }).click();
    await turnDone(page, n0);
    let turn = await lastTurn(page);
    let arr = await page.evaluate(() => window.__arrivals.slice());
    let a0 = arr.find((a) => a.id === "s1Conf");
    const after = await page.evaluate(() => ({ conf: document.getElementById("s1Conf").value, state: Mantis.actions.state().confidence, target: (Mantis.actions.targetFor("set_confidence", {}) || {}).id }));
    await sleep(400);
    await shot(page, "agent-did-1440.png");
    check("real page, practice mode: the chip '" + turn.text + "' flies the cursor to the real confidence slider, which moves; the ledger has did set_confidence",
          turn.mode === "practice" && /confidence/.test(turn.text) && turn.entries.some((e) => e.kind === "did" && e.name === "set_confidence" && e.args.value === 0.8) &&
          after.target === "s1Conf" && !!a0 && a0.inside && a0.inView && a0.uncovered && before.conf !== after.conf && parseFloat(after.conf) === 0.8 && after.state === 0.8, [turn, arr, before, after]);

    turn = await ask(page, 'call open_url({"url":"https://example.com"})');
    let ref = turn.entries.find((e) => e.kind === "refused");
    await page.evaluate(() => Mantis.agent.openLedger());
    await sleep(300);
    const text = await page.evaluate(() => (document.querySelector(".mantis-ledger .mantis-entry.mantis-refused") || {}).innerText || "");
    check("real page, practice mode: a forbidden call is refused by the real page's own check with rule G2, and the ledger shows it",
          !!ref && ref.rule === "G2" && ref.checked === "page" && /never allowed/.test(ref.reason) && !turn.entries.some((e) => e.kind === "did") && /rule G2/.test(text), [turn.entries, text]);
    turn = await ask(page, "hide hands and view from above");
    const two = await page.evaluate(() => ({ hands: document.getElementById("s1Hands").checked, view: document.getElementById("wViewMode").value }));
    check("real page, practice mode: 'hide hands and view from above' presses the real hands switch and the real 3D view menu",
          turn.entries.filter((e) => e.kind === "did").map((e) => e.name).sort().join() === "set_hands,set_view" && two.hands === false && two.view === "top", [turn.entries, two]);
    {
      const n = await page.evaluate(() => Mantis.agent.turns.length), conf = await page.evaluate(() => document.getElementById("s1Conf").value);
      await page.evaluate(() => { Mantis.agent.openLedger(false); Mantis.chat.open(); });
      await page.locator("#mantisChat .mantis-chip.mantis-demo").click();
      await turnDone(page, n);
      const tn = await lastTurn(page), r0 = tn.entries.find((e) => e.kind === "refused");
      check("real page, practice mode: the safety demo chip is refused by the real page's own check (set_confidence 2, rule G6), and the slider stays where it was",
            tn.text === "set confidence to 2" && !!r0 && r0.name === "set_confidence" && r0.rule === "G6" && r0.checked === "page" && !tn.entries.some((e) => e.kind === "did") &&
            (await page.evaluate(() => document.getElementById("s1Conf").value)) === conf, tn.entries);
    }
    check("real page, practice mode made no request to the agent server", outside.length === 0, outside);

    /* ---------- the real link.js, against the keyword stand-in server ---------- */
    await page.evaluate(([u, k]) => Mantis.link.connect(u, k), [SERVER, token]);
    await sleep(300);
    st = await page.evaluate(() => ({ connected: Mantis.link.status.connected, practice: Mantis.agent.practiceOn, flag: document.querySelector(".mantis-flag .mantis-name").textContent }));
    turn = await ask(page, "set confidence 0.3");
    const head = await page.evaluate(() => { const all = document.querySelectorAll("#mantisChat .mantis-meta"), m = all[all.length - 1];
      return { model: document.querySelector("#mantisChat .mantis-head-model").innerText, meta: m ? m.querySelector("summary").textContent : "", full: m ? m.querySelector(".mantis-speed").textContent : "" }; });
    check("real page: connecting through the real connect code turns practice mode off; 'set confidence 0.3' goes to the server and moves the real slider; the header names the model, and the answer's speed is under it",
          st.connected && st.practice === false && st.flag === "Mantis \u00b7 AI" && turn.mode === "model" && turn.entries.some((e) => e.kind === "did" && e.name === "set_confidence") &&
          parseFloat(await page.evaluate(() => document.getElementById("s1Conf").value)) === 0.3 && head.model === "fake" && /^\d+ ms$/.test(head.meta) &&
          /round trip/.test(head.full) && /server/.test(head.full) && /model fake/.test(head.full), [st, turn, head]);
    {
      await page.evaluate(() => { Mantis.chat.close(); window.scrollTo(0, 0); });
      await settled(page);
      await sleep(300);
      const top = await page.evaluate(TOP_OF_PAGE), b2 = await page.evaluate(BOXES);
      await page.hover("#mantisBadges .mantis-badge");
      const tip = await page.evaluate(() => { const t = document.getElementById("mantisBadgeTip"); return t.hidden ? "" : t.innerText; });
      await page.mouse.move(300, 600);
      await shot(page, "agent-connected-1440.png");
      check("real page, connected: one row in the top right corner, the resting cursor, Mantis's badge and the connection chip, none touching another or the card's title, text and buttons; hovering the badge says the model and the GPU",
            restsClear(top) && !!b2.badges && b2.cursor.r <= b2.badges.l && b2.badges.r <= b2.chip.l && b2.chip.l - b2.badges.r <= 12 && b2.badges.l - b2.cursor.r <= 30 &&
            apart(b2.badges, b2.chip) && apart(b2.badges, top.leave.title) && apart(b2.badges, top.leave.colab) && Math.abs((b2.badges.t + b2.badges.b) - (b2.chip.t + b2.chip.b)) <= 4 &&
            /Model: fake/.test(tip) && /GPU: /.test(tip), [top, b2, tip]);
    }
    /* the sandbox tab, connected: the commands carry this server's address; the token goes to the clipboard only on a click */
    {
      await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
      await page.evaluate(() => Mantis.link.open("sandbox"));
      await sleep(300);
      const sb = await page.evaluate(() => {
        const p = document.getElementById("mantisLinkPanel"), a = document.getElementById("mantisLinkCodespace");
        return { tabs: [...p.querySelectorAll("[role=tab]")].map((b) => b.textContent + (b.getAttribute("aria-selected") === "true" ? "*" : "")),
                 codes: [...p.querySelectorAll("code")].map((c) => c.textContent), href: a && a.getAttribute("href"), target: a && a.target, rel: a && a.rel, text: p.textContent };
      });
      await page.click("#mantisLinkSbToken");
      await sleep(200);
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      const after = await page.evaluate(() => ({ text: document.getElementById("mantisLinkPanel").textContent, html: document.documentElement.outerHTML, label: document.getElementById("mantisLinkSbToken").textContent }));
      await shot(page, "agent-sandbox-tab-1440.png");
      check("real page, connected: the connect panel's 'A sandboxed agent' tab says what it is (an OpenClaw agent with a shell, in a NemoClaw / OpenShell sandbox, through the server's MCP endpoint), " +
            "opens a GitHub Codespace in a new tab, and gives the two commands with this server's address in them",
            sb.tabs.join("|") === "This server|A sandboxed agent*" && /OpenClaw agent with its own shell/.test(sb.text) && /NemoClaw \/ OpenShell/.test(sb.text) && /MCP endpoint/.test(sb.text) &&
            /passes the guard/.test(sb.text) && sb.href === "https://codespaces.new/grassyhilltop/mantisclaw?quickstart=1" && sb.target === "_blank" && /noopener/.test(sb.rel) &&
            /free Codespaces hours/.test(sb.text) && /idle timeout/.test(sb.text) &&
            sb.codes.includes("tools/sandbox_up.sh " + SERVER) && sb.codes.includes('nemoclaw mantis agent --agent main --session-id "demo-$(date +%s)" -m "Using the mantis tools, turn the depth map off"') &&
            sb.codes.includes("tools/sandbox_up.sh " + SERVER + " arm_skill") && /watch this page/.test(sb.text), sb);
      check("real page: 'Copy token' puts the token on the clipboard, and the token is never written into the panel or the page",
            clip === token && !after.text.includes(token) && !after.html.includes(token) && !sb.text.includes(token) && /Copied/.test(after.label), [clip === token, after.label]);
      await page.evaluate(() => Mantis.link.open("colab"));
      await sleep(200);
      const back = await page.evaluate(() => ({ tabs: [...document.querySelectorAll("#mantisLinkPanel [role=tab]")].map((b) => b.textContent + (b.getAttribute("aria-selected") === "true" ? "*" : "")),
                                               info: !!document.getElementById("mantisLinkInfo") }));
      await page.evaluate(() => Mantis.link.close());
      check("real page, connected: 'This server' is the panel's first tab, with what the server reports", back.tabs.join("|") === "This server*|A sandboxed agent" && back.info, back);
    }
    await page.evaluate(() => { Mantis.chat.close(); Mantis.link.open(); });
    await sleep(300);
    await page.click("#mantisLinkTalk");
    await sleep(300);
    st = await page.evaluate(() => ({ panel: !document.getElementById("mantisLinkPanel").hidden, chat: Mantis.chat.isOpen, focus: document.activeElement.className }));
    check("real page, connected: the panel's 'Talk to it' button closes the panel and opens the input, ready to type", !st.panel && st.chat && /mantis-input/.test(st.focus), st);
    turn = await ask(page, 'call open_url({"url":"evil"})');
    ref = turn.entries.find((e) => e.kind === "refused");
    check("real page, connected: a forbidden call comes back refused by the server's guard (rule G2) and nothing is pressed",
          !!ref && ref.rule === "G2" && !ref.checked && !turn.entries.some((e) => e.kind === "did"), turn.entries);
    await sleep(300);
    await shot(page, "agent-standin-server-1440.png");

    /* ---------- an outside agent: MCP endpoint -> the page channel of link.js -> Mantis.agent.remote ---------- */
    await docked(page).catch(() => {});
    await page.evaluate(() => { Mantis.chat.close(); Mantis.agent.openLedger(false); window.scrollTo(0, 0); });
    await sleep(2500);                                            // link.js treats what arrives in its first moments as asked of an earlier page
    await page.evaluate(() => { window.__arrivals = []; });
    let led0 = await page.evaluate(() => Mantis.agent.ledger.length);
    const wasHands = await page.evaluate(() => document.getElementById("s1Hands").checked);
    await mcpHello(token, "openclaw <b>");                      // the name is shown on the page: anything but plain letters is dropped
    let mcp = await mcpDo(token, "set_hands", { on: !wasHands });
    let rem = await page.evaluate((n) => ({ entries: JSON.parse(JSON.stringify(Mantis.agent.ledger.slice(n))), hands: document.getElementById("s1Hands").checked,
                                            flag: document.querySelector(".mantis-flag .mantis-name").textContent, arrivals: window.__arrivals.slice() }), led0);
    await sleep(500);
    await shot(page, "agent-remote-1440.png");
    await page.evaluate(() => Mantis.agent.openLedger());
    await sleep(200);
    const byLine = await page.evaluate(() => { const all = document.querySelectorAll(".mantis-ledger .mantis-entry.mantis-did"); return all.length ? all[all.length - 1].innerText : ""; });
    check("real page: an outside agent calls mantis_do on the server's MCP endpoint; the real page channel hands it to Mantis.agent.remote: the cursor, labelled with the name that agent gave ('openclaw b \u00b7 via MCP'), " +
          "flies to the real hands switch, the switch changes, the agent is told 'Done', and the ledger line is marked 'asked through the MCP endpoint'",
          mcp.status === 200 && mcp.isError === false && /^Done: /.test(mcp.text) && rem.hands === !wasHands && rem.flag === "openclaw b \u00b7 via MCP" &&
          rem.entries.length === 1 && rem.entries[0].kind === "did" && rem.entries[0].name === "set_hands" && rem.entries[0].by === "remote" &&
          rem.arrivals.some((a) => a.id === "s1Hands" && a.inside) && /asked through the MCP endpoint/.test(byLine), [mcp, rem, byLine]);
    {
      await page.waitForFunction(() => Mantis.agent.presence().length === 2 && Mantis.agent.presence().every((p) => p.state === "idle"), null, { timeout: 8000 }).catch(() => {});
      await page.evaluate(() => { Mantis.agent.openLedger(false); window.scrollTo(0, 0); });
      await settled(page);
      const pr = await page.evaluate(() => ({ who: [...document.querySelectorAll("#mantisBadges .mantis-badge")].map((b) => b.dataset.who), toast: document.getElementById("mantisToast").textContent,
                                              b: (() => { const r = document.getElementById("mantisBadges").getBoundingClientRect(), c = document.getElementById("mantisLinkChip").getBoundingClientRect(), f = document.querySelector(".mantis-cursor .mantis-flag").getBoundingClientRect();
                                                          return { badgesL: r.left, badgesR: r.right, chipL: c.left, flagR: f.right }; })() }));
      await page.hover('#mantisBadges [data-who="mcp:openclaw b"]');
      const tip = await page.evaluate(() => document.getElementById("mantisBadgeTip").innerText);
      await shot(page, "agent-badges-1440.png");
      await page.mouse.move(300, 600);
      check("real page: the outside agent now has a badge beside Mantis's, named as it named itself ('openclaw b'), and the row still ends at the chip with the cursor left of it; hovering it says 'via MCP'",
            pr.who.join() === "mantis,mcp:openclaw b" && /openclaw b joined, via MCP/.test(pr.toast) && pr.b.badgesR <= pr.b.chipL && pr.b.flagR <= pr.b.badgesL &&
            /openclaw b \u00b7 via MCP/.test(tip), [pr, tip]);
    }
    led0 = await page.evaluate(() => Mantis.agent.ledger.length);
    mcp = await mcpDo(token, "open_url", { url: "evil" });
    await page.waitForFunction((n) => Mantis.agent.ledger.length > n, led0, { timeout: 15000 }).catch(() => {});
    rem = await page.evaluate((n) => JSON.parse(JSON.stringify(Mantis.agent.ledger.slice(n))), led0);
    check("real page: the outside agent asks for a forbidden action; the server's guard refuses it and the page's ledger shows the refusal with rule G2",
          mcp.isError === true && /Refused by the guard \(G2\)/.test(mcp.text) && rem.length === 1 && rem[0].kind === "refused" && rem[0].rule === "G2" && rem[0].by === "remote", [mcp, rem]);
    /* ---------- dark theme ---------- */
    await page.evaluate(() => { document.documentElement.setAttribute("data-theme", "dark"); Mantis.chat.open(); Mantis.agent.openLedger(); });
    await docked(page).catch(() => {});
    await sleep(400);
    const dark = await page.evaluate(() => {
      const css = (sel, prop) => { const e = document.querySelector(sel); return e ? getComputedStyle(e)[prop] : ""; };
      return { chatBg: css("#mantisChat", "backgroundColor"), ledgerBg: css(".mantis-ledger-body", "backgroundColor"), ink: css("#mantisChat .mantis-input", "color"), pageBg: css("body", "backgroundColor") };
    });
    const lum = (rgb) => { const m = rgb.match(/[\d.]+/g).slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]; };
    check("real page, dark theme: the input and the ledger take the page's dark colours", lum(dark.chatBg) < 0.05 && lum(dark.ledgerBg) < 0.05 && lum(dark.ink) > 0.6 && lum(dark.pageBg) < 0.05, dark);
    await shot(page, "agent-dark-1440.png");
    await page.evaluate(() => { document.documentElement.setAttribute("data-theme", "light"); Mantis.chat.close(); });

    /* ---------- a link to another server arrives while frames go to this one ---------- */
    await page.evaluate(() => { Mantis.agent.openLedger(false); Mantis.remote.set(true); });
    const other = SERVER.replace("127.0.0.1", "localhost");
    await page.evaluate(([u, k]) => { location.hash = "u=" + u + "&k=" + k; }, [other, token]);
    await page.waitForSelector("#mantisLinkAccept", { timeout: 10000 });
    st = await page.evaluate(() => ({ ask: document.getElementById("mantisLinkAsk").innerText, on: Mantis.remote.stats().on }));
    await page.click("#mantisLinkAccept");
    await page.waitForFunction((u) => Mantis.link.status.connected && Mantis.link.status.url === u, other, { timeout: 15000 }).catch(() => {});
    const moved = await page.evaluate(() => ({ url: Mantis.link.status.url, on: Mantis.remote.stats().on, note: Mantis.remote.stats().note }));
    check("real page: a link to another server, while camera frames go to this one, says so before the click; after it frames stop and the panel says why (they never follow the link by themselves)",
          st.on === true && /Camera frames are going to that server now/.test(st.ask) && moved.url === other && moved.on === false && /another server/.test(moved.note), [st, moved]);
    await page.evaluate(([u, k]) => Mantis.link.connect(u, k), [SERVER, token]);

    await page.evaluate(() => Mantis.link.open());
    await sleep(300);
    await page.click("#mantisLinkDisconnect");
    await sleep(300);
    st = await page.evaluate(() => ({ connected: Mantis.link.status.connected, msg: document.getElementById("mantisLinkMsg").textContent, err: document.getElementById("mantisLinkMsg").classList.contains("err"),
                                      tab: (document.querySelector("#mantisLinkPanel [role=tab][aria-selected=true]") || {}).textContent }));
    check("real page: Disconnect says that it disconnected, from where, and stays on the tab that was used ('This computer' for a server on this computer)",
          !st.connected && st.msg === "Disconnected from " + SERVER + "." && !st.err && st.tab === "This computer", st);
    await page.evaluate(() => Mantis.link.close());
    const gone = await page.evaluate(async () => { const tn = await Mantis.agent.handle("set confidence 0.6"); return tn.entries.map((e) => e.kind + ": " + e.detail).join(" | "); });
    check("real page: after Disconnect a request is not sent, and it says no server is connected", /^error: No agent server is connected/.test(gone), gone);
    await ctx.close();

    /* ====================== 720 x 430: a laptop at 200% zoom ====================== */
    ({ ctx, page } = await open(browser, { viewport: { width: 720, height: 430 } }, errors));
    await page.evaluate(() => { Mantis.agent.practice(true); Mantis.link.open("local"); });
    await sleep(400);
    bx = await page.evaluate(BOXES);
    st = await page.evaluate(() => { const p = document.getElementById("mantisLinkPanel"); return { scrolls: p.scrollHeight > p.clientHeight }; });
    check("real page, 720 x 430 (200% zoom): the connect panel (top right) keeps clear of the resting cursor (in the band above it) and ends above the ledger's button; the panel scrolls instead",
          !!bx.panel && apart(bx.panel, bx.cursor) && apart(bx.panel, bx.head) && bx.panel.t >= 0 && bx.panel.b <= bx.h && st.scrolls, [bx, st]);
    await ctx.close();

    /* ====================== 390 x 844 ====================== */
    ({ ctx, page } = await open(browser, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }, errors));
    bx = await page.evaluate(BOXES);
    check("real page, 390 x 844, at rest: the cursor in the top right corner; the page's connection chip and the ledger's button share the bottom edge; none touches another; nothing widens the page",
          !!bx.chip && apart(bx.cursor, bx.chip) && apart(bx.head, bx.chip) && apart(bx.cursor, bx.head) && bx.cursor.r <= bx.w && bx.cursor.b < 60 && bx.head.l >= 0 &&
          bx.head.t > bx.h - 120 && bx.chip.t > bx.h - 80 && !(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)), bx);
    tp = await page.evaluate(TOP_OF_PAGE);
    check("real page, 390 x 844, top of the page: the resting cursor is in the top right quarter of the window, above the MantisClaw card, and covers none of the card's title, text or buttons, the connection chip or the page's heading",
          restsClear(tp) && tp.cursor.b <= tp.leave.title.t, tp);
    await page.evaluate(() => Mantis.link.open("colab"));        // the tallest tab
    await sleep(400);
    bx = await page.evaluate(BOXES);
    st = await page.evaluate(() => { const p = document.getElementById("mantisLinkPanel"); return { scrolls: p.scrollHeight > p.clientHeight }; });
    check("real page, 390 x 844: the connect panel at its tallest ends below the resting cursor at the top and above the ledger's button and the chip at the bottom; it scrolls instead",
          !!bx.panel && apart(bx.panel, bx.cursor) && apart(bx.panel, bx.head) && apart(bx.panel, bx.chip) && bx.panel.t > bx.cursor.b && st.scrolls, [bx, st]);
    await page.evaluate(() => Mantis.link.close());
    await sleep(200);
    cov = await page.evaluate(COVERED);
    check("real page, 390 x 844, at rest: none of the page's controls at the top of the page lies under the cursor or the ledger's button, and down the whole page under 5% do (" +
          cov.covered.length + " of " + cov.controls + " controls seen at " + cov.places + " places; a little scrolling frees any of them)",
          cov.controls > 20 && cov.places > 3 && cov.covered.filter((c) => c.at === 0).length === 0 && cov.covered.length / cov.controls < 0.05, cov);
    const tipAt = await page.evaluate(() => { const s2 = Mantis.cursor.state(); return { x: s2.x - scrollX, y: s2.y - scrollY }; });
    await page.touchscreen.tap(tipAt.x + 6, tipAt.y + 8);
    await page.waitForFunction(() => Mantis.chat.isOpen, null, { timeout: 5000 }).catch(() => {});
    await page.locator("#mantisChat .mantis-need .mantis-quiet").tap();
    await sleep(400);
    bx = await page.evaluate(BOXES);
    const fit = await page.evaluate(() => {
      const c = document.getElementById("mantisChat").getBoundingClientRect();
      return { open: Mantis.chat.isOpen, chips: [...document.querySelectorAll("#mantisChat .mantis-chip")].map((b) => { const q = b.getBoundingClientRect(); return q.left >= c.left && q.right <= c.right && q.height >= 30; }),
               overflow: document.documentElement.scrollWidth > innerWidth + 1 };
    });
    check("real page, 390 x 844: a tap on the cursor opens the input; it fits the window above the connection chip, and its chips are big enough to tap",
          fit.open && !!bx.chat && bx.chat.l >= 0 && bx.chat.r <= bx.w && bx.chat.t >= 0 && apart(bx.chat, bx.chip) && fit.chips.length >= 6 && fit.chips.every(Boolean) && !fit.overflow, [bx, fit]);
    const bubbles = await page.evaluate(() => [...document.querySelectorAll(".mantis-bubble")].filter((b) => b.getBoundingClientRect().height > 0).length);
    check("real page, 390 x 844: practice mode started from the open input adds no bubble over the page (the input already says so)", bubbles === 0, bubbles);
    await shot(page, "agent-practice-phone.png");
    await watchArrivals(page);
    n0 = await page.evaluate(() => Mantis.agent.turns.length);
    await page.locator("#mantisChat .mantis-chip:not(.mantis-demo)", { hasText: /confidence/ }).tap();
    await turnDone(page, n0);
    turn = await lastTurn(page);
    arr = await page.evaluate(() => window.__arrivals.slice());
    a0 = arr.find((a) => a.id === "s1Conf");
    await sleep(500);
    await shot(page, "agent-did-phone.png");
    check("real page, 390 x 844: a tapped chip moves the real slider, and the input steps aside so the slider is seen",
          turn.entries.some((e) => e.kind === "did" && e.name === "set_confidence") && !!a0 && a0.inside && a0.inView && a0.chatOpen === false && a0.uncovered === true &&
          parseFloat(await page.evaluate(() => document.getElementById("s1Conf").value)) === 0.8, [turn.entries, arr]);
    await docked(page).catch(() => {});
    await page.locator(".mantis-ledger-head").tap();
    await sleep(300);
    bx = await page.evaluate(BOXES);
    check("real page, 390 x 844: the ledger opens inside the window, above the connection chip, and collapses again",
          !!bx.body && bx.body.l >= 0 && bx.body.r <= bx.w && bx.body.t >= 0 && apart(bx.body, bx.chip), bx);
    await page.locator(".mantis-ledger-head").tap();

    /* a control that lies under the ledger's button: scrolled up into the clear band before the cursor lands on it */
    await docked(page).catch(() => {});
    await page.evaluate(() => { Mantis.chat.close(); const r = document.getElementById("s1Depth").getBoundingClientRect(), h = document.querySelector(".mantis-ledger-head").getBoundingClientRect();
                                window.scrollBy(0, r.top - (h.top + 4)); });
    await sleep(300);
    const hidden = await page.evaluate(() => { const r = document.getElementById("s1Depth").getBoundingClientRect(), t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                                               return !!t && !!t.closest(".mantis-ledger, #mantisLayer, #mantisLinkChip"); });
    await page.evaluate(() => {
      window.__clear = null;
      Mantis.cursor.on("arrive", (a) => {
        if (!a.target || a.target.id !== "s1Depth" || window.__clear) return;
        const r = a.target.getBoundingClientRect(), t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        const low = Math.min(...[".mantis-ledger-head", "#mantisLinkChip"].map((q) => document.querySelector(q).getBoundingClientRect().top));
        window.__clear = { bottom: r.bottom, low: low, top: t ? (t.id || t.className) : null, ours: !!t && !!t.closest(".mantis-ledger, #mantisLinkChip, #mantisChat") };
      });
    });
    n0 = await page.evaluate(() => Mantis.agent.turns.length);
    await page.evaluate(() => Mantis.agent.handle(document.getElementById("s1Depth").checked ? "depth off" : "depth on"));
    await turnDone(page, n0);
    const clear = await page.evaluate(() => window.__clear);
    check("real page, 390 x 844: a control that lies under the ledger's button is scrolled up above the fixed things on the bottom edge before the cursor lands, so it is seen changing",
          hidden === true && !!clear && clear.bottom < clear.low && clear.ours === false, [hidden, clear]);

    /* the input with a phone's keyboard up (its height stood in by the test): the header and the field stay on screen */
    await docked(page).catch(() => {});
    await page.evaluate(() => Mantis.chat.open());
    await page.evaluate(() => { const s = document.documentElement.style; s.setProperty("--mantis-kb", "320px"); s.setProperty("--mantis-vh", (innerHeight - 320) + "px"); });
    await sleep(200);
    st = await page.evaluate(() => { const c = document.getElementById("mantisChat"), r = c.getBoundingClientRect(), hd = c.querySelector(".mantis-head").getBoundingClientRect(), f = c.querySelector(".mantis-input").getBoundingClientRect();
                                     return { top: r.top, head: hd.top, field: f.bottom, limit: innerHeight - 320, focus: document.activeElement.className }; });
    check("real page, 390 x 844, a 320 px keyboard: the input fits above it, header and field on screen (the list of exchanges gives way); opening it on a touch screen does not bring the keyboard up by itself",
          st.top >= 0 && st.head >= 0 && st.field <= st.limit && !/mantis-input/.test(st.focus), st);
    await page.evaluate(() => { const s = document.documentElement.style; s.setProperty("--mantis-kb", "0px"); s.removeProperty("--mantis-vh"); Mantis.chat.close(); });

    /* connected on a phone: the panel's last row stays clear of the ledger's button and the cursor */
    await page.evaluate(([u, k]) => Mantis.link.connect(u, k), [SERVER, token]);
    await docked(page).catch(() => {});
    await page.evaluate(() => Mantis.link.open());
    await sleep(400);
    bx = await page.evaluate(BOXES);
    // the connected panel also holds cloud mode's switch, so on a phone it scrolls: bring Disconnect into view, as a person would
    await page.evaluate(() => document.getElementById("mantisLinkDisconnect").scrollIntoView({ block: "nearest" }));
    await sleep(200);
    st = await page.evaluate(() => { const d = document.getElementById("mantisLinkDisconnect").getBoundingClientRect(), t = document.elementFromPoint(d.left + d.width / 2, d.top + d.height / 2);
                                     return { x: d.left + d.width / 2, y: d.top + d.height / 2, top: t ? t.id : null }; });
    await page.touchscreen.tap(st.x, st.y);
    await sleep(300);
    const after2 = await page.evaluate(() => ({ connected: Mantis.link.status.connected, ledger: Mantis.agent.ledgerOpen }));
    check("real page, 390 x 844, connected: the panel sits above the ledger's button and the resting cursor, and a tap on Disconnect disconnects (it used to open the ledger)",
          !!bx.panel && apart(bx.panel, bx.head) && apart(bx.panel, bx.cursor) && apart(bx.panel, bx.chip) && st.top === "mantisLinkDisconnect" && after2.connected === false && after2.ledger === false, [bx, st, after2]);
    await ctx.close();

    const ours = errors.filter((e) => /\/mantis\/(cursor|chat|agent)\.js/.test(e.stack));
    check("no script errors from cursor.js, chat.js or agent.js on the real page", ours.length === 0, ours);
    const others = errors.filter((e) => !/\/mantis\/(cursor|chat|agent)\.js/.test(e.stack));
    if (others.length) console.log("NOTE  " + others.length + " script error(s) from other scripts on the page (not counted here): " + JSON.stringify(others.slice(0, 3).map((e) => e.message)));
  } finally {
    if (browser) await browser.close().catch(() => {});
    try { process.kill(server.pid); } catch (e) { /* gone already */ }
    try { process.kill(pages.pid); } catch (e) { /* gone already */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log("\n" + (results.length - failed) + " passed, " + failed + " failed" + (SHOTS ? "; screenshots in " + SHOTS : ""));
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error("FAIL  the test run itself broke: " + (e && e.stack || e)); process.exit(1); });
