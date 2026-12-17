/* MantisClaw: one turn of the agent, and the ledger of what it did.

     Mantis.agent.handle(text)   -> Promise<turn>. One turn:
                                    1. Mantis.link.chat({text, history, image_b64?})   words to the server
                                    2. for each action the guard allowed, in order: fly the cursor to
                                       Mantis.actions.targetFor(name, args) (or stay put if there is none), then
                                       await Mantis.actions.run(name, args)
                                    3. for each action the guard refused: a ledger line with its rule and reason
                                    4. say the model's reply, or a short summary when it sent none
                                    Turns run one at a time: a request made while another is running waits its turn.
                                    A request to look, see or describe goes to Mantis.link.look with the current
                                    frame when the server has a vision model (and names no action of the page).
     Mantis.agent.remote(ev)     -> Promise<{ok, detail}>. An action asked by an outside agent through the server's MCP
                                    endpoint: ev = {id, kind: "do" | "refused", name, args, rule?, reason?}. "do" flies
                                    the cursor and runs the action like a turn does; "refused" only writes the ledger.
     Mantis.agent.practice(on)   -> boolean. Practice mode: no server and NO language model. A keyword matcher picks
                                    actions by the words of their names, then the same page checks, cursor and ledger
                                    run. It is labelled as such wherever it shows. Connecting a server turns it off.
     Mantis.agent.ledger         [{t, kind: "did"|"refused"|"said"|"error", name, args, rule, reason, detail, turn}]
     Mantis.agent.turns          [{id, t, text, source, mode, timing, round_ms, entries, ...}]   the lines by request
     Mantis.agent.examples()     short example requests, built from what the page's manifest offers right now
     Mantis.agent.speed          the last turn's speed: model, tokens per second, time on the server, round trip, GPU
     Mantis.agent.on("queued" | "start" | "entry" | "end" | "mode", fn)   /   .renderEntry(e)   /   .renderSpeed(s)

   The ledger is drawn on the page as a small panel, "What the agent did": every request, what was done with which
   arguments, what was refused and by which rule, what was said, and how long the model took. It goes into an element
   with id="mantisLedger" if the page has one, and floats at the bottom left otherwise.

   This file never presses a control itself and never decides what is allowed: the page's own Mantis.actions.run
   does the pressing and re-checks every call, and the server's guard has already filtered the model's picks. Text
   from the model or the server only ever reaches the page as text (textContent), never as markup. */
(function () {
  "use strict";
  const Mantis = (window.Mantis = window.Mantis || {});
  if (Mantis.agent) return;

  const LOCAL_LABEL = "Mantis \u00b7 AI";
  const PRACTICE_FLAG = "Mantis \u00b7 practice mode";
  const PRACTICE_LABEL = "Practice mode: keyword matching, no language model";
  /* An action that arrives through the server's MCP endpoint comes from some other agent that holds the token. The page
     cannot know what that agent is or where it runs, so it shows the name the agent gave for itself (if any) and says
     how the request came in, nothing more. */
  const REMOTE_BY = "asked through the MCP endpoint";
  let remoteClient = "";
  const cleanClient = (s) => (typeof s === "string" ? s.replace(/[^A-Za-z0-9 ._-]/g, "").slice(0, 32).trim() : "");
  const remoteLabel = () => (remoteClient || "Outside agent") + " \u00b7 via MCP";
  const remoteWho = () => (remoteClient ? "agent \u201c" + remoteClient + "\u201d on the MCP endpoint" : "agent on the MCP endpoint");
  const GUARD_URL = "https://github.com/grassyhilltop/mantisclaw#the-guard";
  const GUARD_LINE = "A guard lets through only this page\u2019s own actions, with arguments in range; " +
                     "what it refuses is listed here with its rule.";
  const HISTORY_TURNS = 6;
  const MAX_TURNS = 60;                 // kept in memory and in the panel
  const MAX_ACTIONS = 4;                // a turn's cap when no server has sent its policy (policy/mantis_policy.json)
  const REMOTE_HOLD_MS = 12000;         // the cursor keeps the outside agent's name this long after its last action
  const REMOTE_GROUP_MS = 20000;        // actions it asks for within this time are listed as one group
  const PICTURE = /\b(look|looking|see|seeing|what\s+is|what's|what\s+are|describe)\b/i;   // the request is about the picture
  const SEE = /\b(look|looking|see|seeing|describe)\b/i;                                    // ... and asks for a description
  const motionQuery = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const reduced = () => !!(motionQuery && motionQuery.matches);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isNum = (v) => typeof v === "number" && isFinite(v);

  const ledger = [];
  const turns = [];
  let history = [];
  let seq = 0, queue = Promise.resolve(), waiting = 0, dockTimer = 0, busy = false;
  let practiceOn = false, driver = "local", driverTimer = 0, lastSpeed = null, linkWired = false;

  const listeners = { queued: [], start: [], entry: [], end: [], mode: [] };
  function on(type, fn) {
    if (listeners[type] && typeof fn === "function") listeners[type].push(fn);
    return api;
  }
  function emit(type, a, b) {
    (listeners[type] || []).slice().forEach((fn) => { try { fn(a, b); } catch (e) { console.error(e); } });
  }

  /* ---------------- the server, as far as this file needs to know it ---------------- */

  function linkInfo() {
    const l = Mantis.link, s = l && l.status;
    return s && s.connected && s.info && typeof s.info === "object" ? s.info : null;
  }
  function connected() {
    const l = Mantis.link;
    return !!(l && l.status && l.status.connected);
  }
  function gpuName() {                  // "Tesla T4, 1034 MiB, 15360 MiB" -> "Tesla T4"
    const info = linkInfo(), g = info && info.gpu;
    return typeof g === "string" && g.trim() ? clip(g.split("\n")[0].split(",")[0].trim(), 40) : "";
  }
  function maxActions() {
    const info = linkInfo(), p = info && info.policy;
    return p && isNum(p.max_actions_per_turn) && p.max_actions_per_turn > 0 ? Math.floor(p.max_actions_per_turn) : MAX_ACTIONS;
  }
  function wireLink() {
    const l = Mantis.link;
    if (linkWired || !l || typeof l.on !== "function") return;
    linkWired = true;
    try { l.on("change", linkChanged); } catch (e) { /* the page's link script decides what it offers */ }
  }
  function linkChanged() {
    if (practiceOn && connected()) practice(false);       // a real server now answers: the matcher steps aside
    else { showLabel(); emit("mode", { practice: practiceActive() }); }
  }

  /* ---------------- words ---------------- */

  function clip(s, n) {
    s = String(s);
    return s.length > n ? s.slice(0, n - 1) + "\u2026" : s;
  }
  function fmtArgs(args) {
    if (args == null) return "";
    if (typeof args !== "object" || Array.isArray(args)) return clip(JSON.stringify(args), 120);
    return clip(Object.keys(args).map((k) => k + ": " + JSON.stringify(args[k])).join(", "), 120);
  }
  function fmtMs(v) {
    return v < 1000 ? Math.round(v) + " ms" : (v / 1000).toFixed(v < 10000 ? 2 : 1) + " s";
  }
  /* "set_depth" {on: false} -> "Depth off"; "set_confidence" {value: 0.7} -> "Confidence 0.7" */
  function phrase(name, args) {
    let words = String(name || "").replace(/^(set|toggle)_/, "").replace(/_/g, " ").trim() || "action";
    words = words.charAt(0).toUpperCase() + words.slice(1);
    const keys = args && typeof args === "object" ? Object.keys(args) : [];
    const bits = keys.map((k) => {
      const v = args[k];
      if (typeof v === "boolean") return keys.length === 1 || k === "on" ? (v ? "on" : "off") : k + " " + (v ? "on" : "off");
      return typeof v === "string" ? v.replace(/_/g, " ") : JSON.stringify(v);
    });
    return clip(words + (bits.length ? " " + bits.join(", ") : ""), 80);
  }
  function refusalLine(e) {
    if (e.rule === "page") return "Refused " + e.name + ": " + (e.reason || "the page said no");
    return "Refused " + e.name + (e.rule ? " (rule " + e.rule + ")" : "") + (e.reason ? ": " + e.reason : "");
  }
  /* Why a turn failed, in words a person can act on. link.js gives its errors a code; a page with another link script
     may only give a status number or the browser's own wording for a request that never arrived. */
  function explain(e) {
    const status = e && (e.status || (e.response && e.response.status));
    const code = e && typeof e.code === "string" ? e.code.replace(/-/g, "_") : "";
    const msg = String((e && e.message) || e || "");
    if (code === "not_connected") return "No agent server is connected yet. Connect one first.";
    if (code === "no_link") return "This page cannot reach an agent server (its link script is missing).";
    if (code === "token" || status === 401 || status === 403 || /\b40[13]\b|unauthori[sz]ed|wrong token|bad token/i.test(msg))
      return "The agent server did not accept the token. Connect again with a fresh link.";
    if (code === "network" || code === "timeout" || (e && (e.name === "AbortError" || e.name === "TimeoutError")) ||
        /failed to fetch|networkerror|load failed|network request failed|timed? ?out/i.test(msg))
      return "Could not reach the agent server. Is it still running?";
    if (code === "origin") return clip(msg, 220);                    // link.js says which --origins to start the server with
    if (status === 413) return "That was too much to send to the agent server.";
    if (status === 501) return "The agent server has no model for that." + (code === "server" && msg ? " " + clip(msg, 160) : "");
    if (status >= 500) return "The agent server had a problem (" + status + "). Its model may still be loading.";
    if (status) return "The agent server answered with an error (" + status + ").";
    return "Something went wrong: " + clip(msg || "no details", 120);
  }

  /* ---------------- practice mode: a keyword matcher, no language model ---------------- */

  const SKIP = ["set", "toggle", "run", "do"];              // words of an action's name that need not be said
  const OFF = ["off", "stop", "disable", "hide"];           // any of these makes an on/off argument false
  const wordsOf = (s) => String(s == null ? "" : s).toLowerCase().match(/[a-z0-9]+/g) || [];
  /* The same matching as the server's stand-in for the model (fake_llm in server/mantis_server.py): an action is
     picked when every word of its name, less the words above, is in the text. An on/off argument is true unless a word
     above says otherwise; a number argument takes the first number in the text; a choice takes the first of its listed
     values whose words are in the text. Free text arguments are left out. 'call some_name({"k": "v"})' proposes that
     call as written, so that a refusal can be tried. */
  function match(text, manifest) {
    text = String(text == null ? "" : text);
    const words = wordsOf(text), low = text.toLowerCase(), calls = [];
    ((manifest && manifest.actions) || []).forEach((a) => {
      const keys = wordsOf(a && a.name).filter((w) => SKIP.indexOf(w) < 0);
      if (!keys.length || !keys.every((k) => words.indexOf(k) >= 0)) return;
      const args = {}, params = a.params || {};
      Object.keys(params).forEach((p) => {
        const spec = params[p] || {};
        if (spec.type === "boolean") args[p] = !OFF.some((w) => words.indexOf(w) >= 0);
        else if (spec.type === "number") { const n = text.match(/-?\d+(?:\.\d+)?/); if (n) args[p] = parseFloat(n[0]); }
        else if (spec.type === "enum") {
          const hit = (spec.values || []).filter((v) => low.indexOf(String(v).toLowerCase().replace(/_/g, " ")) >= 0);
          if (hit.length) args[p] = hit[0];
        }
      });
      calls.push({ name: a.name, args: args });
    });
    const m = text.match(/call (\w+)\((.*)\)/);
    if (m) { try { calls.push({ name: m[1], args: JSON.parse(m[2] || "{}") }); } catch (e) { /* not JSON: no call */ } }
    return calls;
  }
  function pageManifest() {
    const a = Mantis.actions;
    try { return (a && typeof a.manifest === "function" && a.manifest()) || { actions: [] }; } catch (e) { return { actions: [] }; }
  }
  function pageState() {
    const a = Mantis.actions;
    try { return (a && typeof a.state === "function" && a.state()) || {}; } catch (e) { return {}; }
  }
  /* Would the page take this call? Its own check when it has one, else: every argument that is not optional is there. */
  function passes(call, manifest) {
    const a = Mantis.actions;
    if (a && typeof a.check === "function") { try { return !!a.check(call.name, call.args).allow; } catch (e) { return false; } }
    const def = ((manifest && manifest.actions) || []).find((x) => x.name === call.name);
    if (!def || !call.args || typeof call.args !== "object") return false;
    return Object.keys(def.params || {}).every((p) => def.params[p].optional || call.args[p] !== undefined);
  }
  function practiceActive() { return practiceOn && !connected(); }
  function practice(yes) {
    wireLink();
    let want = !!yes;
    if (want && connected()) want = false;                  // a server is connected: its model answers, not the matcher
    if (want === practiceOn) return practiceOn;
    practiceOn = want;
    showLabel();
    const c = Mantis.cursor;
    if (c && practiceOn) {
      const ex = examples()[0];
      c.say(PRACTICE_LABEL + ".", { lines: ex ? [{ text: "Try: " + ex, tone: "note" }] : [] });
    }
    emit("mode", { practice: practiceActive() });
    paint();
    return practiceOn;
  }

  /* ---------------- example requests, from what the page offers ---------------- */

  /* Each is offered only if the manifest has the action (and the listed value). In practice mode an example is kept
     only if the keyword matcher turns it into calls the page would take, so every one shown can really be done. */
  const EXAMPLES = [
    { needs: ["start_camera"], when: (s) => s.running !== true && s.source !== "webcam", text: "start the camera" },
    { needs: ["set_depth", "on"], text: (s) => (s.depth === false ? "turn the depth map on" : "turn the depth map off") },
    { needs: ["find_things"], text: "find the cups" },
    { needs: ["set_confidence", "value"], text: (s) => (s.confidence >= 0.75 ? "lower confidence to 0.4" : "raise confidence to 0.8") },
    { needs: ["set_hands", "on"], text: (s) => (s.hands === true ? "hide hands" : "show hands") },
    { needs: ["arm_skill", "skill", "pick_up"], text: "pick up the teddy" },
    { text: "what do you see?" },
    { needs: ["set_view", "view", "from_above"],
      text: (s) => (((s.world_view && s.world_view.view) || s.view) === "from_above" ? "view from behind" : "view from above") },
    { needs: ["set_objects", "on"], text: (s) => (s.objects === false ? "turn objects on" : "turn objects off") },
    { needs: ["set_mirror", "on"], text: (s) => (s.mirror === false ? "turn the mirror on" : "turn the mirror off") },
  ];
  function examples() {
    const manifest = pageManifest(), state = pageState(), list = manifest.actions || [];
    if (!list.length) return [];
    const has = (name, param, value) => {
      const a = list.find((x) => x && x.name === name), spec = a && param ? (a.params || {})[param] : null;
      if (!a) return false;
      if (!param) return true;
      return !!spec && (value === undefined || (Array.isArray(spec.values) && spec.values.indexOf(value) >= 0));
    };
    const keyword = practiceActive(), out = [];
    EXAMPLES.forEach((ex) => {
      if (out.length >= 8) return;
      if (ex.needs && !has(ex.needs[0], ex.needs[1], ex.needs[2])) return;
      let text;
      try {
        if (ex.when && !ex.when(state)) return;
        text = typeof ex.text === "function" ? ex.text(state) : ex.text;
      } catch (e) { return; }
      if (keyword) {
        const calls = match(text, manifest);
        if (!calls.length || !calls.every((c) => passes(c, manifest))) return;
      }
      out.push(text);
    });
    return out;
  }

  /* ---------------- the ledger ---------------- */

  function note(turn, entry) {
    entry.t = Date.now();
    entry.turn = turn.id;
    ledger.push(entry);
    turn.entries.push(entry);
    emit("entry", entry, turn);
    paint();
    return entry;
  }

  function make(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  /* One line of the ledger as an element. chat.js uses the same lines in its short list. */
  function renderEntry(e) {
    const li = make("li", "mantis-entry mantis-" + e.kind);
    if (e.kind === "did" || e.kind === "refused") {
      li.appendChild(make("span", "mantis-tag", e.kind === "did" ? "Did" : "Refused"));
      li.appendChild(make("code", "mantis-name", clip(String(e.name), 60)));
      const a = fmtArgs(e.args);
      if (a) li.appendChild(make("code", "mantis-args", a));
      if (e.by === "remote") li.appendChild(make("span", "mantis-by", REMOTE_BY));
      const why = make("span", "mantis-why");
      if (e.kind === "refused") {
        if (e.rule === "page") why.appendChild(make("span", "mantis-rule", "the page"));
        else if (e.rule) why.appendChild(make("span", "mantis-rule", "rule " + clip(String(e.rule), 8)));
        why.appendChild(document.createTextNode(clip(e.reason || "not allowed", 200)));
        if (e.checked === "page" && e.rule !== "page") why.appendChild(make("span", "mantis-checked", " (checked by the page itself)"));
        li.appendChild(why);
      } else if (e.detail) {
        why.textContent = clip(e.detail, 200);
        li.appendChild(why);
      }
    } else if (e.kind === "said") {
      li.appendChild(make("span", "mantis-tag", "Said"));
      li.appendChild(document.createTextNode(clip(e.detail || "", 600)));
      if (e.via === "look") {
        li.appendChild(make("span", "mantis-why", "from the camera picture" + (e.model ? ", by " + clip(String(e.model), 40) : "") +
                                                 (isNum(e.ms) ? ", " + fmtMs(e.ms) : "")));
      }
    } else {
      li.appendChild(make("span", "mantis-tag", "Problem"));
      li.appendChild(document.createTextNode(clip(e.detail || "", 300)));
    }
    return li;
  }

  /* How fast a turn was. People weighing this up care about the delay, so the numbers are kept apart: what the model
     did (tokens per second), the whole time on the server, and the round trip as this page measured it. */
  function speedOf(turn) {
    if (turn.mode === "practice") return { practice: true, label: PRACTICE_LABEL };
    const t = turn.timing || {};
    return { model: t.model ? clip(String(t.model), 48) : "", vision: turn.mode === "vision",
             tokens_per_s: isNum(t.tokens_per_s) && t.tokens_per_s > 0 ? t.tokens_per_s : null,
             output_tokens: isNum(t.output_tokens) ? t.output_tokens : null,
             server_ms: isNum(t.total_ms) ? t.total_ms : null, load_ms: isNum(t.load_ms) && t.load_ms >= 500 ? t.load_ms : null,
             round_ms: isNum(turn.round_ms) ? turn.round_ms : null, gpu: turn.gpu || "", guard: t.guard ? clip(String(t.guard), 12) : "" };
  }
  function speedText(s) {
    if (!s) return "";
    if (s.practice) return PRACTICE_LABEL;
    const bits = [];
    if (s.model) bits.push((s.vision ? "vision model " : "model ") + s.model);
    if (s.tokens_per_s != null) bits.push(s.tokens_per_s + " tokens/s");
    if (s.server_ms != null) bits.push(fmtMs(s.server_ms) + " on the server");
    if (s.load_ms != null) bits.push("of which " + fmtMs(s.load_ms) + " loading the model");
    if (s.round_ms != null) bits.push(fmtMs(s.round_ms) + " round trip");
    if (s.gpu) bits.push(s.gpu);
    if (s.guard) bits.push("guard " + s.guard);
    return bits.join(" \u00b7 ");
  }
  /* The same numbers as an element: the figures in a row, the model and GPU under them. */
  function renderSpeed(s) {
    const box = make("div", "mantis-speed");
    if (!s) return box;
    if (s.practice) { box.classList.add("mantis-practice"); box.appendChild(make("span", "mantis-speed-what", PRACTICE_LABEL)); return box; }
    const row = make("div", "mantis-stats");
    const stat = (value, label, title) => {
      const cell = make("span", "mantis-stat");
      cell.appendChild(make("b", "", value));
      cell.appendChild(document.createTextNode(" " + label));
      if (title) cell.title = title;
      row.appendChild(cell);
    };
    if (s.tokens_per_s != null) stat(String(s.tokens_per_s), "tokens/s", "How fast the model wrote its answer");
    if (s.server_ms != null) stat(fmtMs(s.server_ms), "server", "The whole request on the server: model and guard");
    if (s.round_ms != null) stat(fmtMs(s.round_ms), "round trip", "From sending the request to having the answer, measured in this page");
    if (row.childNodes.length) box.appendChild(row);
    const what = [];
    if (s.model) what.push((s.vision ? "vision model " : "model ") + s.model);
    if (s.gpu) what.push(s.gpu);
    if (s.load_ms != null) what.push(fmtMs(s.load_ms) + " of that loading the model");
    if (s.guard) what.push("guard " + s.guard);
    if (s.idle) what.push("no request yet");
    if (what.length) box.appendChild(make("span", "mantis-speed-what", what.join(" \u00b7 ")));
    box.setAttribute("aria-label", "Speed: " + (speedText(s) || "no request yet"));
    return box;
  }
  /* What the input's header shows: the last turn's numbers, or what is connected when nothing was asked yet. */
  function currentSpeed() {
    if (practiceActive()) return { practice: true, label: PRACTICE_LABEL };
    const info = linkInfo();
    if (!info) return null;
    if (lastSpeed && !lastSpeed.practice) return lastSpeed;
    return { model: info.model ? clip(String(info.model), 48) : "", gpu: gpuName(), idle: true };
  }

  function exportLedger() {
    const iso = (t) => new Date(t).toISOString();
    return {
      what: "MantisClaw ledger: what the agent did on this page, what was refused and by which rule",
      exported: iso(Date.now()),
      turns: turns.map((turn) => {
        const out = { id: turn.id, at: iso(turn.t), asked: turn.text, by: turn.source === "remote" ? (turn.who || remoteWho()) : "person on the page",
                      mode: turn.mode || (turn.source === "remote" ? "remote" : "model") };
        if (turn.mode === "practice") out.note = PRACTICE_LABEL;
        else if (turn.source !== "remote") out.speed = speedOf(turn);
        out.entries = turn.entries.map((e) => {
          const line = { at: iso(e.t), kind: e.kind };
          ["name", "args", "rule", "reason", "detail", "checked", "ms", "model"].forEach((k) => { if (e[k] !== undefined && e[k] !== "") line[k] = e[k]; });
          if (e.by === "remote") line.asked_by = turn.who || remoteWho();
          return line;
        });
        return out;
      }),
    };
  }
  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; }
    } catch (e) { /* no permission: try the older way */ }
    try {
      const ta = make("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
      document.documentElement.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return !!ok;
    } catch (e) { return false; }
  }

  let root = null, headBtn, bodyEl, scrollEl, listEl, emptyEl, didTally, refusedTally, copyBtn, copyNote, isOpen = false, floating = true;
  let copyTimer = 0;
  function mount(host) {
    if (root) root.remove();
    floating = !host;
    root = make("section", "mantis-ledger " + (floating ? "mantis-float" : "mantis-inline"));
    root.setAttribute("aria-label", "What the agent did");
    headBtn = make("button", "mantis-ledger-head");
    headBtn.type = "button";
    headBtn.setAttribute("aria-expanded", "false");
    headBtn.setAttribute("aria-controls", "mantisLedgerBody");
    headBtn.title = "What the agent did, and what was refused";
    const title = make("span", "mantis-ledger-title");
    title.appendChild(make("span", "mantis-long", "What the agent did"));
    title.appendChild(make("span", "mantis-short", "Agent ledger"));
    headBtn.appendChild(title);
    didTally = make("span", "mantis-tally mantis-tally-did");
    refusedTally = make("span", "mantis-tally mantis-tally-refused");
    headBtn.append(didTally, refusedTally, make("span", "mantis-chev"));
    headBtn.addEventListener("click", () => {
      setOpen(!isOpen);
      /* asked for by hand: if the input lies over it (a narrow window), the input closes; the cursor reopens it */
      const chat = document.getElementById("mantisChat");
      if (isOpen && chat && overlaps(chat) && Mantis.chat && typeof Mantis.chat.close === "function") Mantis.chat.close();
    });

    bodyEl = make("div", "mantis-ledger-body");
    bodyEl.id = "mantisLedgerBody";
    bodyEl.hidden = true;
    const guard = make("p", "mantis-guard-line", GUARD_LINE + " ");
    const how = make("a", "", "How the guard works");
    how.href = GUARD_URL;
    how.target = "_blank";
    how.rel = "noopener";
    guard.appendChild(how);
    scrollEl = make("div", "mantis-ledger-scroll");
    emptyEl = make("p", "mantis-ledger-empty", "Nothing yet. Tap the Mantis cursor and ask for something.");
    listEl = make("ol", "mantis-turns");
    scrollEl.append(emptyEl, listEl);
    const foot = make("div", "mantis-ledger-foot");
    copyBtn = make("button", "mantis-copy", "Copy as JSON");
    copyBtn.type = "button";
    copyBtn.title = "Copy this ledger as JSON";
    copyNote = make("span", "mantis-copy-note");
    copyNote.setAttribute("role", "status");
    copyBtn.addEventListener("click", async () => {
      const ok = await copyText(JSON.stringify(exportLedger(), null, 2));
      copyNote.textContent = ok ? "Copied." : "Could not copy here.";
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { copyNote.textContent = ""; }, 2500);
    });
    foot.append(copyBtn, copyNote);
    bodyEl.append(guard, scrollEl, foot);
    root.append(headBtn, bodyEl);
    if (host) { host.textContent = ""; host.appendChild(root); }
    else document.documentElement.appendChild(root);
    isOpen = false;
    paint();
    return root;
  }
  function setOpen(yes) {
    if (!root) return;
    isOpen = !!yes;
    root.classList.toggle("mantis-open", isOpen);
    bodyEl.hidden = !isOpen;
    headBtn.setAttribute("aria-expanded", String(isOpen));
    if (isOpen) scrollEl.scrollTop = scrollEl.scrollHeight;
  }
  /* Does the open list lie over (or under) this element? Only a floating ledger can. */
  function overlaps(el) {
    if (!root || !isOpen || !floating || !el) return false;
    const a = bodyEl.getBoundingClientRect(), b = el.getBoundingClientRect();
    return b.width > 0 && b.height > 0 && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  }
  /* A refusal opens the panel by itself, so it cannot be missed. Not in a narrow window, where the open panel would
     cover the control the cursor is pointing at and most of the page: there the bubble at the cursor and the red count
     on the panel's button show it. And not where it would lie on top of the open input. */
  function reveal() {
    if (!root || isOpen) return;
    if (floating && (document.documentElement.clientWidth || window.innerWidth) < 640) return;
    setOpen(true);
    if (overlaps(document.getElementById("mantisChat")) || coversCursor()) setOpen(false);
  }
  /* Is the cursor out on the page, pointing at something that the open list now lies over? */
  function coversCursor() {
    const c = Mantis.cursor, s = c && c.state ? c.state() : null;
    if (!root || !isOpen || !floating || !s || !s.shown || s.docked) return false;
    const b = bodyEl.getBoundingClientRect(), x = s.x - window.scrollX, y = s.y - window.scrollY, pad = 40;
    return x > b.left - pad && x < b.right + pad && y > b.top - pad && y < b.bottom + pad;
  }
  /* The cursor is about to land on a control that lies under the open list: the list folds away so that the control
     can be seen changing. Its button stays where it was, with the counts. */
  function stepAside(a) {
    if (!root || !isOpen || !floating || !a || !a.rect) return;
    const b = bodyEl.getBoundingClientRect(), r = a.rect, pad = 14;
    if (r.left > b.right + pad || r.right < b.left - pad || r.top > b.bottom + pad || r.bottom < b.top - pad) return;
    setOpen(false);
  }
  function paint() {
    if (!root) return;
    let did = 0, refused = 0;
    ledger.forEach((e) => { if (e.kind === "did") did++; else if (e.kind === "refused") refused++; });
    didTally.textContent = did + " done";
    didTally.hidden = !did;
    refusedTally.textContent = refused + " refused";
    refusedTally.hidden = !refused;
    root.classList.toggle("mantis-has-tally", did + refused > 0);
    emptyEl.hidden = turns.length > 0;
    copyBtn.disabled = turns.length === 0;
    listEl.textContent = "";
    turns.forEach((turn) => {
      const li = make("li", "mantis-turn" + (turn.source === "remote" ? " mantis-remote" : ""));
      const head = make("div", "mantis-turn-head");
      head.appendChild(make("span", "mantis-ask", clip(turn.text, 300)));
      const when = make("time", "", new Date(turn.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
      when.dateTime = new Date(turn.t).toISOString();
      head.appendChild(when);
      li.appendChild(head);
      const ul = make("ul", "mantis-entries");
      turn.entries.forEach((e) => ul.appendChild(renderEntry(e)));
      li.appendChild(ul);
      if (turn.queued) li.appendChild(make("div", "mantis-wait", "Waiting for the request before it\u2026"));
      else if (turn.running) li.appendChild(make("div", "mantis-wait", "Working\u2026"));
      else if (turn.source !== "remote" && (turn.mode === "practice" || turn.timing || turn.round_ms != null)) li.appendChild(renderSpeed(speedOf(turn)));
      listEl.appendChild(li);
    });
    if (isOpen) scrollEl.scrollTop = scrollEl.scrollHeight;
  }

  /* ---------------- who is driving the cursor ---------------- */

  function showLabel() {
    const c = Mantis.cursor;
    if (c) c.show(driver === "remote" ? remoteLabel() : practiceActive() ? PRACTICE_FLAG : LOCAL_LABEL);
  }
  function setDriver(who) {
    clearTimeout(driverTimer);
    driver = who;
    showLabel();
  }
  /* Out on the page after pressing something: stay long enough to be read, then go back to the resting place. */
  function dockLater(ms) {
    const c = Mantis.cursor;
    clearTimeout(dockTimer);
    if (c) dockTimer = setTimeout(() => { if (!busy) c.dock(); }, ms);
  }

  /* ---------------- one turn ---------------- */

  function acceptsImages() {
    const info = linkInfo();
    return !!(info && Array.isArray(info.model_capabilities) && info.model_capabilities.indexOf("vision") >= 0);
  }
  /* Is this a request to describe the picture? "look around" and "look at the cup" are not: they name something the
     page can do (an action, or one of an action's listed choices), so they go to the model as an ordinary request. */
  function wantsLook(text) {
    if (!SEE.test(text)) return false;
    const manifest = pageManifest();
    if (match(text, manifest).length) return false;
    const said = " " + wordsOf(text).join(" ") + " ";
    return !(manifest.actions || []).some((a) => Object.keys((a && a.params) || {}).some((p) => {
      const spec = a.params[p];
      return !!spec && spec.type === "enum" && (spec.values || []).some((v) => {
        const words = wordsOf(v).join(" ");
        return SEE.test(words) && said.indexOf(" " + words + " ") >= 0;
      });
    }));
  }

  function newTurn(text, source) {
    const turn = { id: ++seq, t: Date.now(), text: text, source: source, mode: null, queued: false, running: true, timing: null,
                   round_ms: null, gpu: "", entries: [], reply: "", spoken: "", sent_image: false };
    turns.push(turn);
    while (turns.length > MAX_TURNS) turns.shift();
    while (ledger.length > MAX_TURNS * 6) ledger.shift();
    return turn;
  }

  /* Fly to the control, press it through the page's own run(), and write down what happened. */
  async function carryOut(turn, name, args, okRule, by) {
    const cursor = Mantis.cursor, actions = Mantis.actions;
    const extra = by ? { by: by } : {};
    if (!actions || typeof actions.run !== "function") {
      return { r: { ok: false, detail: "this page has no actions to run" }, moved: false,
               entry: note(turn, Object.assign({ kind: "refused", name: name, args: args, rule: "page", reason: "this page has no actions to run" }, extra)) };
    }
    let target = null, moved = false, taken = true;
    /* a call the page's own check will refuse is not pointed at: flying to a control promises that it will be pressed */
    if (typeof actions.check === "function") { try { taken = !!actions.check(name, args).allow; } catch (e) { taken = true; } }
    if (taken) { try { target = actions.targetFor ? actions.targetFor(name, args) : null; } catch (e) { target = null; } }
    if (target && cursor) { await cursor.moveTo(target, { note: phrase(name, args) }); moved = true; }
    let r;
    try { r = (await actions.run(name, args)) || { ok: false, detail: "the page gave no answer" }; }
    catch (e) { r = { ok: false, detail: "the page could not do it: " + clip((e && e.message) || e, 100) }; }
    let entry;
    if (r.ok) {
      entry = note(turn, Object.assign({ kind: "did", name: name, args: args, rule: okRule.rule || "G0", reason: okRule.reason || "allowed",
                                         detail: r.detail ? String(r.detail) : "" }, extra));
    } else if (r.rule) {
      /* the page's own copy of the guard's rules refused it */
      entry = note(turn, Object.assign({ kind: "refused", name: name, args: args, rule: String(r.rule), checked: "page",
                                         reason: r.reason ? String(r.reason) : (r.detail ? String(r.detail) : "not allowed") }, extra));
    } else {
      /* allowed, but the page would not or could not do it just now */
      entry = note(turn, Object.assign({ kind: "refused", name: name, args: args, rule: "page", reason: r.detail ? String(r.detail) : "the page said no" }, extra));
    }
    return { r: r, entry: entry, moved: moved };
  }

  async function runTurn(turn) {
    const cursor = Mantis.cursor, link = Mantis.link, actions = Mantis.actions, text = turn.text;
    wireLink();
    turn.queued = false;
    clearTimeout(dockTimer);
    busy = true;
    setDriver("local");
    emit("start", turn);
    paint();
    if (cursor) cursor.show();

    const did = [], refused = [];
    let moved = false, failed = false, words = "";
    try {
      const live = connected();
      if (!live && practiceOn) turn.mode = "practice";
      else if (!link || typeof link.chat !== "function") throw Object.assign(new Error("no link"), { code: "no_link" });
      else if (!live) throw Object.assign(new Error("not connected"), { code: "not_connected" });
      else turn.mode = "model";

      let res = null;
      if (turn.mode === "practice") {
        const t0 = performance.now();
        const calls = match(text, pageManifest());
        turn.round_ms = Math.round(performance.now() - t0);
        res = { reply: "", actions: calls.slice(0, maxActions()),
                denied: calls.slice(maxActions()).map((c) => ({ name: c.name, args: c.args, rule: "G9", checked: "page",
                                                                reason: "more than " + maxActions() + " actions in one turn" })) };
      } else {
        if (cursor) { cursor.busy(true); cursor.say("thinking\u2026", { hold: true, tone: "thinking" }); }
        turn.gpu = gpuName();
        const info = linkInfo();
        if (wantsLook(text) && info && info.vision_model && typeof link.look === "function" && actions && typeof actions.frame === "function") {
          /* a question about the picture: the server's vision model answers from the frame the models see now */
          let jpeg = null;
          try { jpeg = await actions.frame(); } catch (e) { jpeg = null; }
          if (jpeg) {
            turn.mode = "vision";
            turn.sent_image = true;
            const t0 = performance.now();
            const seen = (await link.look(jpeg, text)) || {};
            turn.round_ms = Math.round(performance.now() - t0);
            turn.timing = { model: seen.model || info.vision_model, total_ms: seen.ms, tokens_per_s: seen.tokens_per_s };
            words = clip(String(seen.answer == null ? "" : seen.answer).trim(), 600) || "The vision model gave no answer.";
            note(turn, { kind: "said", detail: words, via: "look", ms: isNum(seen.ms) ? seen.ms : turn.round_ms,
                         model: String(seen.model || info.vision_model) });
          }
        }
        if (turn.mode !== "vision") {
          const req = { text: text, history: history.slice() };
          if (PICTURE.test(text) && acceptsImages() && actions && typeof actions.frame === "function") {
            /* the picture goes along only when the request is about it and the server's model can take one */
            try {
              const jpeg = await actions.frame();
              if (jpeg) { req.image_b64 = jpeg; turn.sent_image = true; }
            } catch (e) { /* no frame right now: ask without it */ }
          }
          const t0 = performance.now();
          res = (await link.chat(req)) || {};
          turn.round_ms = Math.round(performance.now() - t0);
          turn.timing = res.timing && typeof res.timing === "object" ? res.timing : null;
          turn.reply = typeof res.reply === "string" ? res.reply.trim() : "";
        }
        if (cursor) cursor.busy(false);
        paint();
      }

      if (res) {
        const allowed = Array.isArray(res.actions) ? res.actions : [];
        const denied = Array.isArray(res.denied) ? res.denied : [];
        for (const a of allowed) {
          /* arguments that are not an object go to the page as they are in practice mode: its own check refuses them */
          const name = String(a && a.name), bare = turn.mode === "practice" && a && a.args !== undefined;
          const args = a && a.args && typeof a.args === "object" ? a.args : (bare ? a.args : {});
          const done = await carryOut(turn, name, args, { rule: a && a.rule, reason: a && a.reason }, "");
          moved = moved || done.moved;
          if (done.r.ok) did.push(done.entry);
          else {
            refused.push(done.entry);
            if (cursor) cursor.say(refusalLine(done.entry), { tone: "error" });
          }
          await sleep(reduced() ? 150 : (done.r.ok ? 700 : 1500));   // long enough to see what changed before moving on
        }
        for (const d of denied) {
          const e = { kind: "refused", name: String(d && d.name), args: d ? d.args : undefined,
                      rule: d && d.rule ? String(d.rule) : "", reason: d && d.reason ? String(d.reason) : "" };
          if (d && d.checked) e.checked = d.checked;
          refused.push(note(turn, e));
        }
        words = turn.reply;
        if (turn.mode === "practice" && !did.length && !refused.length) {
          const ex = examples()[0];
          words = "No action\u2019s name matched those words." + (ex ? " Try: " + ex + "." : "");
        } else if (!words) {
          if (did.length) words = "Done: " + did.map((e) => phrase(e.name, e.args).toLowerCase()).join(", ") + ".";
          else if (refused.length) words = "I did not do that.";
          else words = "I found nothing to do for that.";
        }
        note(turn, { kind: "said", detail: words });
      }

      const lines = refused.map((e) => ({ text: refusalLine(e), tone: "refused" }));
      turn.spoken = [words].concat(lines.map((l) => l.text)).join(" ");
      if (turn.mode === "practice") lines.push({ text: PRACTICE_LABEL, tone: "note" });
      if (cursor) cursor.say(words, { lines: lines });
      if (refused.length) reveal();

      if (turn.mode !== "practice") {                        // the matcher has no use for a history
        history.push({ role: "user", content: clip(text, 1000) });
        /* What was really done goes back as data, not as words: the server turns it into the tool-call messages the
           model knows. Written into the text ("[did: set_depth(on: false)]") a small model starts answering in that
           text form and stops pressing anything (measured on a T4: 9 of 42 requests right, against 42 of 42). */
        history.push({ role: "assistant", content: clip(words, 300),
                       actions: did.map((e) => ({ name: e.name, args: e.args && typeof e.args === "object" ? e.args : {},
                                                  result: clip(String(e.detail == null || e.detail === "" ? "Done." : e.detail), 200) })) });
        history = history.slice(-HISTORY_TURNS * 2);
      }
    } catch (e) {
      failed = true;
      const sorry = explain(e);
      note(turn, { kind: "error", detail: sorry });
      turn.spoken = sorry;
      if (cursor) { cursor.busy(false); cursor.say(sorry, { tone: "error" }); }
      reveal();
      console.warn("Mantis: the turn failed:", e);
    } finally {
      busy = false;
      turn.running = false;
      if (cursor) cursor.busy(false);
      if (turn.mode === "practice" || turn.round_ms != null) lastSpeed = speedOf(turn);
      paint();
      emit("end", turn);
      if (cursor && (moved || !cursor.state().docked))
        dockLater(failed ? 2500 : Math.max(2800, Math.min(7000, 1800 + turn.spoken.length * 45)));
    }
    return turn;
  }

  /* Turns run one after another: a second request waits for the first to finish pressing things. */
  function enqueue(job) {
    waiting++;
    const next = queue.then(job);
    queue = next.then(() => { waiting--; }, () => { waiting--; });
    return next;
  }
  function handle(text) {
    text = String(text == null ? "" : text).replace(/\s+/g, " ").trim().slice(0, 2000);
    if (!text) return Promise.resolve(null);
    const turn = newTurn(text, "you");
    turn.queued = waiting > 0;
    emit("queued", turn);
    paint();
    return enqueue(() => runTurn(turn));
  }

  /* ---------------- an outside agent, through the server's MCP endpoint ---------------- */

  function remoteTurn() {
    const last = turns[turns.length - 1];
    if (last && last.source === "remote" && last.who === remoteWho() && Date.now() - last.touched < REMOTE_GROUP_MS) return last;
    const turn = newTurn((remoteClient ? "Agent \u201c" + remoteClient + "\u201d" : "An outside agent") + ", through the server\u2019s MCP endpoint", "remote");
    turn.mode = "remote";
    turn.who = remoteWho();
    turn.running = false;
    turn.touched = Date.now();
    emit("queued", turn);
    return turn;
  }
  async function runRemote(ev, answer) {
    const cursor = Mantis.cursor;
    const name = String(ev.name == null ? "" : ev.name), args = ev.args && typeof ev.args === "object" ? ev.args : {};
    let out = { ok: false, detail: "nothing was done" }, moved = false;
    clearTimeout(dockTimer);
    busy = true;
    remoteClient = cleanClient(ev.client);
    setDriver("remote");
    const turn = remoteTurn();
    turn.running = true;
    emit("start", turn);
    try {
      if (ev.kind === "refused") {
        const e = note(turn, { kind: "refused", name: name, args: ev.args, rule: ev.rule ? String(ev.rule) : "", by: "remote",
                               reason: ev.reason ? String(ev.reason) : "the guard refused it" });
        out = { ok: false, detail: refusalLine(e) };
        answer(out);
        if (cursor) cursor.say(refusalLine(e), { tone: "error" });
        reveal();
      } else {
        const done = await carryOut(turn, name, args, { rule: "G0", reason: "allowed" }, "remote");
        moved = done.moved;
        out = { ok: !!done.r.ok, detail: clip(done.r.detail == null ? "" : String(done.r.detail), 300) };
        answer(out);                                         // the outside agent need not wait for the pause below
        if (!done.r.ok) { if (cursor) cursor.say(refusalLine(done.entry), { tone: "error" }); reveal(); }
        else if (cursor && !moved) cursor.say(phrase(name, args));
        await sleep(reduced() ? 150 : 600);
      }
    } catch (e) {
      out = { ok: false, detail: "the page could not do it: " + clip((e && e.message) || e, 100) };
      note(turn, { kind: "error", detail: out.detail, by: "remote" });
      console.warn("Mantis: a remote action failed:", e);
    } finally {
      answer(out);
      busy = false;
      turn.running = false;
      turn.touched = Date.now();
      paint();
      emit("end", turn);
      if (cursor && (moved || !cursor.state().docked)) dockLater(3500);
      driverTimer = setTimeout(() => { if (!busy) setDriver("local"); }, REMOTE_HOLD_MS);
    }
    return out;
  }
  function remote(ev) {
    if (!ev || typeof ev !== "object" || (ev.kind !== "do" && ev.kind !== "refused"))
      return Promise.resolve({ ok: false, detail: "not an event this page knows" });
    return new Promise((resolve) => {
      let answered = false;
      const answer = (out) => { if (!answered) { answered = true; resolve(out); } };
      enqueue(() => runRemote(ev, answer)).catch((e) => { console.error(e); answer({ ok: false, detail: "the page could not do it" }); });
    });
  }

  function clear() {
    ledger.length = 0;
    turns.length = 0;
    history = [];
    lastSpeed = null;
    paint();
    return api;
  }

  function start() {
    wireLink();
    if (!root) mount(document.getElementById("mantisLedger"));
    const c = Mantis.cursor;
    if (c && typeof c.on === "function") c.on("aim", stepAside);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();

  const api = {
    handle: handle, remote: remote, practice: practice, examples: examples, match: match,
    ledger: ledger, turns: turns, on: on, clear: clear, renderEntry: renderEntry, renderSpeed: renderSpeed,
    exportLedger: exportLedger, mountLedger: mount, openLedger: function (yes) { setOpen(yes !== false); return api; },
    overlaps: overlaps,
    get ledgerOpen() { return isOpen; },
    PRACTICE_LABEL: PRACTICE_LABEL,
    get busy() { return busy; },
    get practiceOn() { return practiceActive(); },
    get speed() { return currentSpeed(); },
    get history() { return history.slice(); },
  };
  Mantis.agent = api;
})();
