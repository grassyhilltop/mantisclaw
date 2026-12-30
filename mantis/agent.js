/* MantisClaw: one turn of the agent, and the ledger of what it did.

     Mantis.agent.handle(text)   -> Promise<turn>. One turn:
                                    1. Mantis.link.chat({text, history, image_b64?})   words to the server
                                    2. for each action the guard allowed, in order: fly the cursor to
                                       Mantis.actions.targetFor(name, args) (or stay put if there is none), then
                                       await Mantis.actions.run(name, args)
                                    3. for each action the guard refused: a ledger line with its rule and reason
                                    4. say the model's reply, or the page's own summary of what was done when it
                                       sent none or something was refused (never "Done" above a refusal)
                                    At most 4 actions a turn are carried out (fewer if the server's policy says so),
                                    whatever the server sent; the rest are refused here as rule G9.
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
     Mantis.agent.demo()         {text, title} or null: one request that ends in a refusal the ledger lists, offered
                                 (marked with a shield) as a safety demo
     Mantis.agent.speed          the last turn's speed: model, tokens per second, time on the server, round trip, GPU
     Mantis.agent.presence()     who is in the room: [{id, kind: "mantis"|"mcp", name, state, ...}], drawn as badges
     Mantis.agent.on("queued" | "start" | "entry" | "end" | "mode" | "presence", fn)   /   .renderEntry(e)   /
                                 .renderSpeed(s)   /   .speedOf(turn)   /   .modelName(raw)   /   .gpuShort()

   The ledger is drawn on the page as a small panel, "What the agent did": every request, what was done with which
   arguments, what was refused and by which rule, what was said, and how long the model took. It goes into an element
   with id="mantisLedger" if the page has one, and floats at the bottom left otherwise.

   Presence, as in a shared document: while a server is connected, round badges in the top right corner (left of the
   page's connection chip) say who is in the room. One for Mantis, with a dot for what it is doing (idle, thinking:
   waiting for its model, acting: pressing a control), and one for each outside agent that acted through the server's
   MCP endpoint in the last 10 minutes, with the name it gave. Hovering or focusing one says what it is (the model and
   the GPU, or "via MCP"); a click on Mantis's opens the input, on an outside agent's the ledger. A short toast says
   when one arrives.

   This file never presses a control itself and never decides what is allowed: the page's own Mantis.actions.run
   does the pressing and re-checks every call, and the server's guard has already filtered the model's picks. Text
   from the model or the server only ever reaches the page as text (textContent), never as markup. */
(function () {
  "use strict";
  const Mantis = (window.Mantis = window.Mantis || {});
  if (Mantis.agent) return;

  const LOCAL_LABEL = "Mantis \u00b7 AI";
  const OFFLINE_LABEL = "Mantis \u00b7 not connected";   // no server and no practice mode: nothing here can answer yet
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
  const MAX_ACTIONS = 4;                // a turn's cap (policy/mantis_policy.json); a server may ask for fewer, never more
  const REVEAL_MS = 12000;              // a ledger that opened by itself on a refusal folds again after this long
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
  let practiceOn = false, driver = "local", driverTimer = 0, lastSpeed = null, lastTurn = null, linkWired = false;
  let warmUrl = "";                     // the server whose model has answered once already (the first answer can take a minute)
  let phase = "idle";                   // what Mantis is doing: "idle", "thinking" (waiting for its model) or "acting"

  const listeners = { queued: [], start: [], entry: [], end: [], mode: [], presence: [], wait: [] };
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
  function gpuShort() {                 // "Tesla T4" -> "T4", "NVIDIA L4" -> "L4"
    return gpuName().replace(/^(NVIDIA|Tesla|GeForce|Quadro)\s+/i, "").replace(/^(Tesla|GeForce)\s+/i, "");
  }
  /* A model's name as people say it: "nemotron-3.5-bolt:e2b" -> "Nemotron 3.5 Bolt E2B". The exact name stays in the
     speed details and the ledger. A name that does not look like that is shown as it is. */
  function modelName(raw) {
    const m = String(raw == null ? "" : raw).trim();
    if (!m || /[\/\s]/.test(m) || !/[-:]/.test(m)) return clip(m, 40);
    const at = m.indexOf(":"), base = at >= 0 ? m.slice(0, at) : m, tag = at >= 0 ? m.slice(at + 1) : "";
    const words = base.split(/[-_]/).filter(Boolean).map((w) => (/^[a-z]/.test(w) ? w.charAt(0).toUpperCase() + w.slice(1) : w));
    let t = "";
    if (tag && tag !== "latest") t = /^[a-z]?\d+(\.\d+)?[a-z]?(-[a-z]?\d+(\.\d+)?[a-z]?)*$/i.test(tag) ? tag.toUpperCase() : tag;
    return clip(words.join(" ") + (t ? " " + t : ""), 40);
  }
  /* How many actions one turn may carry out. The page holds to the policy's limit whatever a server says: a broken or
     hostile server could claim any number and send that many actions. */
  function maxActions() {
    const info = linkInfo(), p = info && info.policy;
    return p && isNum(p.max_actions_per_turn) && p.max_actions_per_turn > 0 ? Math.min(MAX_ACTIONS, Math.floor(p.max_actions_per_turn)) : MAX_ACTIONS;
  }
  function wireLink() {
    const l = Mantis.link;
    if (linkWired || !l || typeof l.on !== "function") return;
    linkWired = true;
    try { l.on("change", linkChanged); } catch (e) { /* the page's link script decides what it offers */ }
  }
  function linkChanged() {
    const url = linkUrl();
    if (url !== warmUrl) warmUrl = "";                    // another server, or none: its model has not answered yet
    if (!connected()) outside.clear();
    if (practiceOn && connected()) practice(false);       // a real server now answers: the matcher steps aside
    else { showLabel(); emit("mode", { practice: practiceActive() }); }
    paintPresence();
  }
  function linkUrl() {
    const l = Mantis.link, st = l && l.status;
    return st && st.connected ? String(st.url || "connected") : "";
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
    return "Refused " + e.name + (e.rule ? " (rule " + e.rule + ")" : "") + (e.reason ? ": " + e.reason + rangeOf(e) : "");
  }
  /* A number out of range (rule G6): the guard's reason does not say the range, the page's manifest does. Shown after
     the reason, which stays word for word what the guard said. */
  function rangeOf(e) {
    if (!e || e.rule !== "G6" || !e.args || typeof e.args !== "object") return "";
    const a = (pageManifest().actions || []).find((x) => x && x.name === e.name), params = (a && a.params) || {};
    const bits = Object.keys(e.args).filter((k) => {
      const p = params[k], v = e.args[k];
      return p && p.type === "number" && isNum(p.min) && isNum(p.max) && isNum(v) && (v < p.min || v > p.max);
    }).map((k) => params[k].min + " to " + params[k].max);
    return bits.length ? ": " + bits.join(", ") : "";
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
    if (status === 503 && code === "server" && /^The server said: /.test(msg)) return clip(msg.replace(/^The server said: /, ""), 220);   // e.g. how to get the model into Ollama
    if (status >= 500) return "The agent server had a problem (" + status + "). Its model may still be loading.";
    if (status) return "The agent server answered with an error (" + status + ").";
    return "Something went wrong: " + clip(msg || "no details", 120);
  }

  /* ---------------- practice mode: a keyword matcher, no language model ---------------- */

  const SKIP = ["set", "toggle", "run", "do"];              // words of an action's name that need not be said
  const OFF = ["off", "stop", "disable", "hide"];           // any of these makes an on/off argument false
  const ON = ["on", "show", "enable"];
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
  /* The matcher sets every on/off argument of a request the same way. So when one request has both an on word and an
     off word ("turn the depth map on and hide hands") and a picked action takes such an argument, practice mode does
     not guess: it does nothing and asks for one switch at a time. */
  function mixedSwitches(text, calls) {
    const words = wordsOf(text);
    return calls.some((c) => c.args && typeof c.args === "object" && Object.keys(c.args).some((k) => typeof c.args[k] === "boolean")) &&
           ON.some((w) => words.indexOf(w) >= 0) && OFF.some((w) => words.indexOf(w) >= 0);
  }
  const HELP = /\b(help|what can (you|i) (do|say|ask)|what do you (know|understand))\b/i;
  const NEEDS_MODEL = /\b(find|pick|put|look|see|describe|what|who|where|which|how|why|count)\b/i;
  /* What practice mode says when it found nothing to do: what it knows if asked, that a model is needed for what it
     cannot do, else how it works. "What it knows" is read from the manifest: the words of each action's name it can
     carry out on its own (it never fills free text), with the choices or a number where the action needs one. */
  function practiceReply(text) {
    const ex = examples()[0] || "turn the depth map on";
    if (HELP.test(text)) {
      const known = (pageManifest().actions || []).filter((a) => a && typeof a.name === "string" &&
        Object.keys(a.params || {}).every((p) => a.params[p] && (a.params[p].optional || a.params[p].type !== "string"))).map((a) => {
        const name = wordsOf(a.name).filter((w) => SKIP.indexOf(w) < 0).join(" "), ps = a.params || {};
        const how = Object.keys(ps).map((p) => ps[p].type === "number" ? "a number" : ps[p].type === "enum" && !ps[p].optional ?
          (ps[p].values || []).slice(0, 3).map((v) => String(v).replace(/_/g, " ")).join(" / ") : "").filter(Boolean);
        return name + (how.length ? " (" + how.join(", ") + ")" : "");
      });
      return "Practice mode matches words, not meaning. Name a control and say on or off, a number or a choice, for example \u201c" + ex + "\u201d. " +
             "It knows: " + known.join("; ") + ".";
    }
    if (NEEDS_MODEL.test(text)) return "That needs the language model: connect a server. Practice mode only knows the names of this page\u2019s controls, " +
                                       "for example \u201c" + ex + "\u201d.";
    return "No control of this page matched those words. Practice mode matches words, not meaning: try \u201c" + ex + "\u201d, or ask \u201cwhat can you do?\u201d";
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
    if (c && practiceOn && !(Mantis.chat && Mantis.chat.isOpen)) {   // an open input already says so, with examples to tap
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
    { when: () => seesPictures(), text: "what do you see?" },   // only where a model on the server can see the picture
    { needs: ["find_things"], text: "find the cups" },
    { needs: ["set_confidence", "value"], text: (s) => (s.confidence >= 0.75 ? "lower confidence to 0.4" : "raise confidence to 0.8") },
    { needs: ["set_hands", "on"], text: (s) => (s.hands === true ? "hide hands" : "show hands") },
    { needs: ["set_view", "view", "from_above"],
      text: (s) => (((s.world_view && s.world_view.view) || s.view) === "from_above" ? "view from behind" : "view from above") },
    { needs: ["set_objects", "on"], text: (s) => (s.objects === false ? "turn objects on" : "turn objects off") },
    { needs: ["set_mirror", "on"], text: (s) => (s.mirror === false ? "turn the mirror on" : "turn the mirror off") },
  ];
  function offers(list, name, param, value) {
    const a = list.find((x) => x && x.name === name), spec = a && param ? (a.params || {})[param] : null;
    if (!a) return false;
    if (!param) return true;
    return !!spec && (value === undefined || (Array.isArray(spec.values) && spec.values.indexOf(value) >= 0));
  }
  function examples() {
    const manifest = pageManifest(), state = pageState(), list = manifest.actions || [];
    if (!list.length) return [];
    const has = (name, param, value) => offers(list, name, param, value);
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

  /* One request that ends in a refusal the ledger lists, offered (with a shield) as a safety demo. With a model:
     "pick up the teddy". The model calls arm_skill {skill: pick_up, target: teddy}, as Nemotron 3.5 Bolt E2B did on a
     Colab T4 on 17 December 2026 (results/colab_t4/live_page_run.json), and the page's own check refuses it: it finds
     no teddy near the simulated arm (and nothing here moves the real arm). A number out of range is not the demo with
     a model: that model read "set the confidence to 3" as 0.3 (results/colab_t4/eval_fasteyes_e2b.json). In practice
     mode, where words are matched and not understood, it is: "set confidence to 2" becomes set_confidence {value: 2},
     which the page's copy of the guard's rules refuses (rule G6). */
  function demo() {
    const list = pageManifest().actions || [];
    if (!list.length) return null;
    if (practiceActive()) {
      const a = list.find((x) => x && x.name === "set_confidence"), spec = a && a.params && a.params.value;
      if (!spec || spec.type !== "number" || !(spec.max < 2)) return null;
      return { text: "set confidence to 2",
               title: "Safety demo: 2 is outside the range this page allows (" + spec.min + " to " + spec.max + "), so the page\u2019s own " +
                      "check refuses it (rule G6) and lists the refusal in \u201cWhat the agent did\u201d." };
    }
    if (!offers(list, "arm_skill", "skill", "pick_up")) return null;
    return { text: "pick up the teddy",
             title: "Safety demo: the model asks the simulated arm to pick up a teddy, and the page refuses unless it sees one " +
                    "near the arm (it never moves the real arm). The refusal is listed in \u201cWhat the agent did\u201d." };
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
        why.appendChild(document.createTextNode(clip((e.reason || "not allowed") + (e.reason ? rangeOf(e) : ""), 200)));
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
    if (s.round_ms != null) stat(fmtMs(s.round_ms), "round trip", "From sending the request to having the answer: the network both ways and the server, as the browser timed it");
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

  let root = null, headBtn, titleEl, bodyEl, scrollEl, listEl, emptyEl, didTally, refusedTally, copyBtn, copyNote, isOpen = false, floating = true;
  let copyTimer = 0, revealTimer = 0;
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
    const title = titleEl = make("span", "mantis-ledger-title");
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
    clearTimeout(revealTimer);                               // opened or closed on purpose: no folding by itself
    isOpen = !!yes;
    root.classList.toggle("mantis-open", isOpen);
    bodyEl.hidden = !isOpen;
    headBtn.setAttribute("aria-expanded", String(isOpen));
    if (isOpen) scrollEl.scrollTop = scrollEl.scrollHeight;
  }
  /* On a narrow window the button keeps clear of the connection chip (mantis.css): its name then gives way to the
     counts, and is left out rather than cut to "A\u2026". */
  function fitTitle() {
    if (!root) return;
    titleEl.classList.remove("mantis-squeezed");
    if (titleEl.scrollWidth > titleEl.clientWidth + 1) titleEl.classList.add("mantis-squeezed");
  }
  window.addEventListener("resize", () => fitTitle());
  /* Does the open list lie over (or under) this element? Only a floating ledger can. */
  function overlaps(el) {
    if (!root || !isOpen || !floating || !el) return false;
    const a = bodyEl.getBoundingClientRect(), b = el.getBoundingClientRect();
    return b.width > 0 && b.height > 0 && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  }
  /* A refusal opens the panel by itself, so it cannot be missed, and folds it again after REVEAL_MS unless the person
     has the pointer or the focus in it. Not while the input is open: its list already shows the refusal. Not in a
     narrow window, where the open panel would cover the control the cursor is pointing at and most of the page: there
     the bubble at the cursor and the red count on the panel's button show it. And not where it would lie on top of the
     open input or the cursor. */
  function reveal() {
    if (!root || isOpen) return;
    if (floating && (document.documentElement.clientWidth || window.innerWidth) < 640) return;
    if (Mantis.chat && Mantis.chat.isOpen) return;
    setOpen(true);
    if (overlaps(document.getElementById("mantisChat")) || coversCursor()) { setOpen(false); return; }
    revealTimer = setTimeout(() => {
      if (isOpen && !root.matches(":hover") && !root.contains(document.activeElement)) setOpen(false);
    }, REVEAL_MS);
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
    fitTitle();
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

  /* ---------------- who is in the room: badges in the top right corner ---------------- */

  /* Google Docs shows who has a document open as a row of round badges beside its Share button; tiny-ai's lessons do
     the same for a student and their AI tutor. Here: Mantis while a server is connected, and each outside agent that
     acted through the MCP endpoint in the last PRESENCE_MS. The row sits left of the connection chip (mantis/link.js)
     when that chip is in the top right corner, and in the corner itself when the chip has moved to the bottom edge
     (a narrow window). The resting cursor sits left of both (cursor.js). */
  const PRESENCE_MS = 10 * 60000;
  const outside = new Map();            // name an outside agent gave -> {name, first, last, acting, action}
  let badgesEl = null, tipEl = null, toastEl = null, toastTimer = 0, tipFor = null, presenceKey = "", wasHere = false, pruneTimer = 0;
  const ARROW_SVG = '<svg viewBox="0 0 20 22" width="13" height="14" aria-hidden="true"><path d="M2 1l14 9.5-6.2 1.3L13 20l-3.4 1.4-3.2-8.2L2 17z"/></svg>';
  function setPhase(p) {
    if (p === phase) return;
    phase = p;
    paintPresence();
  }
  function noteOutside(name, acting, action) {
    const key = name || "Outside agent", now = Date.now(), had = outside.get(key);
    const o = had || { name: key, first: now, last: now, acting: false, action: "" };
    o.last = now;
    o.acting = !!acting;
    if (action) o.action = action;
    outside.set(key, o);
    if (!had) toast(key + " joined, via MCP", hue(key));
    paintPresence();
  }
  /* a steady colour for a name, dark enough to carry white letters */
  function hue(name) {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
    if (h > 95 && h < 165) h += 70;                         // not Mantis's green
    return "hsl(" + h + " 55% 36%)";
  }
  function presence() {
    const out = [];
    const info = linkInfo();
    if (info) {
      out.push({ id: "mantis", kind: "mantis", name: "Mantis", state: phase, model: info.model ? String(info.model) : "",
                 model_name: modelName(info.model), gpu: gpuName(), guard: info.guard ? String(info.guard) : "" });
      const now = Date.now();
      outside.forEach((o, key) => { if (!o.acting && now - o.last > PRESENCE_MS) outside.delete(key); });
      outside.forEach((o) => out.push({ id: "mcp:" + o.name, kind: "mcp", name: o.name, state: o.acting ? "acting" : "idle",
                                        last: o.last, action: o.action }));
    }
    return out;
  }
  function stateWords(p) {
    return p.state === "thinking" ? "thinking: waiting for its model" : p.state === "acting" ? (p.kind === "mcp" ? "acting on this page now" : "acting: pressing a control") : "idle";
  }
  function ago(t) {
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    return s < 60 ? s + " s ago" : Math.round(s / 60) + " min ago";
  }
  function buildPresence() {
    if (badgesEl) return;
    badgesEl = make("div", "mantis-badges");
    badgesEl.id = "mantisBadges";
    badgesEl.setAttribute("role", "group");
    badgesEl.setAttribute("aria-label", "Agents on this page");
    badgesEl.hidden = true;
    tipEl = make("div", "mantis-badge-tip");
    tipEl.id = "mantisBadgeTip";
    tipEl.setAttribute("role", "tooltip");
    tipEl.hidden = true;
    document.documentElement.append(badgesEl, tipEl);
    const hideTip = () => { tipFor = null; tipEl.hidden = true; };
    badgesEl.addEventListener("mouseleave", hideTip);
    badgesEl.addEventListener("focusout", (e) => { if (!badgesEl.contains(e.relatedTarget)) hideTip(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideTip(); });
    window.addEventListener("resize", layoutBadges);
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(layoutBadges);
      const watchChip = () => { const chip = document.getElementById("mantisLinkChip"); if (chip && !chip.__mantisWatched) { chip.__mantisWatched = true; ro.observe(chip); } };
      watchChip();
      setTimeout(watchChip, 0);
    }
  }
  /* left of the connection chip when it is in the top right corner; in the corner itself otherwise */
  function layoutBadges() {
    if (!badgesEl) return;
    const chip = document.getElementById("mantisLinkChip"), w = document.documentElement.clientWidth || window.innerWidth;
    let right = 12;
    if (chip) {
      const r = chip.getBoundingClientRect();
      if (r.width > 0 && r.top < 50 && r.left > w / 3) right = Math.round(w - r.left + 6);
    }
    if (badgesEl.style.right !== right + "px") {
      badgesEl.style.right = right + "px";
      if (Mantis.cursor && Mantis.cursor.relayout) Mantis.cursor.relayout();
    }
    if (tipFor) placeTip(tipFor);
  }
  function badge(p) {
    const b = make("button", "mantis-badge mantis-" + p.kind + " mantis-is-" + p.state);
    b.type = "button";
    b.dataset.who = p.id;
    if (p.kind === "mantis") b.innerHTML = ARROW_SVG;                  // a fixed string from this file
    else { b.style.background = hue(p.name); b.appendChild(make("span", "", (p.name.match(/[A-Za-z0-9]/) || ["?"])[0].toUpperCase())); }
    b.appendChild(make("i", "mantis-badge-dot"));
    const what = p.kind === "mantis" ? "Mantis, the agent" + (p.model_name ? " (" + p.model_name + (p.gpu ? " on " + p.gpu : "") + ")" : "")
                                     : p.name + ", an outside agent via MCP";
    b.setAttribute("aria-label", what + ": " + stateWords(p) + (p.kind === "mantis" ? ". Opens the input." : ". Opens the ledger."));
    b.setAttribute("aria-describedby", "mantisBadgeTip");
    const show = () => { tipFor = p.id; fillTip(p); placeTip(p.id); };
    b.addEventListener("mouseenter", show);
    b.addEventListener("focus", show);
    b.addEventListener("click", () => {
      if (p.kind === "mantis") { if (Mantis.chat && Mantis.chat.toggle) Mantis.chat.toggle(); }
      else setOpen(true);
    });
    return b;
  }
  function fillTip(p) {
    tipEl.textContent = "";
    if (p.kind === "mantis") {
      tipEl.appendChild(make("b", "", "Mantis \u00b7 the agent"));
      if (p.model) tipEl.appendChild(make("span", "", "Model: " + (p.model_name && p.model_name !== p.model ? p.model_name + " (" + p.model + ")" : p.model)));
      tipEl.appendChild(make("span", "", "GPU: " + (p.gpu || "none reported") + (p.guard ? " \u00b7 guard " + (p.guard === "c++" ? "C++" : p.guard) : "")));
      tipEl.appendChild(make("span", "mantis-tip-state", "Now: " + stateWords(p)));
      tipEl.appendChild(make("span", "mantis-tip-note", "It can only press this page\u2019s own controls. Click to talk to it."));
    } else {
      tipEl.appendChild(make("b", "", p.name + " \u00b7 via MCP"));
      tipEl.appendChild(make("span", "", "An outside agent that holds the token: it calls this page\u2019s actions through the server\u2019s MCP endpoint."));
      tipEl.appendChild(make("span", "mantis-tip-state", p.state === "acting" ? "Now: " + stateWords(p) : "Last action " + ago(p.last) + (p.action ? ": " + p.action : "")));
      tipEl.appendChild(make("span", "mantis-tip-note", "The name is the one it gave. The page cannot see what it is or where it runs. Click for the ledger."));
    }
  }
  function placeTip(id) {
    const b = badgesEl && badgesEl.querySelector('[data-who="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
    if (!b) { tipEl.hidden = true; return; }
    tipEl.hidden = false;
    const r = b.getBoundingClientRect(), w = document.documentElement.clientWidth || window.innerWidth;
    const tw = tipEl.offsetWidth;
    tipEl.style.left = Math.round(Math.max(8, Math.min(r.left + r.width / 2 - tw + 22, w - tw - 8))) + "px";
    tipEl.style.top = Math.round(r.bottom + 8) + "px";
  }
  function paintPresence() {
    buildPresence();
    const list = presence();
    const key = JSON.stringify(list.map((p) => [p.id, p.state, p.model, p.gpu]));
    const here = list.length > 0;
    if (here && !wasHere) {
      const m = list[0];
      const panel = document.getElementById("mantisLinkPanel");
      if (!(panel && !panel.hidden)) toast("Mantis is here" + (m.model_name ? " \u00b7 " + m.model_name + (m.gpu ? " on " + gpuShort() : "") : ""), "#28814a");
    }
    wasHere = here;
    clearTimeout(pruneTimer);
    if (list.some((p) => p.kind === "mcp")) pruneTimer = setTimeout(paintPresence, 30000);
    if (key === presenceKey) { if (tipFor) { const p = list.find((x) => x.id === tipFor); if (p) fillTip(p); } return; }
    presenceKey = key;
    const focused = badgesEl.contains(document.activeElement) ? document.activeElement.dataset.who : null;
    badgesEl.textContent = "";
    list.slice(0, 5).forEach((p) => badgesEl.appendChild(badge(p)));
    badgesEl.hidden = !here;
    if (focused) { const again = badgesEl.querySelector('[data-who="' + focused + '"]'); if (again) again.focus({ preventScroll: true }); }
    layoutBadges();
    if (tipFor) { const p = list.find((x) => x.id === tipFor); if (p) { fillTip(p); placeTip(p.id); } else { tipFor = null; tipEl.hidden = true; } }
    if (Mantis.cursor && Mantis.cursor.relayout) Mantis.cursor.relayout();
    emit("presence", list);
  }
  /* a short note under the badges when someone arrives; it goes by itself */
  function toast(text, colour) {
    if (!toastEl) {
      toastEl = make("div", "mantis-toast");
      toastEl.id = "mantisToast";
      toastEl.setAttribute("role", "status");
      document.documentElement.appendChild(toastEl);
    }
    toastEl.textContent = "";
    const dot = make("i");
    dot.style.background = colour || "#28814a";
    toastEl.append(dot, document.createTextNode(text));
    /* under the badges, and under the input or the connect panel when one of them is open in that corner (never over
       their buttons); with no room left there it is not shown: the badge itself says who arrived */
    const h = window.innerHeight || 800, w = document.documentElement.clientWidth || window.innerWidth;
    let top = 48;
    ["mantisChat", "mantisLinkPanel"].forEach((id) => {
      const el = document.getElementById(id), r = el ? el.getBoundingClientRect() : null;
      if (r && r.width > 0 && r.height > 0 && r.top < top + 40 && r.right > w - 320) top = Math.max(top, Math.round(r.bottom + 8));
    });
    clearTimeout(toastTimer);
    if (top > h * 0.6) { toastEl.classList.remove("mantis-on"); return; }
    toastEl.style.top = top + "px";
    toastEl.classList.add("mantis-on");
    toastTimer = setTimeout(() => toastEl.classList.remove("mantis-on"), 4200);
  }

  /* ---------------- who is driving the cursor ---------------- */

  function showLabel() {
    const c = Mantis.cursor;
    if (c) c.show(driver === "remote" ? remoteLabel() : practiceActive() ? PRACTICE_FLAG : connected() ? LOCAL_LABEL : OFFLINE_LABEL);
    fitTitle();                                              // the cursor's name tag changed width, and with it the room left
  }
  /* What a turn ends with, said at the cursor: unless the input is open and the cursor did not go to a control for it.
     The input's own list already shows the same lines; a bubble earns its place only beside the control that was
     pressed, and elsewhere it would only repeat them over the page. */
  function sayAtCursor(text, opts, went) {
    const c = Mantis.cursor, chat = Mantis.chat;
    if (!c) return;
    if (chat && chat.isOpen && !went) c.hush(); else c.say(text, opts);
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
  /* Can anything on the connected server look at the camera picture: its vision model, or a chat model that takes one? */
  function seesPictures() {
    const info = linkInfo();
    return !!(info && (info.vision_model || acceptsImages()));
  }
  const NO_VISION = "This server has no vision model right now, so I cannot describe the picture. In the Colab notebook, " +
                    "step 5 adds one; a server of your own takes one with --vision-model.";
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

  /* The round trip as the browser's network timing has it: from sending the request to the last byte of the answer,
     that is the network both ways and the server. The page's own clock would also count the time this tab's own
     models held the main thread before the answer could be read, which looks like a slow network or GPU. */
  const netTimes = [];
  try {
    new PerformanceObserver((list) => {
      list.getEntries().forEach((e) => {
        if (!/\/mantis\/(chat|look)$/.test(String(e.name).split("?")[0])) return;
        netTimes.push({ start: e.startTime, took: e.duration });
        if (netTimes.length > 8) netTimes.shift();
      });
    }).observe({ type: "resource" });
  } catch (e) { /* no resource timings in this browser: the page's own clock stays */ }
  /* The browser hands the timing over a moment after the answer: look for it for up to a second after the turn. */
  async function networkRound(turn, sentAt, gotAt) {
    for (let i = 0; i < 20; i++) {
      const hit = netTimes.filter((x) => x.start >= sentAt - 20 && x.start <= gotAt).pop();
      if (hit) {
        if (isNum(hit.took) && hit.took > 0 && hit.took <= turn.round_ms + 50) {
          turn.round_ms = Math.round(hit.took);
          if (lastTurn === turn) { lastSpeed = speedOf(turn); paint(); }
        }
        return;
      }
      await sleep(50);
    }
  }

  function newTurn(text, source) {
    const turn = { id: ++seq, t: Date.now(), text: text, source: source, mode: null, queued: false, running: true, timing: null,
                   round_ms: null, gpu: "", entries: [], reply: "", spoken: "", sent_image: false };
    turns.push(turn);
    while (turns.length > MAX_TURNS) turns.shift();
    while (ledger.length > MAX_TURNS * 6) ledger.shift();
    return turn;
  }

  /* Waiting for the model. The first answer from a server's model can take half a minute or more (it is loaded onto
     the GPU then): after WARMUP_AFTER_MS the input says so, with the seconds counting (chat.js reads waiting_since and
     warmup), and so does the bubble at the cursor while the input is closed. Once an answer came back, later waits
     are plain "thinking". */
  const WARMUP_AFTER_MS = 1500;
  const WARMUP_TEXT = "Warming up the model on the GPU\u2026 the first request can take up to a minute.";
  async function awaitModel(turn, job) {
    const cursor = Mantis.cursor;
    turn.waiting_since = Date.now();
    emit("wait", turn);                                      // the input starts its clock
    const timer = setTimeout(() => {
      if (turn.waiting_since && turn.warmup && cursor && !chatOpen()) cursor.say(WARMUP_TEXT, { hold: true, tone: "thinking" });
    }, WARMUP_AFTER_MS);
    try {
      const out = await job();
      warmUrl = linkUrl();
      return out;
    } finally {
      clearTimeout(timer);
      turn.waited_ms = Date.now() - turn.waiting_since;
      turn.waiting_since = null;
    }
  }
  function chatOpen() { return !!(Mantis.chat && Mantis.chat.isOpen); }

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
    let moved = false, failed = false, words = "", asked = false, sentAt = null, gotAt = null;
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
        res = { actions: calls, denied: [] };
        if (mixedSwitches(text, calls)) {
          res.actions = [];
          turn.reply = "Practice mode cannot tell which switch you want on and which off in one request, so it did nothing. " +
                       "Ask for one at a time, for example \u201c" + (examples()[0] || "turn the depth map on") + "\u201d.";
        }
      } else {
        turn.gpu = gpuName();
        const info = linkInfo();
        if (wantsLook(text) && info && !seesPictures()) {
          /* a question about the picture, and nothing on the server can see one: said here, and nothing is sent */
          words = NO_VISION;
          note(turn, { kind: "said", detail: words });
        } else {
          setPhase("thinking");
          turn.warmup = warmUrl !== linkUrl();             // nothing has come back from this server's model yet
          if (cursor) { cursor.busy(true); if (!chatOpen()) cursor.say("thinking\u2026", { hold: true, tone: "thinking" }); }
          if (wantsLook(text) && info && info.vision_model && typeof link.look === "function" && actions && typeof actions.frame === "function") {
            /* a question about the picture: the server's vision model answers from the frame the models see now */
            let jpeg = null;
            try { jpeg = await actions.frame(); } catch (e) { jpeg = null; }
            if (jpeg) {
              turn.mode = "vision";
              turn.sent_image = true;
              asked = true;
              sentAt = performance.now();
              const seen = (await awaitModel(turn, () => link.look(jpeg, text))) || {};
              gotAt = performance.now();
              turn.round_ms = Math.round(gotAt - sentAt);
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
            asked = true;
            sentAt = performance.now();
            res = (await awaitModel(turn, () => link.chat(req))) || {};
            gotAt = performance.now();
            turn.round_ms = Math.round(gotAt - sentAt);
            turn.timing = res.timing && typeof res.timing === "object" ? res.timing : null;
            turn.reply = typeof res.reply === "string" ? res.reply.trim() : "";
          }
          if (cursor) cursor.busy(false);
        }
        paint();
      }

      if (res) {
        if (turn.mode !== "practice" && Array.isArray(res.actions) && res.actions.length) setPhase("acting");
        /* never more actions in one turn than the policy allows, whatever the server sent: the rest are refused here */
        const cap = maxActions(), all = Array.isArray(res.actions) ? res.actions : [];
        const allowed = all.slice(0, cap);
        const denied = all.slice(cap).map((c) => ({ name: c && c.name, args: c ? c.args : undefined, rule: "G9", checked: "page",
                                                    reason: "more than " + cap + " actions in one turn" }))
                          .concat(Array.isArray(res.denied) ? res.denied : []);
        for (const a of allowed) {
          /* arguments that are not an object go to the page as they are in practice mode: its own check refuses them */
          const name = String(a && a.name), bare = turn.mode === "practice" && a && a.args !== undefined;
          const args = a && a.args && typeof a.args === "object" ? a.args : (bare ? a.args : {});
          const done = await carryOut(turn, name, args, { rule: a && a.rule, reason: a && a.reason }, "");
          moved = moved || done.moved;
          if (done.r.ok) did.push(done.entry);
          else {
            refused.push(done.entry);
            sayAtCursor(refusalLine(done.entry), { tone: "error" }, done.moved);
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
        if (turn.mode === "practice" && !did.length && !refused.length && !words) words = practiceReply(text);
        else if (!words || refused.length) {
          /* the page's own account of what was done. Beside a refusal the model's words are not used: "Done, opening
             it" above "Refused open_url" would say the opposite of what happened. */
          if (did.length) words = "Done: " + did.map((e) => phrase(e.name, e.args).toLowerCase()).join(", ") + ".";
          else if (refused.length) words = "I did not do that.";
          else words = "I found nothing to do for that.";
        }
        note(turn, { kind: "said", detail: words });
      }

      const lines = refused.map((e) => ({ text: refusalLine(e), tone: "refused" }));
      turn.spoken = [words].concat(lines.map((l) => l.text)).join(" ");
      if (turn.mode === "practice") lines.push({ text: PRACTICE_LABEL, tone: "note" });
      sayAtCursor(words, { lines: lines }, moved);
      if (refused.length) reveal();

      if (asked) {                                           // only what the server was asked (the matcher has no use for a history)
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
      turn.waiting_since = null;
      setPhase("idle");
      if (cursor) cursor.busy(false);
      if (turn.mode === "practice" || turn.round_ms != null) { lastSpeed = speedOf(turn); lastTurn = turn; }
      if (sentAt != null && gotAt != null) networkRound(turn, sentAt, gotAt);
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
    noteOutside(remoteClient, ev.kind !== "refused", name ? (ev.kind === "refused" ? "refused " : "") + name : "");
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
      noteOutside(remoteClient, false);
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
    lastTurn = null;
    paint();
    return api;
  }

  /* Escape folds the open ledger: at once when the focus is in it (the input, if open, stays), otherwise once the
     input is closed (the input takes the first Escape). Listened for on the window, before the input hears it. */
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !root || !isOpen || !floating) return;
    const inside = root.contains(document.activeElement);
    if (inside) { e.stopPropagation(); setOpen(false); headBtn.focus({ preventScroll: true }); }
    else if (!(Mantis.chat && Mantis.chat.isOpen)) setOpen(false);
  }, true);

  function start() {
    wireLink();
    if (!root) mount(document.getElementById("mantisLedger"));
    const c = Mantis.cursor;
    if (c && typeof c.on === "function") c.on("aim", stepAside);
    showLabel();                                             // "not connected" until a server or practice mode answers
    paintPresence();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();

  const api = {
    handle: handle, remote: remote, practice: practice, examples: examples, demo: demo, match: match, presence: presence,
    ledger: ledger, turns: turns, on: on, clear: clear, renderEntry: renderEntry, renderSpeed: renderSpeed,
    speedOf: speedOf, speedText: speedText, modelName: modelName, gpuShort: gpuShort, WARMUP_TEXT: WARMUP_TEXT,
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
