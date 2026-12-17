/* MantisClaw: one turn of the agent, and the ledger of what it did.

     Mantis.agent.handle(text)   -> Promise<turn>. One turn:
                                    1. Mantis.link.chat({text, history, image_b64?})   words to the server
                                    2. for each action the guard allowed, in order: fly the cursor to
                                       Mantis.actions.targetFor(name, args) (or stay put if there is none), then
                                       await Mantis.actions.run(name, args)
                                    3. for each action the guard refused: a ledger line with its rule and reason
                                    4. say the model's reply, or a short summary when it sent none
     Mantis.agent.ledger         [{t, kind: "did"|"refused"|"said"|"error", name, args, rule, reason, detail, turn}]
     Mantis.agent.turns          [{id, t, text, timing, entries, spoken, ...}]   the same lines grouped by request
     Mantis.agent.on("start" | "entry" | "end", fn)   /   .renderEntry(entry)   /   .clear()

   The ledger is drawn on the page as a small panel, "What the agent did": every request, what was done with which
   arguments, what was refused and by which rule, what was said, and the server's timing. It goes into an element
   with id="mantisLedger" if the page has one, and floats at the bottom left otherwise.

   This file never presses a control itself and never decides what is allowed: the page's own Mantis.actions.run
   does the pressing and re-checks every call, and the server's guard has already filtered the model's picks. Text
   from the model or the server only ever reaches the page as text (textContent), never as markup. */
(function () {
  "use strict";
  const Mantis = (window.Mantis = window.Mantis || {});
  if (Mantis.agent) return;

  const HISTORY_TURNS = 6;
  const MAX_TURNS = 60;                 // kept in memory and in the panel
  const LOOK = /\b(look|looking|see|seeing|what\s+is|what's|what\s+are|describe)\b/i;   // the request is about the picture
  const motionQuery = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const reduced = () => !!(motionQuery && motionQuery.matches);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const ledger = [];
  const turns = [];
  let history = [];
  let seq = 0, queue = Promise.resolve(), dockTimer = 0, busy = false;

  const listeners = { start: [], entry: [], end: [] };
  function on(type, fn) {
    if (listeners[type] && typeof fn === "function") listeners[type].push(fn);
    return api;
  }
  function emit(type, a, b) {
    (listeners[type] || []).slice().forEach((fn) => { try { fn(a, b); } catch (e) { console.error(e); } });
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
  /* Why a turn failed, in words a person can act on. link.js decides what its errors look like; this reads a status
     number if there is one and the browser's own wording for a request that never arrived. */
  function explain(e) {
    const status = e && (e.status || (e.response && e.response.status));
    const msg = String((e && e.message) || e || "");
    if (e && e.code === "not-connected") return "No agent server is connected yet. Connect one first.";
    if (e && e.code === "no-link") return "This page cannot reach an agent server (its link script is missing).";
    if (status === 401 || status === 403 || /\b40[13]\b|unauthori[sz]ed|wrong token|bad token/i.test(msg))
      return "The agent server did not accept the token. Connect again with a fresh link.";
    if ((e && e.name === "AbortError") || /failed to fetch|networkerror|load failed|network request failed|timed? ?out/i.test(msg))
      return "Could not reach the agent server. Is it still running?";
    if (status === 413) return "That was too much to send to the agent server.";
    if (status >= 500) return "The agent server had a problem (" + status + "). Its model may still be loading.";
    if (status) return "The agent server answered with an error (" + status + ").";
    return "Something went wrong: " + clip(msg || "no details", 120);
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
      const why = make("span", "mantis-why");
      if (e.kind === "refused") {
        if (e.rule === "page") why.appendChild(make("span", "mantis-rule", "the page"));
        else if (e.rule) why.appendChild(make("span", "mantis-rule", "rule " + clip(String(e.rule), 8)));
        why.appendChild(document.createTextNode(clip(e.reason || "not allowed", 200)));
        li.appendChild(why);
      } else if (e.detail) {
        why.textContent = clip(e.detail, 200);
        li.appendChild(why);
      }
    } else if (e.kind === "said") {
      li.appendChild(make("span", "mantis-tag", "Said"));
      li.appendChild(document.createTextNode(clip(e.detail || "", 400)));
    } else {
      li.appendChild(make("span", "mantis-tag", "Problem"));
      li.appendChild(document.createTextNode(clip(e.detail || "", 300)));
    }
    return li;
  }
  function timingLine(turn) {
    const t = turn.timing || {};
    const bits = [];
    if (t.model) bits.push("model " + clip(String(t.model), 40));
    if (isFinite(t.tokens_per_s) && t.tokens_per_s !== null) bits.push(t.tokens_per_s + " tokens/s");
    if (isFinite(t.total_ms) && t.total_ms !== null) bits.push(t.total_ms + " ms on the server");
    if (turn.round_ms != null) bits.push(turn.round_ms + " ms round trip");
    if (t.guard) bits.push("guard " + clip(String(t.guard), 12));
    return bits.join(" \u00b7 ");
  }

  let root = null, headBtn, bodyEl, listEl, emptyEl, didTally, refusedTally, isOpen = false, floating = true;
  function mount(host) {
    if (root) root.remove();
    floating = !host;
    root = make("section", "mantis-ledger " + (floating ? "mantis-float" : "mantis-inline"));
    root.setAttribute("aria-label", "What the agent did");
    headBtn = make("button", "mantis-ledger-head");
    headBtn.type = "button";
    headBtn.setAttribute("aria-expanded", "false");
    headBtn.setAttribute("aria-controls", "mantisLedgerBody");
    headBtn.appendChild(make("span", "mantis-ledger-title", "What the agent did"));
    didTally = make("span", "mantis-tally mantis-tally-did");
    refusedTally = make("span", "mantis-tally mantis-tally-refused");
    headBtn.append(didTally, refusedTally, make("span", "mantis-chev"));
    headBtn.addEventListener("click", () => setOpen(!isOpen));
    bodyEl = make("div", "mantis-ledger-body");
    bodyEl.id = "mantisLedgerBody";
    bodyEl.hidden = true;
    emptyEl = make("p", "mantis-ledger-empty", "Nothing yet. Tap the Mantis cursor and ask for something.");
    listEl = make("ol", "mantis-turns");
    bodyEl.append(emptyEl, listEl);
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
    if (isOpen) bodyEl.scrollTop = bodyEl.scrollHeight;
  }
  /* A refusal opens the panel by itself, so it cannot be missed; except where the open panel would sit on top of
     the input (a narrow window), where the input's own list and the red count on the button already show it. */
  function reveal() {
    if (!root || isOpen) return;
    setOpen(true);
    const chat = document.getElementById("mantisChat");
    if (!floating || !chat || !chat.classList.contains("mantis-open")) return;
    const a = bodyEl.getBoundingClientRect(), b = chat.getBoundingClientRect();
    if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) setOpen(false);
  }
  function paint() {
    if (!root) return;
    let did = 0, refused = 0;
    ledger.forEach((e) => { if (e.kind === "did") did++; else if (e.kind === "refused") refused++; });
    didTally.textContent = did + " done";
    didTally.hidden = !did;
    refusedTally.textContent = refused + " refused";
    refusedTally.hidden = !refused;
    emptyEl.hidden = turns.length > 0;
    listEl.textContent = "";
    turns.forEach((turn) => {
      const li = make("li", "mantis-turn");
      const head = make("div", "mantis-turn-head");
      head.appendChild(make("span", "mantis-ask", clip(turn.text, 300)));
      const when = make("time", "", new Date(turn.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
      when.dateTime = new Date(turn.t).toISOString();
      head.appendChild(when);
      li.appendChild(head);
      const ul = make("ul", "mantis-entries");
      turn.entries.forEach((e) => ul.appendChild(renderEntry(e)));
      li.appendChild(ul);
      if (turn.running) li.appendChild(make("div", "mantis-wait", "Working\u2026"));
      const timing = timingLine(turn);
      if (timing) li.appendChild(make("div", "mantis-timing", timing));
      listEl.appendChild(li);
    });
    if (isOpen) bodyEl.scrollTop = bodyEl.scrollHeight;
  }

  /* ---------------- one turn ---------------- */

  function acceptsImages(link) {
    const info = link && link.status && link.status.info;
    return !!(info && Array.isArray(info.model_capabilities) && info.model_capabilities.indexOf("vision") >= 0);
  }

  async function runTurn(text) {
    const cursor = Mantis.cursor, link = Mantis.link, actions = Mantis.actions;
    const turn = { id: ++seq, t: Date.now(), text: text, timing: null, round_ms: null, entries: [], running: true,
                   reply: "", spoken: "", sent_image: false };
    turns.push(turn);
    while (turns.length > MAX_TURNS) turns.shift();
    while (ledger.length > MAX_TURNS * 6) ledger.shift();
    clearTimeout(dockTimer);
    busy = true;
    emit("start", turn);
    paint();
    if (cursor) { cursor.show(); cursor.busy(true); }

    const did = [], refused = [];
    let moved = false, failed = false;
    try {
      if (!link || typeof link.chat !== "function") throw Object.assign(new Error("no link"), { code: "no-link" });
      if (!link.status || !link.status.connected) throw Object.assign(new Error("not connected"), { code: "not-connected" });

      const req = { text: text, history: history.slice() };
      if (LOOK.test(text) && acceptsImages(link) && actions && typeof actions.frame === "function") {
        /* the picture goes along only when the request is about it and the server's model can take one */
        try {
          const jpeg = await actions.frame();
          if (jpeg) { req.image_b64 = jpeg; turn.sent_image = true; }
        } catch (e) { /* no frame right now: ask without it */ }
      }
      const t0 = performance.now();
      const res = (await link.chat(req)) || {};
      turn.round_ms = Math.round(performance.now() - t0);
      turn.timing = res.timing && typeof res.timing === "object" ? res.timing : null;
      turn.reply = typeof res.reply === "string" ? res.reply.trim() : "";
      if (cursor) cursor.busy(false);
      paint();

      const allowed = Array.isArray(res.actions) ? res.actions : [];
      const denied = Array.isArray(res.denied) ? res.denied : [];
      for (const a of allowed) {
        const name = String(a && a.name), args = a && a.args && typeof a.args === "object" ? a.args : {};
        if (!actions || typeof actions.run !== "function") {
          refused.push(note(turn, { kind: "refused", name: name, args: args, rule: "page", reason: "this page has no actions to run" }));
          continue;
        }
        let target = null;
        try { target = actions.targetFor ? actions.targetFor(name, args) : null; } catch (e) { target = null; }
        if (target && cursor) { await cursor.moveTo(target, { note: phrase(name, args) }); moved = true; }
        let r;
        try { r = (await actions.run(name, args)) || { ok: false, detail: "the page gave no answer" }; }
        catch (e) { r = { ok: false, detail: "the page could not do it: " + clip((e && e.message) || e, 100) }; }
        if (r.ok) {
          did.push(note(turn, { kind: "did", name: name, args: args, rule: a.rule || "G0", reason: a.reason || "allowed",
                                detail: r.detail ? String(r.detail) : "" }));
        } else {
          /* the guard allowed it but the page itself would not or could not do it */
          const e = note(turn, { kind: "refused", name: name, args: args, rule: "page", reason: r.detail ? String(r.detail) : "the page said no" });
          refused.push(e);
          if (cursor) cursor.say(refusalLine(e), { tone: "error" });
        }
        await sleep(reduced() ? 150 : (r.ok ? 700 : 1500));     // long enough to see what changed before moving on
      }
      for (const d of denied) {
        refused.push(note(turn, { kind: "refused", name: String(d && d.name), args: d ? d.args : undefined,
                                  rule: d && d.rule ? String(d.rule) : "", reason: d && d.reason ? String(d.reason) : "" }));
      }

      let words = turn.reply;
      if (!words) {
        if (did.length) words = "Done: " + did.map((e) => phrase(e.name, e.args).toLowerCase()).join(", ") + ".";
        else if (refused.length) words = "I did not do that.";
        else words = "I found nothing to do for that.";
      }
      const lines = refused.map((e) => ({ text: refusalLine(e), tone: "refused" }));
      note(turn, { kind: "said", detail: words });
      turn.spoken = [words].concat(lines.map((l) => l.text)).join(" ");
      if (cursor) cursor.say(words, { lines: lines });
      if (refused.length) reveal();

      history.push({ role: "user", content: clip(text, 1000) });
      history.push({ role: "assistant", content: clip(words +
        (did.length ? " [did: " + did.map((e) => e.name + "(" + fmtArgs(e.args) + ")").join("; ") + "]" : "") +
        (refused.length ? " [refused: " + refused.map((e) => e.name).join(", ") + "]" : ""), 600) });
      history = history.slice(-HISTORY_TURNS * 2);
    } catch (e) {
      failed = true;
      const words = explain(e);
      note(turn, { kind: "error", detail: words });
      turn.spoken = words;
      if (cursor) { cursor.busy(false); cursor.say(words, { tone: "error" }); }
      reveal();
      console.warn("Mantis: the turn failed:", e);
    } finally {
      busy = false;
      turn.running = false;
      if (cursor) cursor.busy(false);
      paint();
      emit("end", turn);
      /* out on the page after pressing something (in this turn or an earlier one): stay long enough to be read,
         then go back to the resting place */
      if (cursor && (moved || !cursor.state().docked)) {
        clearTimeout(dockTimer);
        const stay = Math.max(2800, Math.min(7000, 1800 + turn.spoken.length * 45));
        dockTimer = setTimeout(() => { if (!busy) cursor.dock(); }, failed ? 2500 : stay);
      }
    }
    return turn;
  }

  /* Turns run one after another: a second request waits for the first to finish pressing things. */
  function handle(text) {
    text = String(text == null ? "" : text).replace(/\s+/g, " ").trim().slice(0, 2000);
    if (!text) return Promise.resolve(null);
    const next = queue.then(() => runTurn(text));
    queue = next.catch(() => {});
    return next;
  }
  function clear() {
    ledger.length = 0;
    turns.length = 0;
    history = [];
    paint();
    return api;
  }

  function start() {
    if (!root) mount(document.getElementById("mantisLedger"));
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();

  const api = {
    handle: handle, ledger: ledger, turns: turns, on: on, clear: clear, renderEntry: renderEntry,
    mountLedger: mount, openLedger: function (yes) { setOpen(yes !== false); return api; },
    get busy() { return busy; },
    get history() { return history.slice(); },
  };
  Mantis.agent = api;
})();
