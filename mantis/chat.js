/* MantisClaw: the input at the cursor.

   Tap the resting cursor and a small input opens right there: a text field, a microphone and a send button, with the
   last few exchanges above it. It is deliberately lighter than a chat sidebar. Enter sends, Escape closes, and "/"
   opens it from anywhere on the page when no field has the focus.

     Mantis.chat.open()  /  Mantis.chat.close()  /  Mantis.chat.toggle()  /  Mantis.chat.isOpen

   The microphone uses the browser's own speech recognition (the Web Speech API); the button is hidden where the
   browser has none. Replies can be read aloud (speechSynthesis) behind the speaker button, which starts off.
   What is typed or spoken goes to Mantis.agent.handle(text) and nowhere else. */
(function () {
  "use strict";
  const Mantis = (window.Mantis = window.Mantis || {});
  if (Mantis.chat) return;

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  const canSpeak = "speechSynthesis" in window && typeof window.SpeechSynthesisUtterance === "function";
  const KEEP = 3;                       // exchanges kept in view above the input
  const SPEAK_KEY = "mantis.speak";
  const ICON = 'viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" ' +
               'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  const MIC = "<svg " + ICON + '><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
  const SPEAKER = "<svg " + ICON + '><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/>' +
                  '<path class="mantis-slash" d="M3 3l18 18"/></svg>';
  const SEND = "<svg " + ICON + '><path d="M5 12h14M13 6l6 6-6 6"/></svg>';

  let panel = null, logEl, needEl, needBtn, form, input, micBtn, speakBtn, hintEl;
  let isOpen = false, wired = false, linkWired = false, rec = null, listening = false, speakOn = false;
  let hintTimer = 0, pollTimer = 0, nudgeTimer = 0;
  const shown = [];                     // the last few turns, as the agent reports them: {id, text, entries, running}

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
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Talk to Mantis");
    panel.setAttribute("data-mantis-avoid", "");     // the cursor's speech bubble keeps clear of this

    const closeBtn = make("button", "mantis-close", "\u00d7");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Close");
    closeBtn.title = "Close (Esc)";
    closeBtn.addEventListener("click", () => close());

    logEl = make("ol", "mantis-log");
    logEl.setAttribute("aria-live", "polite");

    needEl = make("div", "mantis-need");
    needEl.appendChild(make("span", "", "Mantis needs an agent server to act."));
    needBtn = make("button", "mantis-btn", "Connect");
    needBtn.type = "button";
    needBtn.addEventListener("click", openConnect);
    needEl.appendChild(needBtn);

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

    panel.append(closeBtn, logEl, needEl, form, hintEl);
    document.documentElement.appendChild(panel);    // beside the cursor's layer, outside any transformed ancestor

    try { speakOn = canSpeak && window.localStorage.getItem(SPEAK_KEY) === "1"; } catch (e) { speakOn = false; }
    paintSpeak();
  }

  /* ---------------- connection ---------------- */

  function connected() {
    const l = Mantis.link;
    return !!(l && l.status && l.status.connected);
  }
  function connectTarget() {            // where "Connect" can take the reader, if the page offers a connect panel
    const l = Mantis.link;
    if (l && typeof l.openPanel === "function") return () => l.openPanel();
    const el = document.getElementById("mantisConnect");
    if (el) return () => el.scrollIntoView({ behavior: "smooth", block: "center" });
    return null;
  }
  function openConnect() {
    const go = connectTarget();
    if (go) { try { go(); } catch (e) { console.error(e); } }
  }
  function paintLink() {
    if (!panel) return;
    const ok = connected();
    needEl.hidden = ok;
    needBtn.hidden = !connectTarget();
    if (ok) needEl.classList.remove("mantis-nudge");
    input.placeholder = ok ? "Ask Mantis to do something" : "Connect a server first";
  }
  function nudgeNeed() {
    needEl.hidden = false;
    needEl.classList.add("mantis-nudge");
    clearTimeout(nudgeTimer);
    nudgeTimer = setTimeout(() => needEl.classList.remove("mantis-nudge"), 2600);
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
    agent.on("start", (turn) => {
      shown.push({ id: turn.id, text: turn.text, entries: [], running: true });
      while (shown.length > KEEP) shown.shift();
      paintLog();
    });
    agent.on("entry", (entry) => {
      const ex = find(entry.turn);
      if (ex) { ex.entries.push(entry); paintLog(); }
    });
    agent.on("end", (turn) => {
      const ex = find(turn.id);
      if (ex) { ex.running = false; paintLog(); }
      if (speakOn && turn.spoken) speak(turn.spoken);
    });
  }
  function find(id) {
    for (let i = shown.length - 1; i >= 0; i--) if (shown[i].id === id) return shown[i];
    return null;
  }
  function paintLog() {
    if (!panel) return;
    const agent = Mantis.agent;
    logEl.textContent = "";
    shown.forEach((ex) => {
      const li = make("li", "mantis-ex");
      li.appendChild(make("div", "mantis-ask", ex.text));
      const ul = make("ul", "mantis-entries");
      ex.entries.forEach((entry) => {
        if (agent && agent.renderEntry) ul.appendChild(agent.renderEntry(entry));
      });
      li.appendChild(ul);
      if (ex.running) li.appendChild(make("div", "mantis-wait", ex.entries.length ? "Working\u2026" : "Thinking\u2026"));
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
  function send() {
    const text = input.value.trim();
    if (!text) return;
    wire();
    if (!connected()) { nudgeNeed(); return; }          // keep the words in the field: nothing is lost
    const agent = Mantis.agent;
    if (!agent || typeof agent.handle !== "function") { hint("The agent part of this page did not load.", true); return; }
    stopListening();
    input.value = "";
    hint("");
    Promise.resolve(agent.handle(text)).catch((e) => console.error(e));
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
    rec.onresult = (e) => {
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
      if (rec === mine) rec = null;
      listening = false;
      paintMic();
      if (!failed && !sent) hint("");
    };
    try { rec.start(); } catch (e) { rec = null; hint("Speech recognition did not start.", true); return; }
    listening = true;
    paintMic();
    hint("Listening\u2026", false, 0);
    input.focus({ preventScroll: true });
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

  function aimTail() {                  // the little tail under the input points at the cursor's arrow
    const c = Mantis.cursor;
    if (!panel || !isOpen || !c || !c.dockSpot) return;
    const r = panel.getBoundingClientRect();
    panel.style.setProperty("--mantis-tail", Math.max(14, Math.min(c.dockSpot().x + 3 - r.left, r.width - 26)) + "px");
  }
  function open() {
    build();
    wire();
    const c = Mantis.cursor;
    if (!isOpen) {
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
    input.focus({ preventScroll: true });
  }
  function close() {
    if (!isOpen) return;
    isOpen = false;
    stopListening();
    clearInterval(pollTimer);
    panel.classList.remove("mantis-open");
    if (panel.contains(document.activeElement)) document.activeElement.blur();
    const c = Mantis.cursor;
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
  window.addEventListener("resize", aimTail);

  function start() {
    wire();
    const c = Mantis.cursor;
    if (!c) return;
    c.on("tap", toggle);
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
