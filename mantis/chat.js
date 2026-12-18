/* MantisClaw: the input at the cursor.

   Tap the resting cursor (or press "/") and a small frosted panel opens beside it. From the top:

     the header      "Mantis", the model it talks to in a quiet line ("Nemotron 3.5 Bolt E2B · T4"), a button that
                     reads replies aloud (off until pressed), one that puts a dragged cursor back in its corner (only
                     while it has been moved), and close
     the exchanges   a short chat that scrolls: newest at the bottom, kept in view as new lines arrive unless the
                     reader has scrolled up (then a "Latest" button appears), faded at the edge where there is more.
                     Under each answer a quiet line says how fast it came (tokens a second, the round trip); a click
                     on it opens the full readout (model, server time, GPU, guard)
     the field       grows with the text up to a few lines, then scrolls. Enter sends, Shift+Enter starts a new line.
                     Under it: the microphone, the push-to-talk hint and send
     suggestions     a few light chips to tap, from what the page offers now, and one marked with a shield and
                     "should be refused": a request that ends in a refusal, as a safety demo (Mantis.agent.demo())

     Mantis.chat.open()  /  Mantis.chat.close()  /  Mantis.chat.toggle()  /  Mantis.chat.isOpen

   With no server connected it offers two ways on: connect one, or practice mode (a keyword matcher in the page, no
   language model; agent.js), which is labelled as that for as long as it is on.

   Voice in: the browser's own speech recognition (the Web Speech API). The microphone button listens until a pause;
   holding the ` key (the one left of 1; Ctrl+` while typing in the field) listens for as long as it is held and sends
   on release: push to talk. Neither shows where the browser has no speech recognition (a quiet line says why).
   Plain listening ends by itself after 8 s of hearing nothing. Voice out: speechSynthesis, with the most natural voice
   the browser offers for the page's language (one whose name says Natural, Neural, Premium or Enhanced, or Google's
   or Apple's usual good voices), behind the speaker button, which starts off.
   What is typed or spoken goes to Mantis.agent.handle(text) and nowhere else. */
(function () {
  "use strict";
  const Mantis = (window.Mantis = window.Mantis || {});
  if (Mantis.chat) return;

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  const canSpeak = "speechSynthesis" in window && typeof window.SpeechSynthesisUtterance === "function";
  const KEEP = 30;                      // exchanges kept in the list (it scrolls)
  const CHIPS = 5;                      // suggestions under the field, besides the safety demo
  const HEAR_MS = 8000;                 // listening with nothing heard for this long ends by itself
  const FIELD_MAX = 160;                // px: the field grows with the text up to this, then scrolls
  const WAIT_SHOW_MS = 1500;            // waiting longer than this for the model: a spinner and the seconds
  const SPEAK_KEY = "mantis.speak";
  const SPEAK_RATE = 1.05;
  /* Push to talk. The key left of 1 (its code is "Backquote" whatever the keyboard's layout prints on it): no browser
     shortcut uses it, Fast Eyes does not, and nobody types it while talking to a page. Space would scroll the page and
     stops the arm on Fast Eyes; Alt opens the browser's menu on Windows; Ctrl+Space switches the input language on a
     Mac. In a text field it stays a character, except in this input with Ctrl held. */
  const PTT_CODE = "Backquote", PTT_KEY = "`";
  const NEED = "Mantis needs an agent server to act.";
  const ICON = 'viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" ' +
               'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  const MIC = "<svg " + ICON + '><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
  const SPEAKER = "<svg " + ICON + '><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/>' +
                  '<path class="mantis-slash" d="M3 3l18 18"/></svg>';
  const SEND = "<svg " + ICON + '><path d="M12 19V5M6 11l6-6 6 6"/></svg>';
  const CORNER = "<svg " + ICON + '><path d="M9 5h10v10"/><path d="M19 5L7 17"/></svg>';
  const SHIELD = '<svg class="mantis-shield" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" ' +
                 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v6c0 4.2-3 7.4-7 9-4-1.6-7-4.8-7-9V6z"/></svg>';
  const motionQuery = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const reduced = () => !!(motionQuery && motionQuery.matches);

  let panel = null, modelEl, homeBtn, logWrap, logEl, jumpBtn, needEl, needText, needBtn, practiceBtn, chipsEl, form, field, tools,
      micBtn, pttEl, speakBtn, sendBtn, hintEl;
  let isOpen = false, wired = false, linkWired = false, rec = null, listening = false, speakOn = false, hold = null, ptt = false;
  let hintTimer = 0, pollTimer = 0, nudgeTimer = 0, waitTimer = 0, rippleTimer = 0, chipKey = null, modelKey = null;
  let reopen = false, aside = false, opener = null, toEnd = true, unseen = false, stuck = true;   // stuck: the list shows its newest line
  const shown = [];                     // the turns in the list, the agent's own objects: {id, text, entries, queued, running, ...}
  const openMeta = new Set();           // turns whose speed readout is open
  const coarse = () => !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
  const narrow = () => (document.documentElement.clientWidth || window.innerWidth) <= 640;

  const listeners = { open: [], close: [] };
  function emit(type) { listeners[type].slice().forEach((fn) => { try { fn(); } catch (e) { console.error(e); } }); }

  function make(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function iconButton(cls, svg, name, title) {
    const b = make("button", "mantis-icon " + cls);
    b.type = "button";
    b.innerHTML = svg;                  // a fixed string from this file, never page or model text
    b.setAttribute("aria-label", name);
    b.title = title || name;
    return b;
  }
  function fmtMs(v) { return v < 1000 ? Math.round(v) + " ms" : (v / 1000).toFixed(v < 10000 ? 2 : 1) + " s"; }

  function build() {
    if (panel) return;
    panel = make("div", "mantis-chat");
    panel.id = "mantisChat";
    panel.setAttribute("role", "region");            // a light input beside the page, not a dialog: Tab goes on to the page
    panel.setAttribute("aria-label", "Talk to Mantis");
    panel.setAttribute("data-mantis-avoid", "");     // the cursor's speech bubble keeps clear of this

    /* the header: whose input this is and the model it talks to, then the few settings */
    const head = make("div", "mantis-head");
    const title = make("span", "mantis-title");
    title.appendChild(document.createElement("i"));
    title.appendChild(document.createTextNode("Mantis"));
    modelEl = make("span", "mantis-head-model");
    homeBtn = iconButton("mantis-home", CORNER, "Put Mantis back in the top right corner");
    homeBtn.hidden = true;
    homeBtn.addEventListener("click", () => { const c = Mantis.cursor; if (c && c.resetSpot) c.resetSpot(); });
    speakBtn = iconButton("mantis-speak", SPEAKER, "Read replies aloud", "Read replies aloud: off");
    speakBtn.setAttribute("aria-pressed", "false");
    speakBtn.hidden = !canSpeak;
    speakBtn.addEventListener("click", () => setSpeak(!speakOn));
    const closeBtn = make("button", "mantis-close", "\u00d7");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Close");
    closeBtn.title = "Close (Esc)";
    closeBtn.addEventListener("click", () => close());
    head.append(title, modelEl, homeBtn, speakBtn, closeBtn);

    needEl = make("div", "mantis-need");
    needText = make("span", "", NEED);
    needBtn = make("button", "mantis-btn", "Connect");
    needBtn.type = "button";
    needBtn.addEventListener("click", openConnect);
    practiceBtn = make("button", "mantis-btn mantis-quiet", "Practice mode");
    practiceBtn.type = "button";
    practiceBtn.addEventListener("click", () => {
      const agent = Mantis.agent;
      if (!agent || typeof agent.practice !== "function") return;
      agent.practice(!agent.practiceOn);
      paintLink();
      if (!coarse()) field.focus({ preventScroll: true });
    });
    needEl.append(needText, needBtn, practiceBtn);

    /* the exchanges: a list that scrolls, with a fade where there is more and a way back to the newest */
    logWrap = make("div", "mantis-logwrap");
    logEl = make("ol", "mantis-log");
    logEl.setAttribute("aria-live", "polite");
    logEl.setAttribute("aria-label", "Your requests and what Mantis did");
    logEl.tabIndex = -1;
    logEl.addEventListener("scroll", () => { stuck = atEnd(); paintScroll(); }, { passive: true });
    /* the list loses height when the field grows (a long message, dictation): the newest line stays in view */
    if (window.ResizeObserver) new ResizeObserver(() => { if (stuck && !atEnd()) { logEl.scrollTop = logEl.scrollHeight; paintScroll(); } }).observe(logEl);
    jumpBtn = make("button", "mantis-jump");
    jumpBtn.type = "button";
    jumpBtn.hidden = true;
    jumpBtn.addEventListener("click", () => {
      logEl.scrollTo({ top: logEl.scrollHeight, behavior: reduced() ? "auto" : "smooth" });
      unseen = false;
      paintScroll();
    });
    logWrap.append(logEl, jumpBtn);

    /* the field, and under it the microphone, the push-to-talk hint and send */
    form = make("form", "mantis-composer");
    form.noValidate = true;
    field = make("textarea", "mantis-input");
    field.rows = 1;
    field.autocomplete = "off";
    field.spellcheck = false;
    field.maxLength = 2000;                          // what the agent sends at most (agent.js)
    field.placeholder = "Ask Mantis to do something";
    field.setAttribute("aria-label", "Message to Mantis");
    field.setAttribute("enterkeyhint", "send");
    field.addEventListener("input", fit);
    field.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
    });
    field.addEventListener("focus", paintPtt);
    field.addEventListener("blur", paintPtt);
    tools = make("div", "mantis-tools");
    micBtn = iconButton("mantis-mic", MIC, "Speak",
                        "Speak. Your browser turns speech into text and may use an online service for it.");
    micBtn.setAttribute("aria-pressed", "false");
    micBtn.hidden = !SR;
    micBtn.addEventListener("click", () => (listening ? stopListening() : startListening(false)));
    pttEl = make("span", "mantis-ptt");
    pttEl.title = "Push to talk: hold the " + PTT_KEY + " key (left of 1) and speak; let go to send. While typing in this field, hold Ctrl+" + PTT_KEY + ".";
    sendBtn = iconButton("mantis-send", SEND, "Send", "Send (Enter). Shift+Enter starts a new line.");
    sendBtn.type = "submit";
    tools.append(micBtn, pttEl, sendBtn);
    form.append(field, tools);
    form.addEventListener("submit", (e) => { e.preventDefault(); send(); });
    form.addEventListener("click", (e) => { if (e.target === form || e.target === tools) field.focus({ preventScroll: true }); });

    hintEl = make("div", "mantis-hint");
    hintEl.setAttribute("role", "status");

    chipsEl = make("div", "mantis-chips");
    chipsEl.setAttribute("role", "group");
    chipsEl.setAttribute("aria-label", "Things to try");
    chipsEl.hidden = true;

    panel.append(head, needEl, logWrap, form, hintEl, chipsEl);
    document.documentElement.appendChild(panel);    // beside the cursor's layer, outside any transformed ancestor

    try { speakOn = canSpeak && window.localStorage.getItem(SPEAK_KEY) === "1"; } catch (e) { speakOn = false; }
    paintSpeak();
    paintPtt();
  }

  /* The field grows with what is in it, up to FIELD_MAX (less in a short window), then scrolls. */
  function fieldMax() {
    const h = (window.visualViewport && window.visualViewport.height) || window.innerHeight || 800;
    return Math.round(Math.max(44, Math.min(FIELD_MAX, h * 0.22)));
  }
  function fit() {
    if (!field) return;
    field.style.height = "auto";
    const want = field.scrollHeight, max = fieldMax();
    field.style.height = Math.min(want, max) + "px";
    field.classList.toggle("mantis-scrolls", want > max + 1);
  }

  /* ---------------- connection, practice mode, the model's name, suggestions ---------------- */

  function connected() {
    const l = Mantis.link;
    return !!(l && l.status && l.status.connected);
  }
  function practising() {
    const a = Mantis.agent;
    return !!(a && a.practiceOn);
  }
  function connectTarget() {            // where "Connect" can take the reader, if the page offers a connect panel
    const l = Mantis.link;
    if (l && typeof l.openPanel === "function") return () => l.openPanel();
    if (l && typeof l.open === "function") return () => l.open();
    const el = document.getElementById("mantisConnect");
    if (el) return () => el.scrollIntoView({ behavior: "smooth", block: "center" });
    return null;
  }
  /* The connect panel and this input would sit on top of each other in a small window: the input steps aside, and
     comes back by itself once a server is connected. */
  function openConnect() {
    const go = connectTarget();
    if (!go) return;
    close();
    reopen = true;
    try { go(); } catch (e) { console.error(e); }
  }
  function paintLink() {
    if (!panel) return;
    const ok = connected(), practice = !ok && practising(), agent = Mantis.agent;
    needEl.hidden = ok;
    needEl.classList.toggle("mantis-practice", practice);
    needText.textContent = practice ? ((agent && agent.PRACTICE_LABEL) || "Practice mode") : NEED;
    needBtn.hidden = !connectTarget();
    needBtn.title = "Connect an agent server: the language model runs there";
    practiceBtn.hidden = !(agent && typeof agent.practice === "function");
    practiceBtn.textContent = practice ? "Leave practice mode" : "Practice mode";
    practiceBtn.title = practice ? "Leave practice mode" : "Try it with no server: a keyword matcher in this page, no language model";
    if (ok || practice) needEl.classList.remove("mantis-nudge");
    field.placeholder = ok ? "Ask Mantis to do something" : practice ? "Name a control, like: depth off" : "Connect a server first";
    paintModel();
    paintChips();
    paintHome();
    if (ok && reopen) { reopen = false; if (!isOpen) open(); }
  }
  function nudgeNeed() {
    needEl.hidden = false;
    needEl.classList.add("mantis-nudge");
    clearTimeout(nudgeTimer);
    nudgeTimer = setTimeout(() => needEl.classList.remove("mantis-nudge"), 2600);
  }
  /* The model the input talks to, in the header: quiet, and named as people say it ("Nemotron 3.5 Bolt E2B · T4").
     Its exact name and the last answer's speed are in the line's title. */
  function paintModel() {
    if (!panel) return;
    const agent = Mantis.agent, l = Mantis.link, info = connected() && l.status.info ? l.status.info : null;
    let text = "", title = "";
    if (info && agent) {
      const name = agent.modelName ? agent.modelName(info.model) : String(info.model || "");
      const gpu = agent.gpuShort ? agent.gpuShort() : "";
      text = (name || "model not reported") + (gpu ? " \u00b7 " + gpu : "");
      let s = null;
      try { s = agent.speed; } catch (e) { s = null; }
      title = "Model " + (info.model || "not reported") + (gpu ? " on " + String(info.gpu).split("\n")[0].split(",")[0].trim() : "") +
              (s && !s.idle && !s.practice && agent.speedText ? ". Last answer: " + agent.speedText(s) : "");
    }
    const key = text + "|" + title;
    if (key === modelKey) return;
    modelKey = key;
    modelEl.textContent = text;
    modelEl.title = title;
    modelEl.hidden = !text;
  }
  /* A few things to ask for, from what the page offers right now, and the safety demo. Tapping one sends it. */
  function paintChips() {
    if (!panel) return;
    const agent = Mantis.agent;
    let list = [], demo = null;
    try { list = agent && typeof agent.examples === "function" ? agent.examples().slice(0, CHIPS) : []; } catch (e) { list = []; }
    try { demo = agent && typeof agent.demo === "function" ? agent.demo() : null; } catch (e) { demo = null; }
    const key = list.join("\n") + "|" + (demo ? demo.text + demo.title : "");
    if (key === chipKey) return;
    chipKey = key;
    const hadFocus = chipsEl.contains(document.activeElement);
    chipsEl.textContent = "";
    chipsEl.hidden = !list.length && !demo;
    if (chipsEl.hidden) return;
    chipsEl.appendChild(make("span", "mantis-chips-label", "Try"));
    const chip = (text, cls) => {
      const b = make("button", "mantis-chip" + (cls ? " " + cls : ""));
      b.type = "button";
      b.addEventListener("click", () => { submit(text); if (!coarse()) field.focus({ preventScroll: true }); });
      chipsEl.appendChild(b);
      return b;
    };
    list.forEach((text) => { chip(text).textContent = text; });
    if (demo && demo.text) {
      /* the safety demo: a shield and, lighter, what to expect, so that whoever taps it knows a refusal is the point */
      const b = chip(demo.text, "mantis-demo");
      b.innerHTML = SHIELD;                         // a fixed string from this file; the words go in as text
      b.appendChild(make("span", "mantis-demo-text", demo.text));
      b.appendChild(make("span", "mantis-demo-tag", "should be refused"));
      b.title = demo.title || "A safety demo: this request is refused, and the refusal is listed.";
      b.setAttribute("aria-label", demo.text + ", a safety demo: it should be refused");
    }
    if (hadFocus && isOpen) field.focus({ preventScroll: true });
  }
  function paintHome() {
    if (!panel) return;
    const c = Mantis.cursor;
    homeBtn.hidden = !(c && c.state && c.state().moved);
  }

  /* ---------------- the list of exchanges ---------------- */

  function wire() {
    const link = Mantis.link;
    if (!linkWired && link && typeof link.on === "function") {
      linkWired = true;
      try { link.on("change", paintLink); } catch (e) { /* the page's link script decides what it offers */ }
    }
    const agent = Mantis.agent;
    if (wired || !agent || typeof agent.on !== "function") return;
    wired = true;
    agent.on("queued", (turn) => {
      shown.push(turn);
      while (shown.length > KEEP) { const old = shown.shift(); openMeta.delete(old.id); }
      if (turn && turn.source !== "remote") toEnd = true;   // a person's own request: show it, wherever the list was
      paintLog();
    });
    agent.on("start", paintLog);
    agent.on("entry", paintLog);
    agent.on("wait", paintLog);
    agent.on("end", (turn) => {
      paintLog();
      paintModel();
      paintChips();                     // what was just done changes what is worth offering ("depth off" becomes "on")
      if (speakOn && turn && turn.spoken) speak(turn.spoken);
    });
    agent.on("mode", paintLink);
  }
  const atEnd = () => logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 24;
  function paintLog() {
    if (!panel) return;
    const stick = toEnd || atEnd(), top = logEl.scrollTop, before = logEl.scrollHeight;
    logEl.textContent = "";
    shown.forEach((turn) => logEl.appendChild(renderTurn(turn)));
    if (stick) { logEl.scrollTop = logEl.scrollHeight; unseen = false; }
    else { logEl.scrollTop = top; if (logEl.scrollHeight > before + 2) unseen = true; }
    stuck = stick;
    toEnd = false;
    paintScroll();
    clock();
  }
  function renderTurn(turn) {
    const agent = Mantis.agent;
    const li = make("li", "mantis-ex" + (turn.source === "remote" ? " mantis-remote" : ""));
    li.dataset.turn = turn.id;
    li.appendChild(make("div", "mantis-ask", turn.text));
    const ul = make("ul", "mantis-entries");
    (turn.entries || []).forEach((entry) => { if (agent && agent.renderEntry) ul.appendChild(agent.renderEntry(entry)); });
    li.appendChild(ul);
    if (turn.queued || turn.running) {
      const w = make("div", "mantis-wait");
      w.dataset.turn = turn.id;
      fillWait(w, turn);
      li.appendChild(w);
    } else if (turn.mode === "practice") li.appendChild(make("div", "mantis-practice-note", (agent && agent.PRACTICE_LABEL) || "Practice mode"));
    else if (turn.source !== "remote" && (turn.timing || turn.round_ms != null) && agent && agent.speedOf) li.appendChild(meta(turn));
    return li;
  }
  /* Under an answer, quietly: tokens a second and the round trip. A click opens the whole readout. */
  function meta(turn) {
    const agent = Mantis.agent, s = agent.speedOf(turn);
    const d = make("details", "mantis-meta");
    d.dataset.turn = turn.id;
    if (openMeta.has(turn.id)) d.open = true;
    d.addEventListener("toggle", () => { if (d.open) openMeta.add(turn.id); else openMeta.delete(turn.id); paintScroll(); });
    const sum = make("summary");
    const bits = [];
    if (s.tokens_per_s != null) bits.push(s.tokens_per_s + " tokens/s");
    if (s.round_ms != null) bits.push(fmtMs(s.round_ms));
    else if (s.server_ms != null) bits.push(fmtMs(s.server_ms) + " on the server");
    sum.textContent = bits.join(" \u00b7 ") || "speed";
    sum.title = (agent.speedText ? agent.speedText(s) : "") + ". Click for the details.";
    d.append(sum, agent.renderSpeed(s));
    return d;
  }
  /* What a request that is not finished is waiting for. The model's first answer on a server can take up to a
     minute (it is being loaded onto the GPU): after WAIT_SHOW_MS that is said, with a spinner and the seconds. */
  function fillWait(w, turn) {
    let text, spin = false, warm = false;
    if (turn.queued) text = "Waiting for the request before it\u2026";
    else if (turn.source === "remote" || (turn.entries.length && !turn.waiting_since)) text = "Working\u2026";
    else {
      const ms = turn.waiting_since ? Date.now() - turn.waiting_since : 0, sec = Math.floor(ms / 1000);
      if (ms < WAIT_SHOW_MS) text = "Thinking\u2026";
      else if (turn.warmup) { spin = warm = true; text = "Warming up the model on the GPU\u2026 (the first request can take up to a minute) \u00b7 " + sec + " s"; }
      else { spin = true; text = "Thinking\u2026 " + sec + " s"; }
    }
    if (w.dataset.text === text) return;
    w.dataset.text = text;
    w.textContent = "";
    w.classList.toggle("mantis-warm", warm);
    if (spin) w.appendChild(make("i", "mantis-spin"));
    w.appendChild(make("span", "", text));
  }
  /* the seconds go on counting while something waits */
  function clock() {
    const busy = isOpen && shown.some((t) => t.queued || t.running);
    if (busy && !waitTimer) waitTimer = setInterval(() => {
      if (!panel) return;
      let any = false;
      logEl.querySelectorAll(".mantis-wait").forEach((w) => {
        const turn = shown.find((t) => String(t.id) === w.dataset.turn);
        if (turn && (turn.queued || turn.running)) { any = true; fillWait(w, turn); }
      });
      if (!any || !isOpen) { clearInterval(waitTimer); waitTimer = 0; }
    }, 500);
    else if (!busy && waitTimer) { clearInterval(waitTimer); waitTimer = 0; }
  }
  /* A list that scrolls should look like one: a fade at the edge where there is more, a scrollbar while the pointer
     is over it (mantis.css), and a way back to the newest line when the reader has scrolled up. */
  function paintScroll() {
    if (!panel) return;
    const more = logEl.scrollHeight - logEl.clientHeight > 2, end = atEnd();
    logWrap.classList.toggle("mantis-more-above", more && logEl.scrollTop > 2);
    logWrap.classList.toggle("mantis-more-below", more && !end);
    if (end) unseen = false;
    jumpBtn.hidden = !more || end;
    jumpBtn.textContent = unseen ? "New below \u2193" : "Latest \u2193";
    jumpBtn.classList.toggle("mantis-new", unseen);
    jumpBtn.title = "Jump to the newest line";
  }

  /* ---------------- sending ---------------- */

  function hint(text, isError, ms) {
    if (!panel) return;
    clearTimeout(hintTimer);
    hintEl.textContent = text || "";
    hintEl.classList.toggle("mantis-error", !!isError);
    if (text && ms !== 0) hintTimer = setTimeout(() => { hintEl.textContent = ""; }, ms || 6000);
  }
  /* true if the words went to the agent. With no server and no practice mode nothing is sent, and the line that
     offers both lights up. */
  function submit(text) {
    wire();
    const agent = Mantis.agent;
    if (!agent || typeof agent.handle !== "function") { hint("The agent part of this page did not load.", true); return false; }
    if (!connected() && !practising()) { nudgeNeed(); return false; }
    stopListening();
    hint("");
    Promise.resolve(agent.handle(text)).catch((e) => console.error(e));
    return true;
  }
  function send() {
    const text = field.value.trim();
    if (!text) { hint("Type what you want the page to do, or tap one of the suggestions."); if (!coarse()) field.focus({ preventScroll: true }); return; }
    if (submit(text)) { field.value = ""; fit(); }   // not sent: the words stay in the field, nothing is lost
  }

  /* ---------------- voice in: the Web Speech API ---------------- */

  const SPEECH_ERRORS = {
    "not-allowed": "The microphone is blocked for this page.",
    "service-not-allowed": "Speech recognition is not allowed in this browser.",
    "audio-capture": "No microphone was found.",
    "no-speech": "Heard nothing. Press the microphone and try again.",
    "network": "Speech recognition could not reach its service.",
    "language-not-supported": "Speech recognition does not know this language.",
  };
  function paintMic() {
    if (!panel) return;
    micBtn.setAttribute("aria-pressed", String(listening));
    micBtn.setAttribute("aria-label", listening ? "Stop listening" : "Speak");
  }
  /* The words as they are heard, in the field: all of them in view, however long it gets. */
  function showHeard(text) {
    field.value = text;
    fit();
    field.scrollTop = field.scrollHeight;
  }
  /* held: push to talk. Listening goes on through pauses until the key is let go, and what was heard is sent then.
     Otherwise (the microphone button) it stops at the first pause and sends. */
  function startListening(held) {
    if (!SR || listening) return false;
    if (canSpeak) window.speechSynthesis.cancel();      // do not listen to our own voice
    let heard = "", interim = "", sent = false, failed = false;
    try {
      rec = new SR();
      rec.lang = document.documentElement.lang || navigator.language || "en-US";
      rec.interimResults = true;
      rec.continuous = !!held;
      rec.maxAlternatives = 1;
    } catch (e) { rec = null; hint("Speech recognition did not start.", true); return false; }
    const mine = rec;
    const words = () => (heard + interim).replace(/\s+/g, " ").trim();
    const finish = () => {                              // push to talk let go: send what was heard
      if (sent || failed) return;
      sent = true;
      if (!words()) { hint("Heard nothing. Hold " + PTT_KEY + " while you speak, and let go when you are done.", true); return; }
      showHeard(words());
      send();
    };
    hold = held ? { released: false, ended: false, cancelled: false, finish: finish } : null;
    const session = hold;
    /* Some browsers never answer at all (no microphone, no service, a permission prompt left open): stop after a while
       of hearing nothing, and say so, rather than show "Listening..." for ever. Each word heard starts the wait again.
       Not while a key is held: then the person decides when it ends. */
    let quiet = 0;
    const wait = () => {
      if (held) return;
      clearTimeout(quiet);
      quiet = setTimeout(() => {
        if (rec !== mine || sent) return;
        failed = true;
        try { mine.abort(); } catch (err) { /* already over */ }
        rec = null; listening = false; paintMic();
        hint(SPEECH_ERRORS["no-speech"], true);
      }, HEAR_MS);
    };
    rec.onresult = (e) => {
      wait();
      let gotFinal = false;
      interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const said = e.results[i][0] ? e.results[i][0].transcript : "";
        if (e.results[i].isFinal) { heard += said; gotFinal = true; } else interim += said;
      }
      showHeard(words());                               // the words appear in the field as they are heard
      if (!held && gotFinal && heard.trim() && !sent) {
        sent = true;
        try { mine.stop(); } catch (err) { /* already stopping */ }
        send();
      }
    };
    rec.onerror = (e) => {
      if (e.error === "aborted") return;
      failed = true;
      hint(SPEECH_ERRORS[e.error] || "Speech recognition stopped.", true);
    };
    rec.onend = () => {
      clearTimeout(quiet);
      if (rec === mine) rec = null;
      listening = false;
      paintMic();
      if (session) {
        session.ended = true;
        if (session.cancelled) return;
        if (session.released) finish();
        else if (!failed) hint("Still holding " + PTT_KEY + ": let go to send what was heard.", false, 0);
        return;
      }
      if (!failed && !sent) hint("");
    };
    try { rec.start(); } catch (e) { rec = null; hold = null; hint("Speech recognition did not start.", true); return false; }
    listening = true;
    paintMic();
    hint(held ? "Listening\u2026 let go of " + PTT_KEY + " to send." : "Listening\u2026", false, 0);
    wait();
    if (!held) field.focus({ preventScroll: true });
    return true;
  }
  function stopListening() {
    if (hold) { hold.cancelled = true; hold = null; }
    if (!rec) return;
    try { rec.abort(); } catch (e) { /* not started */ }
    listening = false;
    paintMic();
  }
  /* No speech recognition in this browser (Firefox, for one): the microphone button is not shown, and this says why,
     once, instead of leaving people to wonder where the "speak" part went. Asked for by the push-to-talk key: again. */
  let voiceNoted = false;
  function noVoice(force) {
    if (SR || (voiceNoted && !force)) return;
    voiceNoted = true;
    hint("Voice input needs a browser with speech recognition, such as Chrome, Edge or Safari. Type instead.", false, 9000);
  }
  function paintPtt() {
    if (!panel) return;
    pttEl.hidden = !SR || coarse();
    pttEl.textContent = "";
    pttEl.append("Hold ");
    pttEl.appendChild(make("kbd", "", (document.activeElement === field ? "Ctrl+" : "") + PTT_KEY));
    pttEl.append(" to talk");
  }
  function pttDown() {
    ptt = true;
    if (!isOpen) open({ focus: false });
    if (!SR) { noVoice(true); return; }
    if (listening) stopListening();
    startListening(true);
  }
  function pttUp() {
    if (!ptt) return;
    ptt = false;
    const session = hold;
    if (!session) return;
    hold = null;
    session.released = true;
    if (session.ended) session.finish();
    else if (rec) { try { rec.stop(); } catch (e) { session.finish(); } }
  }

  /* ---------------- voice out: optional, off until the speaker button is pressed ---------------- */

  function paintSpeak() {
    if (!panel) return;
    speakBtn.setAttribute("aria-pressed", String(speakOn));
    speakBtn.title = "Read replies aloud: " + (speakOn ? "on" : "off");
  }
  function setSpeak(yes) {
    speakOn = !!yes && canSpeak;
    try { window.localStorage.setItem(SPEAK_KEY, speakOn ? "1" : "0"); } catch (e) { /* private mode: not kept */ }
    if (!speakOn && canSpeak) window.speechSynthesis.cancel();
    paintSpeak();
  }
  /* The most natural voice the browser has for the page's language. The browsers name their best ones: Edge's online
     voices say "Natural", some others "Neural"; Apple's downloadable ones "Premium" or "Enhanced"; Chrome's "Google US
     English" and Apple's "Samantha" are the good defaults. Apple's novelty voices (Bells, Zarvox, ...) are never taken.
     null: the browser's own default. */
  const NOVELTY = /\b(albert|bad news|bahh|bells|boing|bubbles|cellos|good news|jester|organ|superstar|trinoids|whisper|wobble|zarvox|fred|junior|ralph|kathy|grandma|grandpa|rocko|shelley|sandy|flo|eddy|reed)\b/i;
  let voice = null, voicesSeen = -1;
  function bestVoice() {
    if (!canSpeak || typeof window.speechSynthesis.getVoices !== "function") return null;
    let list = [];
    try { list = window.speechSynthesis.getVoices() || []; } catch (e) { list = []; }
    if (list.length === voicesSeen) return voice;
    voicesSeen = list.length;
    const lang = String(document.documentElement.lang || navigator.language || "en-US").toLowerCase().replace("_", "-");
    const base = lang.split("-")[0], full = lang.indexOf("-") > 0 ? lang : (base === "en" ? "en-us" : lang);
    let best = null, top = -1;
    list.forEach((v) => {
      const vl = String(v.lang || "").toLowerCase().replace("_", "-"), name = String(v.name || "");
      if (vl.split("-")[0] !== base || NOVELTY.test(name)) return;
      let s = vl === full ? 20 : 10;
      if (/\b(natural|neural)\b/i.test(name)) s += 8;
      if (/\b(premium|enhanced)\b/i.test(name)) s += 6;
      if (/^google us english$/i.test(name) || /^samantha\b/i.test(name)) s += 4;
      if (/^google\b/i.test(name)) s += 2;
      if (v.default) s += 1;
      if (s > top) { top = s; best = v; }
    });
    voice = best;
    return voice;
  }
  if (canSpeak && typeof window.speechSynthesis.addEventListener === "function") {
    try { window.speechSynthesis.addEventListener("voiceschanged", () => { voicesSeen = -1; bestVoice(); }); } catch (e) { /* no event */ }
  }
  function speak(text) {
    if (!canSpeak || !text) return;
    try {
      window.speechSynthesis.cancel();
      const u = new window.SpeechSynthesisUtterance(String(text).slice(0, 400));
      const v = bestVoice();
      if (v) u.voice = v;
      u.lang = v && v.lang ? v.lang : document.documentElement.lang || navigator.language || "en-US";
      u.rate = SPEAK_RATE;
      window.speechSynthesis.speak(u);
    } catch (e) { /* no voice on this machine */ }
  }

  /* ---------------- where the panel sits ---------------- */

  /* Beside the resting cursor: below it if there is room (the usual case, the cursor resting in the top band),
     otherwise above it, and towards the middle of the window from it: hanging left from the cursor in the right half
     of the window, right from it in the left half. On a phone (640 px wide or less) it opens at the bottom of the
     window instead, above the on-screen keyboard, where a thumb reaches the field (mantis.css). */
  function placePanel() {
    if (!panel || !isOpen) return;
    const st = panel.style;
    if (narrow()) { st.left = st.top = st.bottom = st.right = st.maxHeight = ""; panel.classList.remove("mantis-above"); return; }
    const c = Mantis.cursor;
    if (!c || !c.dockSpot) return;
    const spot = c.dockSpot(), flag = c.el.querySelector(".mantis-flag");
    const w = document.documentElement.clientWidth || window.innerWidth, h = window.innerHeight;
    const box = { l: spot.x - 6, r: spot.x + 13 + ((flag && flag.offsetWidth) || 84), t: spot.y - 2, b: spot.y + 40 };
    const W = panel.offsetWidth || 360, pad = 12, gap = 8;
    const below = h - (box.b + gap) - pad, above = box.t - gap - pad;
    const need = Math.min(panel.scrollHeight || 300, 320);
    const down = below >= need || below >= above;
    let left = spot.x > w / 2 ? box.r + 4 - W : box.l - 4;
    left = Math.max(pad, Math.min(left, w - pad - W));
    st.right = "auto";
    st.left = Math.round(left) + "px";
    if (down) { st.top = Math.round(box.b + gap) + "px"; st.bottom = "auto"; }
    else { st.top = "auto"; st.bottom = Math.round(h - (box.t - gap)) + "px"; }
    st.maxHeight = Math.round(Math.max(160, down ? below : above)) + "px";
    panel.classList.toggle("mantis-above", !down);
  }
  /* Where the open input ends, for the ledger that opens in the bottom left corner (mantis.css): it stops short of
     an input that hangs from the top in the same column. */
  let chatB = -1;
  function room() {
    let b = 0;
    if (panel && isOpen) {
      const r = panel.getBoundingClientRect();
      if (r.height > 0 && r.top < (window.innerHeight || 0) / 3 && r.left < 400) b = Math.round(r.bottom);
    }
    if (b !== chatB) { chatB = b; document.documentElement.style.setProperty("--mantis-chat-b", b + "px"); }
  }
  const roomWatch = window.ResizeObserver ? new ResizeObserver(() => { room(); }) : null;

  /* ---------------- open and close ---------------- */

  /* Once per opening, the field gives a small pop and a ripple, so the eye finds where to type (none with reduced
     motion). */
  function ripple() {
    if (reduced()) return;
    form.classList.remove("mantis-ripple");
    void form.offsetWidth;                           // restart the animation
    form.classList.add("mantis-ripple");
    clearTimeout(rippleTimer);
    rippleTimer = setTimeout(() => form.classList.remove("mantis-ripple"), 1300);
  }
  function open(opts) {
    build();
    wire();
    const c = Mantis.cursor;
    const first = !isOpen;
    if (first) {
      const was = document.activeElement;                // where the focus goes back to when the input closes
      opener = was && was !== document.body && !panel.contains(was) ? was : null;
      isOpen = true;
      panel.classList.add("mantis-open");
      if (c) {
        c.show();
        c.hush();
        c.awake(true);
        if (!c.state().docked) c.dock();
        c.el.setAttribute("aria-expanded", "true");
      }
      clearInterval(pollTimer);
      pollTimer = setInterval(() => { wire(); paintLink(); }, 1500);   // a page whose link script sends no events
      toEnd = true;
      emit("open");
    }
    paintLink();
    paintLog();
    fit();
    placePanel();
    room();
    if (roomWatch) roomWatch.observe(panel);
    aside = false;
    reopen = false;
    /* the open ledger would lie under this input in a narrow window: it folds away (its button stays) */
    const agent = Mantis.agent;
    if (agent && typeof agent.overlaps === "function" && agent.overlaps(panel)) agent.openLedger(false);
    if (!coarse() && !(opts && opts.focus === false)) field.focus({ preventScroll: true });
    if (first) ripple();
    paintPtt();
    noVoice();
  }
  function close() {
    aside = false;
    reopen = false;
    if (!isOpen) return;
    isOpen = false;
    stopListening();
    clearInterval(pollTimer);
    clock();
    panel.classList.remove("mantis-open", "mantis-above");
    form.classList.remove("mantis-ripple");
    if (roomWatch) roomWatch.unobserve(panel);
    room();
    const c = Mantis.cursor;
    if (panel.contains(document.activeElement)) {
      /* the focus goes back to what opened the input (the cursor, a button), not to the top of the page */
      const back = opener && opener.isConnected ? opener : c && c.state().interactive ? c.el : null;
      document.activeElement.blur();
      if (back) { try { back.focus({ preventScroll: true }); } catch (e) { /* not focusable any more */ } }
    }
    opener = null;
    if (c) { c.awake(false); c.el.setAttribute("aria-expanded", "false"); }
    emit("close");
  }
  function toggle() { if (isOpen) close(); else open(); }

  /* typing somewhere already? then "/" and "`" are just characters */
  function typingIn(t) {
    if (!t || t.nodeType !== 1) return false;
    if (t.isContentEditable) return true;
    if (t.tagName === "TEXTAREA" || t.tagName === "SELECT") return true;
    return t.tagName === "INPUT" && !/^(checkbox|radio|range|button|submit|reset|file|color|image)$/i.test(t.type);
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { if (isOpen) close(); return; }
    if (e.key === "/" && !e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing &&
        !typingIn(e.target) && !typingIn(document.activeElement)) {
      e.preventDefault();               // or the "/" would land in the field that is about to take the focus
      open();
    }
  });
  /* push to talk: hold ` (Ctrl+` in this input) */
  document.addEventListener("keydown", (e) => {
    if (e.code !== PTT_CODE || e.isComposing || e.defaultPrevented) return;
    const typing = typingIn(e.target) || typingIn(document.activeElement);
    const ours = !!(field && (e.target === field || document.activeElement === field));
    if (typing ? !(ours && e.ctrlKey && !e.altKey && !e.metaKey) : (e.ctrlKey || e.altKey || e.metaKey)) return;
    e.preventDefault();                 // no ` typed, and no dead key left waiting for the next letter
    if (e.repeat || ptt) return;
    pttDown();
  }, true);
  document.addEventListener("keyup", (e) => {
    if (e.code !== PTT_CODE || !ptt) return;
    e.preventDefault();
    pttUp();
  }, true);
  window.addEventListener("blur", () => { if (ptt) pttUp(); });   // the key was let go somewhere else
  window.addEventListener("resize", () => { placePanel(); fit(); room(); });

  /* The cursor is about to land on a control that lies under this input: the input steps aside so the control can be
     seen changing, and comes back when the cursor is home again (not on a touch screen, where coming back would also
     bring the keyboard up: there a tap on the cursor opens it as before). */
  function stepAside(a) {
    if (!isOpen || !a || !a.rect) return;
    const p = panel.getBoundingClientRect(), r = a.rect, pad = 14;
    if (r.left > p.right + pad || r.right < p.left - pad || r.top > p.bottom + pad || r.bottom < p.top - pad) return;
    close();
    aside = true;
  }
  function comeBack(a) {
    if (!aside || !a || !a.docked) return;
    aside = false;
    if (!isOpen && !coarse()) open();
  }

  function start() {
    wire();
    const c = Mantis.cursor;
    if (!c) return;
    c.on("tap", toggle);
    c.on("aim", stepAside);
    c.on("arrive", comeBack);
    c.on("place", () => { placePanel(); room(); });
    c.on("moved", paintHome);
    c.show();                           // the resting cursor is the way in, so it is on the page from the start
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();

  Mantis.chat = {
    open: open, close: close, toggle: toggle,
    get isOpen() { return isOpen; },
    on: function (type, fn) { if (listeners[type] && typeof fn === "function") listeners[type].push(fn); return Mantis.chat; },
  };
})();
