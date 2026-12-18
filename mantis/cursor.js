/* MantisClaw: the agent's cursor.

   A labelled arrow that flies to the control the agent is about to press, pulses a ring where it lands and can say a
   line in a speech bubble. It rests in the top right corner of the window, in the band above the page's title, just
   left of the badges and the connection chip that share that corner, and stays there (position: fixed) as the page
   scrolls; a tap on it there opens the input (chat.js). A person can drag the resting cursor anywhere else: that place
   is kept in localStorage (per origin), kept inside the window when it changes size, and a double-click on the cursor,
   or the input's "back to the corner" button, puts it back. A press that moves less than a few pixels is a tap. Once
   per page load it glides in from just off the top right edge (0.8 s, and not at all with reduced motion), so a
   newcomer sees that it is alive. The look and the motion follow the "bring your own AI" cursor of the tiny-ai
   lessons: the same arrow and name tag, a flight that bows like a hand moving (a quadratic Bezier) and eases in and
   out, a ring on arrival.

     Mantis.cursor.show(label)             make it visible; the first time it glides in to its resting place
     Mantis.cursor.moveTo(target, {note})  -> Promise<boolean>, resolved on arrival (false if another move took over).
                                           target: an Element (the page scrolls to it first if it is off screen, and
                                           the cursor lands just inside it), or {x, y} in document pixels
     Mantis.cursor.say(text)               speech bubble at the cursor; it hides by itself
     Mantis.cursor.dock()                  -> Promise<boolean>; back to the resting place, where it stays as the page scrolls

   Also: hide(), hush() (take the bubble down), busy(on) (dots after the name and a slow pulse round the arrow while
   the agent waits for its model), awake(on) (kept for callers; the cursor no longer fades), state(), dockSpot(),
   resetSpot() (the resting place back to the top right corner), relayout() (measure the corner again), el,
   on("tap" | "aim" | "arrive" | "place" | "moved", fn). show(label) with a new label renames the cursor: the agent
   uses that to say who is driving. "aim" fires once the page has scrolled the target into view and before the cursor
   leaves for it, with the target's place in the window, so that anything lying over that spot can step aside.
   "place" fires whenever the resting cursor is set down (a resize, a drag, a new label), with its tip in window
   pixels; "moved" when a person dragged it or put it back.

   Styles are in mantis.css. Nothing in the cursor's layer takes a click except the resting cursor and a bubble's
   close button, so it can never sit between a person and a control. */
(function () {
  "use strict";
  const Mantis = (window.Mantis = window.Mantis || {});
  if (Mantis.cursor) return;

  const NAME = "Mantis";
  const LABEL = NAME + " \u00b7 AI";
  const ARROW = "M2 1l14 9.5-6.2 1.3L13 20l-3.4 1.4-3.2-8.2L2 17z";
  const HOLD_MS = 25000;         // left out on the page with nobody driving it: go back to the resting place
  const DOCK_Y = 6;              // the resting place: the arrow's tip, this far down from the top of the window, ...
  const EDGE = 12, GAP = 10;     // ... and its name tag ending GAP px left of the corner's badges and chip (EDGE px from the edge without them)
  const CORNER = "#mantisLinkChip, #mantisBadges, [data-mantis-top]";   // fixed things of ours in the top right corner
  const SPOT_KEY = "mantis.cursor.spot";   // where a person dragged the resting cursor: {ax: "l"|"r", x, ay: "t"|"b", y}
  const SLOP_MOUSE = 5, SLOP_TOUCH = 10;   // a press that moves less than this is a tap, not a drag
  const LEDGER_BODY = ".mantis-ledger.mantis-float .mantis-ledger-body";   // the open ledger (agent.js), a bubble at rest keeps clear
  const motionQuery = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const reduced = () => !!(motionQuery && motionQuery.matches);

  const listeners = { tap: [], aim: [], arrive: [], place: [], moved: [] };
  function on(type, fn) {
    if (listeners[type] && typeof fn === "function") listeners[type].push(fn);
    return api;
  }
  function emit(type, detail) {
    (listeners[type] || []).slice().forEach((fn) => { try { fn(detail); } catch (e) { console.error(e); } });
  }

  let layer = null, cursor = null, nameEl = null, bubble = null;
  let label = LABEL;
  /* The arrow's tip. Viewport pixels while docked (the element is position: fixed then), document pixels otherwise. */
  let pos = { x: 0, y: 0 };
  let docked = false, placed = false, shown = false, isBusy = false, fixedAt = false;   // fixedAt: pos is a resting place, in window pixels
  let custom = loadSpot(), drag = null, justDragged = false;
  let anim = 0, endFlight = null, backstop = 0, moveSeq = 0, arcFlip = 1, at = null;   // at: the control the cursor points at
  let holdTimer = 0, bubbleTimer = 0, waveTimer = 0, pendingSay = null, saying = "", bubbleWatch = null;

  const vw = () => document.documentElement.clientWidth || window.innerWidth;
  const vh = () => document.documentElement.clientHeight || window.innerHeight;
  /* An on-screen keyboard shrinks the visual viewport but not the layout viewport that position: fixed uses, so the
     resting place (and the input above it) would sit under the keys. */
  function keyboard() {
    const v = window.visualViewport;
    if (!v || Math.abs(v.scale - 1) > 0.01) return 0;
    return Math.max(0, Math.round(window.innerHeight - v.height - v.offsetTop));
  }

  function ensure() {
    if (cursor) return cursor;
    layer = document.createElement("div");
    layer.id = "mantisLayer";
    /* on <html>, not <body>: an ancestor with a transform or a filter would re-anchor everything in here */
    document.documentElement.appendChild(layer);
    cursor = document.createElement("div");
    cursor.className = "mantis-cursor";
    cursor.style.opacity = "0";
    cursor.hidden = true;
    cursor.setAttribute("role", "button");
    cursor.setAttribute("aria-label", "Talk to " + NAME);
    cursor.setAttribute("aria-expanded", "false");
    cursor.tabIndex = -1;
    cursor.title = "Tap to talk to " + NAME + " (or press /). Drag to move it; double-click to put it back in the corner.";
    cursor.innerHTML =
      '<i class="mantis-hit"></i>' +
      '<svg width="20" height="22" viewBox="0 0 20 22" aria-hidden="true"><path d="' + ARROW + '"/></svg>' +
      '<span class="mantis-flag"><span class="mantis-name"></span>' +
      '<i class="mantis-dots" aria-hidden="true"><b></b><b></b><b></b></i></span>';
    nameEl = cursor.querySelector(".mantis-name");
    nameEl.textContent = label;
    const tap = (e) => {
      e.stopPropagation();
      if (!cursor.classList.contains("mantis-int")) return;
      /* the click that ends a drag is not a tap, and neither is the second click of a double-click (that one puts the
         cursor back in its corner, and the input stays as the first click left it) */
      if (justDragged || (e.type === "click" && e.detail > 1)) return;
      wave();                    // answer in the same frame as the tap, before anything slower happens
      wake();
      emit("tap", {});
    };
    cursor.addEventListener("click", tap);
    cursor.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (cursor.classList.contains("mantis-int") && custom) resetSpot();
    });
    cursor.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); tap(e); }
    });
    /* Dragging the resting cursor moves its resting place. Pointer events cover a mouse, a pen and a finger; the
       cursor takes the pointer for the whole press, so a fast drag cannot slip off it. */
    cursor.addEventListener("pointerdown", (e) => {
      if (!cursor.classList.contains("mantis-int") || !docked || anim || (e.pointerType === "mouse" && e.button !== 0)) return;
      drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, px: pos.x, py: pos.y, on: false,
               slop: e.pointerType === "mouse" ? SLOP_MOUSE : SLOP_TOUCH };
      try { cursor.setPointerCapture(e.pointerId); } catch (err) { /* the pointer is already gone */ }
    });
    cursor.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
      if (!drag.on) {
        if (Math.sqrt(dx * dx + dy * dy) < drag.slop) return;
        drag.on = true;
        cursor.classList.add("mantis-drag");
        if (cursor.getAnimations) cursor.getAnimations().forEach((a) => { try { a.cancel(); } catch (err) { /* over */ } });
        killBubble();
      }
      e.preventDefault();
      pos = clampSpot({ x: drag.px + dx, y: drag.py + dy });
      apply();
      publish();
    });
    const endDrag = (e) => {
      if (!drag || (e && e.pointerId !== drag.id)) return;
      const was = drag;
      drag = null;
      try { cursor.releasePointerCapture(was.id); } catch (err) { /* released already */ }
      if (!was.on) return;
      cursor.classList.remove("mantis-drag");
      justDragged = true;                            // the click that follows this pointerup is not a tap
      setTimeout(() => { justDragged = false; }, 80);
      /* let go close to the corner it came from: that is the corner again, not a place a few pixels off it */
      const home = clampSpot(defaultSpot());
      saveSpot(Math.abs(pos.x - home.x) + Math.abs(pos.y - home.y) < 36 ? null : anchorOf(pos));
      place(true);
      emit("moved", { custom: !!custom });
    };
    cursor.addEventListener("pointerup", endDrag);
    cursor.addEventListener("pointercancel", endDrag);
    cursor.addEventListener("lostpointercapture", endDrag);
    cursor.addEventListener("mouseenter", () => {
      cursor.classList.add("mantis-hot");
      if (cursor.classList.contains("mantis-int") && !reduced()) {   // the three breaths are long over: breathe again
        cursor.classList.remove("mantis-breathe");
        void cursor.offsetWidth;
        cursor.classList.add("mantis-breathe");
      }
    });
    cursor.addEventListener("mouseleave", () => cursor.classList.remove("mantis-hot"));
    layer.appendChild(cursor);
    return cursor;
  }

  /* It takes taps only while it rests. The moment it flies it goes ghost, so a click aimed at a control can never
     land on the cursor instead. */
  function setInteractive(yes) {
    if (!cursor) return;
    cursor.classList.toggle("mantis-int", !!yes);
    cursor.classList.toggle("mantis-breathe", !!yes && !reduced());
    cursor.tabIndex = yes ? 0 : -1;
  }
  /* Fully visible once shown. It used to fade a little at rest, but the name tag is the only way in to the input, and
     faded its white-on-green words fell below a readable contrast. */
  function wake() {
    if (!cursor) return;
    cursor.style.opacity = "1";
  }
  function wave() {
    if (!cursor || reduced()) return;
    cursor.classList.remove("mantis-wave");
    void cursor.offsetWidth;                         // restart the animation
    cursor.classList.add("mantis-wave");
    clearTimeout(waveTimer);
    waveTimer = setTimeout(() => cursor && cursor.classList.remove("mantis-wave"), 1000);
  }
  function apply() { cursor.style.transform = "translate(" + pos.x + "px," + pos.y + "px)"; }
  function flagWidth() {
    const f = cursor && cursor.querySelector(".mantis-flag");
    return (f && f.offsetWidth) || 84;
  }
  /* keep the name tag inside the window: hanging right by default, flipped left near the right edge */
  function orientFlag() {
    if (!cursor) return;
    cursor.classList.toggle("mantis-flip", !docked && pos.x + 13 + flagWidth() > window.scrollX + vw() - 10);
  }
  /* Something else of this page's may already sit in the bottom right corner: on a narrow window the connection chip
     of link.js does. Then everything of ours along the bottom edge (the ledger's button, the input on a phone) rests
     above it (mantis.css reads --mantis-lift). */
  let lifted = -1;
  function lift() {
    let up = 0;
    const h = vh(), w = vw();
    const els = document.querySelectorAll("#mantisLinkChip, [data-mantis-corner]");
    for (let i = 0; i < els.length; i++) {
      const r = els[i].getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.bottom > h - 70 && r.top > h - 130 && r.right > w - 160) up = Math.max(up, Math.round(h - r.top + 4));
    }
    if (up !== lifted) { lifted = up; document.documentElement.style.setProperty("--mantis-lift", up + "px"); }
    return up;
  }
  /* The resting place, in viewport pixels. By default the top right corner, in the band above the page's title: the
     arrow's tip DOCK_Y px from the top and its name tag ending just left of the badges and the connection chip when
     they sit in that corner (the chip moves to the bottom edge on a narrow window), so the three read as one row and
     none covers another. Where a person dragged it, there instead, measured from the nearest edges so that it stays
     in the same corner of a window that changes size. Either way the whole cursor stays inside the window, and above
     an on-screen keyboard. */
  function extent() {                               // the cursor's box around its tip: the arrow, and the name tag right of it
    const f = cursor && cursor.querySelector(".mantis-flag");
    return { l: 4, t: 2, r: 13 + flagWidth(), b: 17 + ((f && f.offsetHeight) || 20) };
  }
  function clampSpot(p) {
    const e = extent(), m = 4, w = vw(), h = vh() - keyboard();
    return { x: Math.round(Math.max(m + e.l, Math.min(p.x, w - m - e.r))), y: Math.round(Math.max(m + e.t, Math.min(p.y, h - m - e.b))) };
  }
  function cornerLeft() {
    const w = vw();
    let left = w - EDGE;
    document.querySelectorAll(CORNER).forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.top < 50 && r.bottom < 80 && r.left > w / 3) left = Math.min(left, r.left - GAP);
    });
    return left;
  }
  function defaultSpot() { return { x: cornerLeft() - extent().r, y: DOCK_Y }; }
  function loadSpot() {
    try {
      const s = JSON.parse(window.localStorage.getItem(SPOT_KEY) || "null");
      return s && (s.ax === "l" || s.ax === "r") && (s.ay === "t" || s.ay === "b") && isFinite(s.x) && isFinite(s.y) ? s : null;
    } catch (e) { return null; }
  }
  function saveSpot(s) {
    custom = s;
    try { if (s) window.localStorage.setItem(SPOT_KEY, JSON.stringify(s)); else window.localStorage.removeItem(SPOT_KEY); }
    catch (e) { /* storage blocked: kept until the page reloads */ }
  }
  function anchorOf(p) {                            // a place in the window as distances from its nearest edges
    const w = vw(), h = vh() - keyboard();
    return { ax: p.x > w / 2 ? "r" : "l", x: Math.round(p.x > w / 2 ? w - p.x : p.x),
             ay: p.y > h / 2 ? "b" : "t", y: Math.round(p.y > h / 2 ? h - p.y : p.y) };
  }
  function dockSpot() {
    ensure();
    if (!custom) return clampSpot(defaultSpot());
    const h = vh() - keyboard();
    return clampSpot({ x: custom.ax === "r" ? vw() - custom.x : custom.x, y: custom.ay === "b" ? h - custom.y : custom.y });
  }
  /* Back to the top right corner; a resting cursor glides there. */
  function resetSpot() {
    saveSpot(null);
    if (cursor && docked && !anim) place(true);
    emit("moved", { custom: false });
    return api;
  }
  function docPos() {
    return docked ? { x: pos.x + window.scrollX, y: pos.y + window.scrollY } : { x: pos.x, y: pos.y };
  }
  function viewPos() {
    return docked ? { x: pos.x, y: pos.y } : { x: pos.x - window.scrollX, y: pos.y - window.scrollY };
  }
  function undock() {
    pos = docPos();
    docked = false;
    fixedAt = false;
    cursor.classList.remove("mantis-docked");
    apply();
  }

  /* One flight, in document pixels. aim() is read on every frame, because some targets move while the cursor is on
     its way: the resting place travels with the window as the page scrolls.

     A cursor that jumps reads as a glitch and one that slides down a straight line at a constant speed reads as a
     machine. A hand pivots, so the path bows to one side of the straight line and the speed eases in and out; the
     time follows the distance. */
  function fly(aim, ms, done) {
    ensure();
    if (endFlight) endFlight(false);                 // a flight already under way ends where it is
    at = null;
    wake();
    setInteractive(false);
    cursor.classList.remove("mantis-enter");         // a flight in the first second: the glide in must not offset it
    killBubble();                                    // a bubble belongs to where the cursor was
    if (docked) undock();
    let to = aim();
    let fx = pos.x, fy = pos.y;
    /* a first appearance that is not at the resting place (show() handles that one): from just off the top right edge */
    if (!placed) { fx = window.scrollX + vw() + 48; fy = window.scrollY - 56; placed = true; }
    const dx = to.x - fx, dy = to.y - fy, dist = Math.sqrt(dx * dx + dy * dy) || 1;
    if (ms == null) ms = Math.min(2100, Math.max(560, 380 + dist * 0.85));
    if (reduced()) ms = 0;
    arcFlip = -arcFlip;                              // alternate the bow so repeats do not trace one groove
    const bow = Math.min(110, dist * 0.16) * arcFlip;
    const cx = (fx + to.x) / 2 + (-dy / dist) * bow; // control point, to one side of the straight line
    const cy = (fy + to.y) / 2 + (dx / dist) * bow;
    const t0 = performance.now();
    let over = false;
    cursor.style.willChange = "transform";           // only while it travels
    const end = (arrived) => {
      if (over) return;
      over = true;
      cancelAnimationFrame(anim);
      clearTimeout(backstop);
      anim = 0;
      endFlight = null;
      cursor.style.willChange = "auto";
      if (arrived) { to = aim(); pos.x = to.x; pos.y = to.y; apply(); }
      orientFlag();
      if (done) done(arrived);
      if (pendingSay && !anim) { const p = pendingSay; pendingSay = null; say(p[0], p[1]); }
    };
    const step = () => {
      if (over) return;
      const u = ms <= 0 ? 1 : Math.min(1, (performance.now() - t0) / ms);
      const e = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;   // ease in and out (cubic)
      const k = 1 - e;
      to = aim();
      pos.x = k * k * fx + 2 * k * e * cx + e * e * to.x;
      pos.y = k * k * fy + 2 * k * e * cy + e * e * to.y;
      apply();
      if (u < 1) anim = requestAnimationFrame(step); else end(true);
    };
    endFlight = end;
    anim = -1;                                       // "in flight", even before the first frame is asked for
    backstop = setTimeout(() => end(true), ms + 400);   // a hidden tab gets no animation frames: land anyway
    step();
  }

  function docRect(el) {
    const r = el.getBoundingClientRect();
    return { left: r.left + window.scrollX, top: r.top + window.scrollY, width: r.width, height: r.height,
             cx: r.left + window.scrollX + r.width / 2, cy: r.top + window.scrollY + r.height / 2 };
  }
  /* the element itself, or the nearest thing around it that has a box (a control inside a closed panel has none) */
  function boxOf(el) {
    for (let e = el; e && e.nodeType === 1 && e !== document.documentElement; e = e.parentElement) {
      const r = e.getBoundingClientRect();
      if (e.getClientRects().length && r.width > 0 && r.height > 0) return e;
    }
    return null;
  }
  /* just inside the control: off its centre, so the arrow does not hide the thing it points at */
  function pointIn(el) {
    const r = docRect(el);
    return { x: r.cx + Math.min(30, r.width / 4), y: r.cy + Math.min(18, r.height / 4) };
  }
  /* The lowest a control spanning left..right may reach in the window and still be seen. Along the bottom edge sit
     things of ours that stay put while the page scrolls: the ledger's button and the connection chip on a narrow
     window. A control under one of them is not on screen: the person could not see it change. (The resting cursor is
     at the top: TOP below keeps controls clear of it.) */
  function floorFor(left, right) {
    const h = vh(), boxes = [];
    lift();
    document.querySelectorAll(".mantis-ledger.mantis-float .mantis-ledger-head, #mantisLinkChip, [data-mantis-corner]").forEach((e) => {
      const r = e.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.top > h / 2) boxes.push(r);
    });
    let y = h - 60;
    boxes.forEach((b) => { if (b.left < right && b.right > left) y = Math.min(y, b.top - 8); });
    return y;
  }
  /* Scroll the control into view if it is not comfortably on screen; resolves once the page has stopped moving. A
     control higher than TOP would lie under the resting cursor's name tag, or right against the window's edge. */
  const TOP = DOCK_Y + 54;
  function intoView(el) {
    const r = el.getBoundingClientRect();
    const w = vw(), low = floorFor(r.left, r.right);
    const off = r.height < low - TOP ? (r.top < TOP || r.bottom > low)
                                     : (r.top + r.height / 2 < TOP || r.top + r.height / 2 > low);
    if (!off && r.right > 0 && r.left < w) return Promise.resolve();
    el.scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "center", inline: "nearest" });
    return new Promise((resolve) => {
      let last = el.getBoundingClientRect(), still = 0, n = 0;
      const tick = () => {
        const now = el.getBoundingClientRect();
        still = Math.abs(now.top - last.top) < 0.5 && Math.abs(now.left - last.left) < 0.5 ? still + 1 : 0;
        last = now;
        if (still >= 2 || ++n > 40) resolve(); else setTimeout(tick, 50);
      };
      setTimeout(tick, 90);
    });
  }
  function pulse(x, y, size) {
    size = size || 46;
    const ring = document.createElement("div");
    ring.className = "mantis-ring";
    ring.style.cssText = "left:" + (x - size / 2) + "px;top:" + (y - size / 2) + "px;width:" + size + "px;height:" + size + "px";
    layer.appendChild(ring);
    setTimeout(() => ring.remove(), 2100);
  }

  /* ---------------- the public moves ---------------- */

  function show(newLabel) {
    ensure();
    if (newLabel != null && String(newLabel).trim()) {
      label = String(newLabel).trim().slice(0, 40);
      nameEl.textContent = label;
      orientFlag();
    }
    cursor.hidden = false;
    shown = true;
    if (!placed) { placed = true; dock({ instant: true }); enter(); }   // at rest at once, and a short glide to show it
    else { wake(); if (docked && !anim) relayout(); }   // with whatever else changed in the corner this frame: one move, not two
    return api;
  }
  /* Once per page load, a sign of life: the cursor glides in from just off the window's top right edge to its resting
     place and stops (0.8 s). It is already at rest underneath, so it takes a tap at once and nothing waits for it. A
     CSS animation of the translate property (mantis.css), which runs smoothly even while the page is busy loading its
     models. Not at all with reduced motion. */
  function enter() {
    if (!cursor || reduced()) return;
    cursor.classList.add("mantis-enter");
    const off = () => { if (cursor) cursor.classList.remove("mantis-enter"); };
    cursor.addEventListener("animationend", (e) => { if (e.animationName === "mantis-enter") off(); }, { once: true });
    setTimeout(off, 1500);                           // no animation events in a hidden tab
  }
  function hide() {
    if (!cursor) return api;
    moveSeq++;
    if (endFlight) endFlight(false);
    killBubble();
    clearTimeout(holdTimer);
    cursor.hidden = true;
    shown = false;
    return api;
  }

  function moveTo(target, opts) {
    opts = opts || {};
    const isEl = !!(target && target.nodeType === 1);
    const el = isEl ? boxOf(target) : null;
    if (isEl ? !el : !(target && isFinite(target.x) && isFinite(target.y))) return Promise.resolve(false);
    show();
    const seq = ++moveSeq;
    clearTimeout(holdTimer);
    return (el ? intoView(el) : Promise.resolve()).then(() => new Promise((resolve) => {
      if (seq !== moveSeq) { resolve(false); return; }           // a newer move took over while the page scrolled
      if (el) emit("aim", { target: target, rect: el.getBoundingClientRect() });
      const aim = el ? () => pointIn(el) : () => ({ x: +target.x, y: +target.y });
      fly(aim, opts.ms, (arrived) => {
        if (arrived) {
          at = el;
          if (el) { const r = docRect(el); pulse(r.cx, r.cy, Math.min(90, Math.max(40, r.width / 3))); }
          else if (opts.ring) pulse(pos.x, pos.y);
          /* the note lands when the cursor arrives: a bubble placed mid flight would be set against a stale cursor */
          if (opts.note) say(String(opts.note));
          emit("arrive", { x: pos.x, y: pos.y, target: isEl ? target : null, docked: false });
          holdTimer = setTimeout(() => { if (shown && !docked && !anim) dock(); }, HOLD_MS);
        }
        resolve(arrived);
      });
    }));
  }

  /* Sit exactly on the resting place (after a resize, a new label, a change in the corner). A cursor that was resting
     already glides there (glide: a short animation of the transform, none with reduced motion or while dragged). */
  function place(glide) {
    let from = fixedAt && !drag ? { x: pos.x, y: pos.y } : null;
    const gliding = cursor.getAnimations ? cursor.getAnimations().filter((a) => a.id === "mantis-glide") : [];
    if (from && gliding.length) {                    // already on its way somewhere: from where it is now, not where it was going
      const r = cursor.getBoundingClientRect();
      from = { x: r.left, y: r.top };
      gliding.forEach((a) => { try { a.cancel(); } catch (e) { /* over */ } });
    }
    watchCorner();
    pos = dockSpot();
    apply();
    fixedAt = true;
    const d = from ? Math.abs(from.x - pos.x) + Math.abs(from.y - pos.y) : 0;
    if (from && d > 1 && glide !== false && !reduced() && cursor.animate && !cursor.classList.contains("mantis-enter")) {
      try {
        cursor.animate([{ transform: "translate(" + from.x + "px," + from.y + "px)" }, { transform: "translate(" + pos.x + "px," + pos.y + "px)" }],
                       { duration: Math.min(450, 220 + d * 0.4), easing: "cubic-bezier(.3,.7,.3,1)", id: "mantis-glide" });
      } catch (e) { /* no animation: it is there already */ }
    }
    lift();
    publish();
  }
  /* where the resting cursor is, for the input that opens beside it (chat.js) */
  function publish() {
    const root = document.documentElement.style;
    root.setProperty("--mantis-dock-x", Math.round(pos.x) + "px");
    root.setProperty("--mantis-dock-y", Math.round(pos.y) + "px");
    emit("place", { x: pos.x, y: pos.y, custom: !!custom, dragging: !!(drag && drag.on) });
  }
  /* The corner's badges and chip change width (connected, a model's name, frames being sent): the resting place moves
     with them. Measured a frame later, once whatever moved them has laid itself out. */
  let cornerWatch = null, relayoutQueued = false;
  const watched = new WeakSet();
  function watchCorner() {
    if (!window.ResizeObserver) return;
    if (!cornerWatch) cornerWatch = new ResizeObserver(() => relayout());
    document.querySelectorAll(CORNER).forEach((el) => { if (!watched.has(el)) { watched.add(el); cornerWatch.observe(el); } });
  }
  function relayout() {
    if (relayoutQueued) return api;
    relayoutQueued = true;
    const run = () => { if (!relayoutQueued) return; relayoutQueued = false; settle(); };
    requestAnimationFrame(run);
    setTimeout(run, 120);                            // no animation frames in a hidden tab
    return api;
  }
  function dock(opts) {
    ensure();
    cursor.hidden = false;
    shown = true;
    moveSeq++;
    clearTimeout(holdTimer);
    return new Promise((resolve) => {
      if (docked && !anim) { place(); setInteractive(true); wake(); resolve(true); return; }
      const aim = () => { const s = dockSpot(); return { x: s.x + window.scrollX, y: s.y + window.scrollY }; };
      fly(aim, opts && opts.instant ? 0 : null, (arrived) => {
        if (arrived) {
          docked = true;
          cursor.classList.add("mantis-docked");
          cursor.classList.remove("mantis-flip");
          place();
          setInteractive(true);
          wake();
          emit("arrive", { x: pos.x + window.scrollX, y: pos.y + window.scrollY, target: null, docked: true });
        }
        resolve(arrived);
      });
    });
  }

  /* ---------------- the speech bubble ---------------- */

  function killBubble() {
    clearTimeout(bubbleTimer);
    pendingSay = null;
    if (bubbleWatch) { bubbleWatch.disconnect(); bubbleWatch = null; }
    if (!bubble) return;
    const b = bubble;
    bubble = null;
    b.classList.remove("mantis-on");
    setTimeout(() => b.remove(), 300);
    wake();
  }
  /* Shrink the box to the words that are in it. width: max-content sizes to the unwrapped text and max-width then
     clamps it, so a long bubble is exactly as wide as the cap wherever its lines happen to end; this pulls the right
     wall in to meet the longest line. */
  function tighten(b) {
    const cs = getComputedStyle(b);
    const padL = parseFloat(cs.paddingLeft) || 0, padR = parseFloat(cs.paddingRight) || 0;
    const left = b.getBoundingClientRect().left + padL;
    const range = document.createRange();
    const walk = document.createTreeWalker(b, NodeFilter.SHOW_TEXT, null);
    let need = 0, n;
    while ((n = walk.nextNode())) {
      if (!n.nodeValue.trim()) continue;
      if (n.parentElement && n.parentElement.closest(".mantis-x")) continue;   // the close button hangs outside the box
      range.selectNodeContents(n);
      const rs = range.getClientRects();
      for (let i = 0; i < rs.length; i++) need = Math.max(need, rs[i].right - left);
    }
    const lines = b.querySelectorAll(".mantis-line");
    for (let j = 0; j < lines.length; j++) need = Math.max(need, Math.min(lines[j].scrollWidth, 400));
    if (need > 0) b.style.width = Math.ceil(need + padL + padR + 2) + "px";
  }
  /* Above the speaker with the tail pointing down at it, as in a comic strip. Only an edge of the window overrules
     that, and then in order of least surprise: below, then to a side. All in viewport pixels. A place that would lie
     over one of the boxes in avoid (the input, when it is open away from the resting cursor, or the open ledger) is
     passed over, unless every place within the edges is: then the one that covers least of them. */
  function placeBubble(box, bw, bh, avoid) {
    const M = 16, GAP = 13;
    const vt = M, vb = vh() - keyboard() - M, vl = M, vr = vw() - M;
    const clampX = (x) => Math.max(vl, Math.min(x, vr - bw - 12));   // the close button hangs 9px outside the corner
    const clampY = (y) => Math.max(vt, Math.min(y, vb - bh));
    const over = (x, y) => (avoid || []).reduce((n, a) =>
      n + Math.max(0, Math.min(x + bw, a.r) - Math.max(x, a.l)) * Math.max(0, Math.min(y + bh, a.b) - Math.max(y, a.t)), 0);
    const mid = box.l + 6 - bw / 2;
    const cands = [
      { side: "above", x: mid, y: box.t - GAP - bh, fits: box.t - GAP - bh >= vt },
      { side: "below", x: mid, y: box.b + GAP, fits: box.b + GAP + bh <= vb },
      { side: "right", x: box.r + GAP, y: box.t - 8, fits: box.r + GAP + bw <= vr },
      { side: "left", x: box.l - GAP - bw, y: box.t - 8, fits: box.l - GAP - bw >= vl },
    ];
    /* the first place that fits and is clear; if every one that fits lies over something, the one that covers least */
    let pick = null, least = Infinity;
    for (let i = 0; i < cands.length && least > 0; i++) {
      if (!cands[i].fits) continue;
      const n = over(clampX(cands[i].x), clampY(cands[i].y));
      if (n < least) { least = n; pick = cands[i]; }
    }
    if (!pick) pick = cands[0];                      // nothing fits (a tiny window): above, clamped
    pick.x = clampX(pick.x);
    pick.y = clampY(pick.y);
    if ((pick.side === "left" || pick.side === "right") &&
        pick.x < box.r && pick.x + bw > box.l && pick.y < box.b && pick.y + bh > box.t)
      pick.y = clampY(box.b + GAP);
    return pick;
  }

  /* Put the bubble where it belongs for where the cursor is now. */
  function seatBubble(b) {
    const tip = viewPos(), fw = flagWidth(), flipped = cursor.classList.contains("mantis-flip");
    let box = { l: flipped ? tip.x - 9 - fw : tip.x, t: tip.y, r: flipped ? tip.x + 20 : tip.x + 13 + fw, b: tip.y + 38 };
    let joined = false;
    const avoid = [];
    /* out on the page: around the control it points at too, so the words do not hide the control they are about */
    const r0 = !docked && at && at.isConnected ? at.getBoundingClientRect() : null;
    if (r0 && r0.width > 0 && r0.height > 0 && r0.height < 160 && r0.width < 520)
      box = { l: Math.min(box.l, r0.left), t: Math.min(box.t, r0.top), r: Math.max(box.r, r0.right), b: Math.max(box.b, r0.bottom) };
    if (docked) {
      /* At rest the input may be open right under the cursor: speak from beside the pair, not over the input. On a
         phone the input opens at the bottom of the window instead, far from the cursor: there it is only kept clear. */
      document.querySelectorAll("[data-mantis-avoid]").forEach((el) => {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return;
        if (r.top > box.b + 60) { avoid.push({ l: r.left - 6, t: r.top - 6, r: r.right + 6, b: r.bottom + 6 }); return; }
        box = { l: Math.min(box.l, r.left), t: Math.min(box.t, r.top), r: Math.max(box.r, r.right), b: Math.max(box.b, r.bottom) };
        joined = true;
      });
      /* the open ledger rises from the bottom left corner into the same left column: only kept clear */
      document.querySelectorAll(LEDGER_BODY).forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.width && r.height) avoid.push({ l: r.left - 6, t: r.top - 6, r: r.right + 6, b: r.bottom + 6 });
      });
    }
    const bw = b.offsetWidth, bh = b.offsetHeight;
    const p = placeBubble(box, bw, bh, avoid);
    b.classList.remove("mantis-above", "mantis-below", "mantis-left", "mantis-right");
    b.classList.toggle("mantis-fixed", docked);
    b.style.left = (docked ? p.x : p.x + window.scrollX) + "px";
    b.style.top = (docked ? p.y : p.y + window.scrollY) + "px";
    b.classList.add("mantis-" + p.side);
    b.classList.toggle("mantis-notail", joined);
    b.style.setProperty("--tx", Math.max(14, Math.min(tip.x + 4 - p.x, bw - 26)) + "px");
    b.style.setProperty("--ty", Math.max(14, Math.min(tip.y + 6 - p.y, bh - 26)) + "px");
  }

  /* say(text) is the contract. The second argument is optional: {tone: "error"} tints the bubble and {tone:
     "thinking"} mutes it, {lines: [{text, tone}]} adds short lines under the text (the agent lists refusals there, in
     red, and notes in grey), {hold: true} keeps it up until something else is said or hush() is called. */
  function say(text, opts) {
    opts = opts || {};
    text = String(text == null ? "" : text).trim();
    const extra = Array.isArray(opts.lines) ? opts.lines.filter((l) => l && l.text) : [];
    if (!text && !extra.length) return api;
    show();
    if (anim) { pendingSay = [text, opts]; return api; }         // speak on landing, not in mid air
    if (text.length > 400) text = text.slice(0, 399) + "\u2026";
    clearTimeout(bubbleTimer);
    if (bubbleWatch) { bubbleWatch.disconnect(); bubbleWatch = null; }
    if (bubble) { bubble.remove(); bubble = null; }
    const b = (bubble = document.createElement("div"));
    b.className = "mantis-bubble" + (opts.tone === "error" ? " mantis-error" : opts.tone === "thinking" ? " mantis-thinking" : "");
    b.setAttribute("role", "status");
    const who = document.createElement("div");
    who.className = "mantis-who";
    who.appendChild(document.createElement("i"));
    who.appendChild(document.createTextNode(label.split(" \u00b7 ")[0] || NAME));   // "Mantis", or whoever is driving
    b.appendChild(who);
    const x = document.createElement("span");
    x.className = "mantis-x";
    x.textContent = "\u00d7";
    x.title = "Close";
    x.addEventListener("click", (e) => { e.stopPropagation(); killBubble(); });
    b.appendChild(x);
    if (text) b.appendChild(document.createTextNode(text));
    let length = text.length;
    saying = text;
    extra.slice(0, 6).forEach((l) => {
      const line = document.createElement("span");
      line.className = "mantis-line" + (l.tone === "refused" || l.tone === "error" || l.tone === "note" ? " mantis-" + l.tone : "");
      line.textContent = String(l.text).slice(0, 240);
      length += line.textContent.length;
      saying += (saying ? "\n" : "") + line.textContent;
      b.appendChild(line);
    });
    layer.appendChild(b);
    tighten(b);
    seatBubble(b);
    /* the input at the resting cursor grows as its list fills, and the ledger may open below it: keep the bubble clear */
    if (docked && window.ResizeObserver) {
      const avoid = document.querySelectorAll("[data-mantis-avoid], " + LEDGER_BODY);
      if (avoid.length) {
        bubbleWatch = new ResizeObserver(() => { if (bubble === b && docked && !anim) seatBubble(b); });
        avoid.forEach((el) => bubbleWatch.observe(el));
      }
    }
    requestAnimationFrame(() => { if (bubble === b) b.classList.add("mantis-on"); });
    setTimeout(() => { if (bubble === b) b.classList.add("mantis-on"); }, 60);   // no animation frames in a hidden tab
    wake();
    if (!opts.hold) bubbleTimer = setTimeout(killBubble, Math.min(16000, 4600 + length * 60));   // reading time
    return api;
  }

  function busy(yes) {
    ensure();
    isBusy = !!yes;
    cursor.classList.toggle("mantis-busy", isBusy);
    wake();
    return api;
  }
  function awake(yes) {
    if (cursor) wake();
    return api;
  }
  function state() {
    const d = cursor ? docPos() : { x: 0, y: 0 };
    return { shown: shown, docked: docked, flying: !!anim, busy: isBusy, x: d.x, y: d.y, label: label,
             interactive: !!(cursor && cursor.classList.contains("mantis-int")),
             saying: bubble ? saying : "", moved: !!custom, dragging: !!(drag && drag.on) };
  }

  /* The window changed size, a keyboard came up, or a web font arrived and the name tag grew: stay on the spot. */
  function settle() {
    const v = window.visualViewport, root = document.documentElement.style;
    root.setProperty("--mantis-kb", keyboard() + "px");
    root.setProperty("--mantis-vh", Math.round(v && Math.abs(v.scale - 1) <= 0.01 ? v.height : vh()) + "px");
    lift();
    watchCorner();
    if (drag && drag.on) return;                     // a person is moving it: it goes where the pointer goes
    if (cursor && docked && !anim) place();
    else orientFlag();
  }
  window.addEventListener("resize", settle);
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", settle);
    window.visualViewport.addEventListener("scroll", settle);
  }
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(settle, () => {});
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && bubble) killBubble(); });

  const api = {
    show: show, hide: hide, moveTo: moveTo, say: say, dock: dock, hush: function () { killBubble(); return api; },
    busy: busy, awake: awake, state: state, dockSpot: dockSpot, resetSpot: resetSpot, relayout: relayout, on: on,
    get el() { return ensure(); },
  };
  Mantis.cursor = api;
})();
