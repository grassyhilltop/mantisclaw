/* MantisClaw: the input at the cursor.

   Tap the resting cursor and a small input opens right there: a text field, a microphone and a send button, with the
   last few exchanges above it and a row of example requests to tap. It is deliberately lighter than a chat sidebar.
   Enter sends, Escape closes, and "/" opens it from anywhere on the page when no field has the focus. Its header shows
   how fast the last answer came: the model, tokens per second, the time on the server and the round trip.

     Mantis.chat.open()  /  Mantis.chat.close()  /  Mantis.chat.toggle()  /  Mantis.chat.isOpen

   With no server connected it offers two ways on: connect one, or practice mode (a keyword matcher in the page, no
   language model; agent.js), which is labelled as that for as long as it is on.

   The microphone uses the browser's own speech recognition (the Web Speech API); the button is hidden where the
   browser has none (a quiet line says why), and listening ends by itself after 8 s of hearing nothing. Replies can be
   read aloud (speechSynthesis) behind the speaker button, which starts off.
   What is typed or spoken goes to Mantis.agent.handle(text) and nowhere else. */
(function () {
  "use strict";
  const Mantis = (window.Mantis = window.Mantis || {});
  if (Mantis.chat) return;

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  const canSpeak = "speechSynthesis" in window && typeof window.SpeechSynthesisUtterance === "function";
  const KEEP = 3;                       // exchanges kept in view above the input
  const HEAR_MS = 8000;                 // listening with nothing heard for this long ends by itself
  const SPEAK_KEY = "mantis.speak";
  const NEED = "Mantis needs an agent server to act.";
  const ICON = 'viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" ' +
               'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  const MIC = "<svg " + ICON + '><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
  const SPEAKER = "<svg " + ICON + '><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/>' +
                  '<path class="mantis-slash" d="M3 3l18 18"/></svg>';
  const SEND = "<svg " + ICON + '><path d="M5 12h14M13 6l6 6-6 6"/></svg>';

  let panel = null, speedEl, logEl, needEl, needText, needBtn, practiceBtn, chipsEl, form, input, micBtn, speakBtn, hintEl;
  let isOpen = false, wired = false, linkWired = false, rec = null, listening = false, speakOn = false;
  let hintTimer = 0, pollTimer = 0, nudgeTimer = 0, chipKey = null, speedKey = null, reopen = false, aside = false, opener = null;
  const shown = [];                     // the last few turns, the agent's own objects: {id, text, entries, queued, running, ...}
  const coarse = () => !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);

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

  function build() {
    if (panel) return;
    panel = make("div", "mantis-chat");
    panel.id = "mantisChat";
    panel.setAttribute("role", "region");            // a light input beside the page, not a dialog: Tab goes on to the page
    panel.setAttribute("aria-label", "Talk to Mantis");
    panel.setAttribute("data-mantis-avoid", "");     // the cursor's speech bubble keeps clear of this

    const closeBtn = make("button", "mantis-close", "\u00d7");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Close");
    closeBtn.title = "Close (Esc)";
    closeBtn.addEventListener("click", () => close());

    const head = make("div", "mantis-head");
    const title = make("span", "mantis-title");
    title.appendChild(document.createElement("i"));
    title.appendChild(document.createTextNode("Mantis"));
    speedEl = make("div", "mantis-head-speed");          // how fast the last answer came; filled by paintSpeed()
    head.append(title, speedEl);

    logEl = make("ol", "mantis-log");
    logEl.setAttribute("aria-live", "polite");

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
      if (!coarse()) input.focus({ preventScroll: true });
    });
    needEl.append(needText, needBtn, practiceBtn);

    chipsEl = make("div", "mantis-chips");
    chipsEl.setAttribute("role", "group");
    chipsEl.setAttribute("aria-label", "Example requests");
    chipsEl.hidden = true;

    form = make("form", "mantis-row");
    form.noValidate = true;
    input = make("input", "mantis-input");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.maxLength = 500;
    input.placeholder = "Ask Mantis to do something";
    input.setAttribute("aria-label", "Message to Mantis");
    input.setAttribute("enterkeyhint", "send");
    micBtn = iconButton("mantis-mic", MIC, "Speak",
                        "Speak. Your browser turns speech into text and may use an online service for it.");
    micBtn.setAttribute("aria-pressed", "false");
    micBtn.hidden = !SR;
    micBtn.addEventListener("click", () => (listening ? stopListening() : startListening()));
    speakBtn = iconButton("mantis-speak", SPEAKER, "Read replies aloud", "Read replies aloud: off");
    speakBtn.setAttribute("aria-pressed", "false");
    speakBtn.hidden = !canSpeak;
    speakBtn.addEventListener("click", () => setSpeak(!speakOn));
    const sendBtn = iconButton("mantis-send", SEND, "Send", "Send (Enter)");
    sendBtn.type = "submit";
    form.append(input, micBtn, speakBtn, sendBtn);
    form.addEventListener("submit", (e) => { e.preventDefault(); send(); });

    hintEl = make("div", "mantis-hint");
    hintEl.setAttribute("role", "status");

    panel.append(closeBtn, head, logEl, needEl, chipsEl, form, hintEl);
    document.documentElement.appendChild(panel);    // beside the cursor's layer, outside any transformed ancestor

    try { speakOn = canSpeak && window.localStorage.getItem(SPEAK_KEY) === "1"; } catch (e) { speakOn = false; }
    paintSpeak();
  }

  /* ---------------- connection, practice mode, speed, examples ---------------- */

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
    input.placeholder = ok ? "Ask Mantis to do something" : practice ? "Name a control, like: depth off" : "Connect a server first";
    paintSpeed();
    paintChips();
    if (ok && reopen) { reopen = false; if (!isOpen) open(); }
  }
  function nudgeNeed() {
    needEl.hidden = false;
    needEl.classList.add("mantis-nudge");
    clearTimeout(nudgeTimer);
    nudgeTimer = setTimeout(() => needEl.classList.remove("mantis-nudge"), 2600);
  }
  /* The speed of the last answer, in the header. Practice mode has no model and so no speed: its label is in the line
     above the examples instead. */
  function paintSpeed() {
    if (!panel) return;
    const agent = Mantis.agent;
    let s = null;
    try { s = agent && connected() ? agent.speed : null; } catch (e) { s = null; }
    const key = s ? JSON.stringify(s) : "";
    if (key === speedKey) return;
    speedKey = key;
    speedEl.textContent = "";
    if (s && agent.renderSpeed) speedEl.appendChild(agent.renderSpeed(s));
  }
  /* A few things to ask for, from what the page offers right now. Tapping one sends it. */
  function paintChips() {
    if (!panel) return;
    const agent = Mantis.agent;
    let list = [];
    try { list = agent && typeof agent.examples === "function" ? agent.examples() : []; } catch (e) { list = []; }
    const key = list.join("\n");
    if (key === chipKey) return;
    chipKey = key;
    const hadFocus = chipsEl.contains(document.activeElement);
    chipsEl.textContent = "";
    chipsEl.hidden = !list.length;
    if (!list.length) return;
    chipsEl.appendChild(make("span", "mantis-chips-label", "Try"));
    list.forEach((text) => {
      const b = make("button", "mantis-chip", text);
      b.type = "button";
      b.addEventListener("click", () => { submit(text); if (!coarse()) input.focus({ preventScroll: true }); });
      chipsEl.appendChild(b);
    });
    if (hadFocus && isOpen) input.focus({ preventScroll: true });
  }

  /* ---------------- the short list above the input ---------------- */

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
      while (shown.length > KEEP) shown.shift();
      paintLog();
    });
    agent.on("start", paintLog);
    agent.on("entry", paintLog);
    agent.on("end", (turn) => {
      paintLog();
      paintSpeed();
      paintChips();                     // what was just done changes what is worth offering ("depth off" becomes "on")
      if (speakOn && turn && turn.spoken) speak(turn.spoken);
    });
    agent.on("mode", paintLink);
  }
  function paintLog() {
    if (!panel) return;
    const agent = Mantis.agent;
    logEl.textContent = "";
    shown.forEach((turn) => {
      const li = make("li", "mantis-ex" + (turn.source === "remote" ? " mantis-remote" : ""));
      li.appendChild(make("div", "mantis-ask", turn.text));
      const ul = make("ul", "mantis-entries");
      (turn.entries || []).forEach((entry) => {
        if (agent && agent.renderEntry) ul.appendChild(agent.renderEntry(entry));
      });
      li.appendChild(ul);
      if (turn.queued) li.appendChild(make("div", "mantis-wait", "Waiting for the request before it\u2026"));
      else if (turn.running) li.appendChild(make("div", "mantis-wait", turn.entries.length ? "Working\u2026" : "Thinking\u2026"));
      else if (turn.mode === "practice") li.appendChild(make("div", "mantis-practice-note", (agent && agent.PRACTICE_LABEL) || "Practice mode"));
      logEl.appendChild(li);
    });
    logEl.scrollTop = logEl.scrollHeight;
    aimTail();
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
    const text = input.value.trim();
    if (!text) { hint("Type what you want the page to do, or tap one of the examples."); if (!coarse()) input.focus({ preventScroll: true }); return; }
    if (submit(text)) input.value = "";                 // not sent: the words stay in the field, nothing is lost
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
  function startListening() {
    if (!SR || listening) return;
    if (canSpeak) window.speechSynthesis.cancel();      // do not listen to our own voice
    let heard = "", sent = false, failed = false;
    try {
      rec = new SR();
      rec.lang = document.documentElement.lang || navigator.language || "en-US";
      rec.interimResults = true;
      rec.continuous = false;
      rec.maxAlternatives = 1;
    } catch (e) { rec = null; hint("Speech recognition did not start.", true); return; }
    const mine = rec;
    /* Some browsers never answer at all (no microphone, no service, a permission prompt left open): stop after a while
       of hearing nothing, and say so, rather than show "Listening..." for ever. Each word heard starts the wait again. */
    let quiet = 0;
    const wait = () => {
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
      let interim = "", gotFinal = false;
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const said = e.results[i][0] ? e.results[i][0].transcript : "";
        if (e.results[i].isFinal) { heard += said; gotFinal = true; } else interim += said;
      }
      input.value = (heard + interim).replace(/\s+/g, " ").trim();   // the words appear in the field as they are heard
      if (gotFinal && heard.trim() && !sent) {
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
      if (!failed && !sent) hint("");
    };
    try { rec.start(); } catch (e) { rec = null; hint("Speech recognition did not start.", true); return; }
    listening = true;
    paintMic();
    hint("Listening\u2026", false, 0);
    wait();
    input.focus({ preventScroll: true });
  }
  /* No speech recognition in this browser (Firefox, for one): the microphone button is not shown, and this says why,
     once, instead of leaving people to wonder where the "speak" part went. */
  let voiceNoted = false;
  function noVoice() {
    if (SR || voiceNoted) return;
    voiceNoted = true;
    hint("Voice input needs a browser with speech recognition, such as Chrome, Edge or Safari. Type instead.", false, 9000);
  }
  function stopListening() {
    if (!rec) return;
    try { rec.abort(); } catch (e) { /* not started */ }
    listening = false;
    paintMic();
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
  function speak(text) {
    if (!canSpeak || !text) return;
    try {
      window.speechSynthesis.cancel();
      const u = new window.SpeechSynthesisUtterance(String(text).slice(0, 400));
      u.lang = document.documentElement.lang || navigator.language || "en-US";
      window.speechSynthesis.speak(u);
    } catch (e) { /* no voice on this machine */ }
  }

  /* ---------------- open and close ---------------- */

  function aimTail() {                  // the little tail on top of the input points up at the cursor's arrow
    const c = Mantis.cursor;
    if (!panel || !isOpen || !c || !c.dockSpot) return;
    const r = panel.getBoundingClientRect();
    panel.style.setProperty("--mantis-tail", Math.max(14, Math.min(c.dockSpot().x + 3 - r.left, r.width - 26)) + "px");
  }
  /* Where the open input ends, for the ledger that opens below it in the same left column (mantis.css). Only while it
     hangs from the top: on a phone it sits at the bottom, and there opening one folds the other. */
  let chatB = -1;
  function room() {
    let b = 0;
    if (panel && isOpen) {
      const r = panel.getBoundingClientRect();
      if (r.height > 0 && r.top < (window.innerHeight || 0) / 3) b = Math.round(r.bottom);
    }
    if (b !== chatB) { chatB = b; document.documentElement.style.setProperty("--mantis-chat-b", b + "px"); }
  }
  const roomWatch = window.ResizeObserver ? new ResizeObserver(() => room()) : null;
  function open() {
    build();
    wire();
    const c = Mantis.cursor;
    if (!isOpen) {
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
      emit("open");
    }
    paintLink();
    paintLog();
    aimTail();
    room();
    if (roomWatch) roomWatch.observe(panel);
    aside = false;
    reopen = false;
    /* the open ledger would lie under this input in a narrow window: it folds away (its button stays) */
    const agent = Mantis.agent;
    if (agent && typeof agent.overlaps === "function" && agent.overlaps(panel)) agent.openLedger(false);
    if (!coarse()) input.focus({ preventScroll: true });
    noVoice();
  }
  function close() {
    aside = false;
    reopen = false;
    if (!isOpen) return;
    isOpen = false;
    stopListening();
    clearInterval(pollTimer);
    panel.classList.remove("mantis-open");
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

  /* typing somewhere already? then "/" is just a character */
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
  window.addEventListener("resize", () => { aimTail(); room(); });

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
