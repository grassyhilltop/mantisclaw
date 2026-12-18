/* MantisClaw remote detector: the same camera frames, sent to the connected server's GPU (/mantis/detect), and its
   boxes drawn over the video beside Fast Eyes' own.

   Mantis.remote.set(on)      start or stop sending frames
   Mantis.remote.stats()      {fps, round_trip_ms, infer_ms, sent, model, backend, ...}

   Off until a person switches it on in the agent panel ("Detect on the GPU server"). While on, camera frames go to the
   server as JPEGs about 640 pixels wide, up to IN_FLIGHT at once and at least MIN_GAP_MS apart, none while the tab is
   hidden. Measured through a Cloudflare tunnel to a Colab T4, the round trip is about 170 ms and the GPU's share 9 ms,
   so one frame at a time gives 5.6 frames a second and three in flight 15.8, at the same delay
   (results/colab_t4/detect_tunnel.json). An answer that comes back after a newer frame's is counted but not drawn. The server's boxes are drawn on a canvas of this script's own, on top of the page's
   video: dashed, in one colour, labelled "GPU", so they can be told from the page's own boxes at a glance. The server
   runs only that one detector (YOLO); this tab's own models (body, objects, depth, hands) keep running here as before,
   and the page shows their results, not the server's. The numbers show under the page's own timing tiles, all in
   milliseconds so like is compared with like: the server's inference, the round trip, the time between two results
   from the server, and the time between two frames in this tab (each with its frames a second in small print). While
   the server's detector is still loading (it answers 503) the tag says so and the frame is offered again every 2.5 s. */
(function () {
  'use strict';
  const Mantis = window.Mantis = window.Mantis || {};
  const $ = id => document.getElementById(id);
  const page = (read, fallback) => { try { const v = read(); return v === undefined ? fallback : v; } catch (e) { return fallback; } };
  const SEND_W = 640, JPEG_Q = 0.72, MIN_GAP_MS = 40, KEEP = 30, STALE_MS = 1500, MAX_FAILS = 5, IN_FLIGHT = 3;
  const COLOR = '#00E5FF', INK = '#04222A';
  // the 17 body joints of the pose models (nose, eyes, ears, shoulders, elbows, wrists, hips, knees, ankles)
  const BONES = [[5, 7], [7, 9], [6, 8], [8, 10], [5, 6], [5, 11], [6, 12], [11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [0, 1], [0, 2], [1, 3], [2, 4]];

  const NO_DETECTOR = 'This server has no detector. Start it with --detector yolo26n.pt';
  const LOADING = 'The detector is still loading on the server. Waiting for it.', RETRY_MS = 2500;
  let on = false, gen = 0, fails = 0, note = '', loading = false, server = '';   // server: where frames go while on
  let sent = 0, got = 0, model = '', backend = '', last = null;
  const trips = [], infers = [], servers = [], encodes = [], stamps = [];
  const med = a => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
  const push = (a, v) => { if (typeof v === 'number' && isFinite(v)) { a.push(v); if (a.length > KEEP) a.shift(); } };
  const r1 = v => (v == null ? null : Math.round(v * 10) / 10);
  function rate() { return stamps.length > 2 ? (stamps.length - 1) * 1000 / (stamps[stamps.length - 1] - stamps[0]) : null; }
  function stats() {
    const seen = {};
    if (on && last && performance.now() - last.at < STALE_MS) for (const d of last.detections) seen[d.label] = (seen[d.label] || 0) + 1;
    return { on, fps: r1(on ? rate() : null), round_trip_ms: r1(med(trips)), infer_ms: r1(med(infers)), sent, model, backend,
             received: got, server_ms: r1(med(servers)), encode_ms: r1(med(encodes)), seen, note, loading: on && loading };
  }

  /* ---- frames out ---- */
  const grab = document.createElement('canvas');
  const source = () => page(() => (active === 'yt' ? yt.video : video), null);
  function jpeg(v) {
    const W = Math.min(SEND_W, v.videoWidth), H = Math.max(1, Math.round(v.videoHeight * W / v.videoWidth));
    if (grab.width !== W || grab.height !== H) { grab.width = W; grab.height = H; }
    grab.getContext('2d').drawImage(v, 0, 0, W, H);                    // the camera's own frame, never mirrored
    return new Promise(res => grab.toBlob(res, 'image/jpeg', JPEG_Q));
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let nextAt = 0, shownAt = 0;
  async function slot() {                                                // the lanes take turns, MIN_GAP_MS apart
    const now = performance.now(), at = Math.max(now, nextAt);
    nextAt = at + MIN_GAP_MS;
    if (at > now) await sleep(at - now);
  }
  /* One lane: pack a frame, send it, draw the answer, again. IN_FLIGHT lanes run side by side; while the server's
     detector is still loading only lane 0 asks, once every RETRY_MS. */
  async function loop(g, lane) {
    while (on && g === gen) {
      if (loading && lane > 0) { await sleep(250); continue; }
      const v = source(), link = Mantis.link;
      if (!link || !link.status.connected) { stop('The agent is not connected.'); return; }
      if (document.hidden || !v || !v.videoWidth || v.readyState < 2 || v.paused || v.ended) { if (last && performance.now() - last.at > STALE_MS) draw(); await sleep(250); continue; }
      await slot();
      if (!on || g !== gen) return;
      if (loading && lane > 0) continue;                                 // the server began loading while this lane waited
      const t0 = performance.now();
      let blob = null;
      try { blob = await jpeg(v); } catch (e) { blob = null; }           // a frame the browser will not let the page read
      if (!on || g !== gen) return;                                      // switched off while the frame was being packed: it is not sent
      if (loading && lane > 0) continue;                                 // ... or the server began loading meanwhile
      if (!blob) { await sleep(250); continue; }
      const t1 = performance.now();
      try {
        sent++;
        const conf = page(() => parseFloat($('conf').value), 0.25);
        const r = await link.detect(blob, isFinite(conf) ? conf : 0.25);
        if (!on || g !== gen) return;
        const t2 = performance.now();
        fails = 0; got++; loading = false;
        if (note) { note = ''; ui(); }
        push(encodes, t1 - t0); push(trips, t2 - t1); push(infers, r.ms && r.ms.infer); push(servers, r.ms && r.ms.server);
        stamps.push(t2); if (stamps.length > KEEP) stamps.shift();
        model = r.model || ''; backend = r.backend || '';
        if (t0 >= shownAt) {                                             // never draw an older frame over a newer one
          shownAt = t0;
          last = { detections: Array.isArray(r.detections) ? r.detections.filter(d => d && Array.isArray(d.box) && d.box.length === 4) : [], at: t2 };
          draw();
        }
        readout();
      } catch (e) {
        if (!on || g !== gen) return;
        // the server answers 503 while its detector downloads or builds its engine: say so, and ask again in a few seconds
        if (e && e.status === 503) { loading = true; fails = 0; note = LOADING; ui(); draw(); nextAt = performance.now() + RETRY_MS; await sleep(RETRY_MS); continue; }
        if (e && e.code === 'server') { stop(e.message); return; }      // no detector there, or it failed: said once, not retried
        if (e && (e.code === 'not_connected' || e.code === 'token')) { stop(e.message); return; }
        if (++fails >= MAX_FAILS) { stop('The GPU server stopped answering, so detection there is off.'); return; }
        await sleep(400 * fails);
      }
    }
  }
  function set(want) {
    want = !!want;
    if (want === on) { ui(); return on; }
    if (want) {
      const link = Mantis.link;
      if (!link || !link.status.connected) { note = 'Connect the agent first.'; ui(); return false; }
      const info = link.status.info || {};
      if (!info.detector || info.detector.state === 'failed') { note = NO_DETECTOR; ui(); return false; }
      on = true; fails = 0; note = ''; sent = 0; got = 0; last = null; loading = false; server = link.status.url;
      for (const a of [trips, infers, servers, encodes, stamps]) a.length = 0;
      const g = ++gen; nextAt = 0; shownAt = 0; layout();
      for (let i = 0; i < IN_FLIGHT; i++) loop(g, i);
    } else { on = false; gen++; last = null; loading = false; clear(); }
    ui(); readout();
    if (Mantis.link && Mantis.link.refresh) Mantis.link.refresh();
    return on;
  }
  function stop(why) { note = why || ''; on = false; gen++; last = null; loading = false; clear(); ui(); readout(); if (Mantis.link && Mantis.link.refresh) Mantis.link.refresh(); }

  /* ---- boxes in: a canvas of our own over the page's video ---- */
  const CSS = `
.mantis-remote-layer { position: absolute; pointer-events: none; z-index: 4; }
.mantis-remote-tag { position: absolute; left: 8px; top: 6px; z-index: 5; pointer-events: none; font: 600 11px/1.4 var(--f-mono, ui-monospace, monospace);
  color: ${INK}; background: ${COLOR}; padding: 2px 7px; border-radius: 4px; white-space: nowrap; }
.mantis-remote-row { display: grid; gap: 4px; font-size: 13px; }
.mantis-remote-row label { display: flex; gap: 8px; align-items: center; font-weight: 600; cursor: pointer; }
.mantis-remote-row .mantis-remote-nums { font: 12.5px var(--f-mono, ui-monospace, monospace); color: var(--ink-2, #5a5a5a); }
.mantis-remote-row .mantis-remote-note { color: var(--ink-2, #5a5a5a); }
.mantis-remote-row .mantis-remote-note.err { color: var(--bad, #b91c1c); }
.mantis-remote-perf { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; border-top: 1px dashed var(--line, #e5e2db); padding-top: 6px; }
.mantis-remote-perf .pft b { color: #0E7490; }
.mantis-remote-perf .pft.mine b { color: var(--ink, #1a1a1a); }
.mantis-remote-perf[hidden], .mantis-remote-cap[hidden] { display: none; }
.mantis-remote-cap { margin: 0; font-size: 12px; line-height: 1.4; color: var(--ink-2, #5a5a5a); }
.mantis-remote-cap b { color: #0E7490; }
:root[data-theme="dark"] .mantis-remote-perf .pft b, :root[data-theme="dark"] .mantis-remote-cap b { color: #22d3ee; }
:root[data-theme="dark"] .mantis-remote-perf .pft.mine b { color: var(--ink, #f2eee6); }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) .mantis-remote-perf .pft b, :root:not([data-theme="light"]) .mantis-remote-cap b { color: #22d3ee; }
  :root:not([data-theme="light"]) .mantis-remote-perf .pft.mine b { color: var(--ink, #f2eee6); } }
@media (max-width: 640px) { .mantis-remote-perf { grid-template-columns: repeat(2, minmax(0, 1fr)); } }`;
  let layer = null, tag = null, lctx = null, host = null, watch = null;
  function ensure() {
    if (layer) return;
    const s = document.createElement('style'); s.id = 'mantis-remote-style'; s.textContent = CSS; document.head.append(s);
    layer = document.createElement('canvas'); layer.className = 'mantis-remote-layer'; layer.id = 'mantisRemoteLayer'; layer.setAttribute('aria-hidden', 'true');
    lctx = layer.getContext('2d');
    tag = document.createElement('div'); tag.className = 'mantis-remote-tag'; tag.id = 'mantisRemoteTag'; tag.textContent = 'GPU server';
    if ('ResizeObserver' in window) watch = new ResizeObserver(() => { if (on) { layout(); draw(); } });
  }
  /* Our canvas sits exactly on the picture inside the page's own canvas (#ytView letterboxes it; #view does not). */
  function layout() {
    ensure();
    const v = page(() => view, null), stage = v && v.parentElement;
    if (!v || !stage || !v.width || !v.height) return false;
    if (host !== stage) {
      if (watch) { if (host) watch.unobserve(host); watch.observe(stage); }
      host = stage; stage.append(layer, tag);
    }
    const bw = v.clientWidth, bh = v.clientHeight;
    if (!bw || !bh) return false;
    const fit = getComputedStyle(v).objectFit === 'contain', k = fit ? Math.min(bw / v.width, bh / v.height) : bw / v.width;
    const w = fit ? v.width * k : bw, hh = fit ? v.height * k : bh, x = v.offsetLeft + (bw - w) / 2, y = v.offsetTop + (bh - hh) / 2;
    const dpr = Math.min(2, window.devicePixelRatio || 1), W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(hh * dpr));
    Object.assign(layer.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: hh + 'px' });
    if (layer.width !== W || layer.height !== H) { layer.width = W; layer.height = H; }
    layer._k = dpr;
    return true;
  }
  function clear() { if (!layer) return; lctx.clearRect(0, 0, layer.width, layer.height); layer.remove(); tag.remove(); host = null; if (watch) watch.disconnect(); }
  function draw() {
    if (!on || !layout()) return;
    const W = layer.width, H = layer.height, k = layer._k || 1, c = lctx;
    c.clearRect(0, 0, W, H);
    const fresh = last && performance.now() - last.at < STALE_MS, dets = fresh ? last.detections : [];
    const flip = page(() => mirrored(view), false);                    // the page shows the webcam as a mirror: so do we
    const X = f => (flip ? 1 - f : f) * W;
    c.lineWidth = 2 * k; c.font = `600 ${11 * k}px ui-monospace, SFMono-Regular, Menlo, monospace`; c.textBaseline = 'middle';
    for (const d of dets) {
      const [bx, by, bw, bh] = d.box, x0 = flip ? X(bx + bw) : X(bx), y0 = by * H, w = bw * W, h = bh * H;
      c.setLineDash([7 * k, 4 * k]); c.strokeStyle = 'rgba(0,0,0,.55)'; c.lineWidth = 4 * k; c.strokeRect(x0, y0, w, h);
      c.strokeStyle = COLOR; c.lineWidth = 2 * k; c.strokeRect(x0, y0, w, h); c.setLineDash([]);
      if (Array.isArray(d.keypoints)) {
        const P = d.keypoints.map(p => (Array.isArray(p) && (p[0] > 0 || p[1] > 0) ? [X(p[0]), p[1] * H] : null));
        c.strokeStyle = COLOR; c.lineWidth = 1.5 * k;
        if (P.length === 17) for (const [a, b] of BONES) if (P[a] && P[b]) { c.beginPath(); c.moveTo(P[a][0], P[a][1]); c.lineTo(P[b][0], P[b][1]); c.stroke(); }
        c.fillStyle = COLOR; for (const p of P) if (p) { c.beginPath(); c.arc(p[0], p[1], 2.5 * k, 0, 6.2832); c.fill(); }
      }
      // the label sits inside the box's lower left corner: the page's own labels are at the top
      const text = `GPU · ${String(d.label).slice(0, 24)}${typeof d.conf === 'number' ? ' ' + d.conf.toFixed(2) : ''}`, tw = c.measureText(text).width + 10 * k, th = 16 * k;
      const lx = Math.min(Math.max(0, x0), Math.max(0, W - tw)), ly = Math.min(Math.max(0, y0 + h - th), H - th);
      c.fillStyle = COLOR; c.fillRect(lx, ly, tw, th); c.fillStyle = INK; c.fillText(text, lx + 5 * k, ly + th / 2 + k * 0.5);
    }
    const s = stats();
    tag.textContent = loading ? 'GPU server · its detector is still loading'
      : `GPU server, YOLO only${s.fps ? ` · a result every ${Math.round(1000 / s.fps)} ms` : ''}${s.round_trip_ms != null ? ` · ${Math.round(s.round_trip_ms)} ms round trip` : ''}${fresh ? '' : ' · waiting'}`;
  }

  /* ---- the switch in the agent panel, and the numbers beside the page's own ---- */
  let row = null, box = null, words = null, nums = null, msg = null, perf = null, cap = null, kv = null;
  const f1 = v => (v == null || !isFinite(v) ? '–' : v < 10 ? v.toFixed(1) : v.toFixed(0));
  const every = fps => (fps > 0 && isFinite(fps) ? 1000 / fps : null);   // frames a second -> the milliseconds between two
  function ui() {
    const link = Mantis.link;
    if (!row && link && link.extras) {
      ensure();
      box = document.createElement('input'); box.type = 'checkbox'; box.id = 'mantisRemoteOn';
      box.addEventListener('change', () => set(box.checked));
      const lab = document.createElement('label'); words = document.createElement('span'); lab.append(box, words);
      msg = document.createElement('div'); msg.className = 'mantis-remote-note'; msg.id = 'mantisRemoteNote';
      nums = document.createElement('div'); nums.className = 'mantis-remote-nums'; nums.id = 'mantisRemoteNums';
      row = document.createElement('div'); row.className = 'mantis-remote-row'; row.id = 'mantisRemoteRow'; row.append(lab, msg, nums);
      link.extras.append(row);
    }
    if (!row) return;
    const info = link && link.status.connected ? link.status.info || {} : null, det = info && info.detector && info.detector.state !== 'failed';
    words.textContent = info && !info.gpu ? 'Detect on the server (it reports no GPU)' : 'Detect on the GPU server';
    box.checked = on; box.disabled = !det && !on;
    msg.classList.toggle('err', !!note && !on);
    msg.textContent = note || (!info ? '' : !det ? NO_DETECTOR : on ? 'Camera frames are going to your server, up to ' + IN_FLIGHT + ' at once, about 640 pixels wide. ' +
        'It runs only its YOLO detector: its boxes are the dashed cyan ones. This tab’s own models keep running here, and the page uses their results.'
      : 'A comparison: sends camera frames to your server’s YOLO detector and draws its boxes (dashed) over the video. This tab’s own models keep running here either way.');
  }
  function readout() {
    const s = stats(), own = page(() => (running ? fpsNow() : NaN), NaN), ownMs = page(() => parseFloat($('msMed').textContent), NaN);
    const gap = every(s.fps), ownGap = every(own);
    const ownSay = `this tab: a frame every ${f1(ownGap)} ms (${isFinite(own) ? own.toFixed(1) : '–'} fps)`;
    if (nums) nums.textContent = on ? `YOLO on the GPU server: ${f1(s.infer_ms)} ms inference · ${f1(s.round_trip_ms)} ms round trip · a result every ${f1(gap)} ms (${f1(s.fps)} fps) · ${ownSay}` : '';
    // section 1: four tiles under the page's own (pose, objects, depth, whole frame), all in milliseconds
    const tiles = document.querySelector('#s1Perf .pftiles');
    if (tiles && !perf) {
      ensure();
      perf = document.createElement('div'); perf.className = 'mantis-remote-perf'; perf.id = 'mantisRemotePerf'; perf.hidden = true;
      const tile = (id, label, tip, sub, mine) => {
        const d = document.createElement('div'); d.className = 'pft' + (mine ? ' mine' : ''); d.title = tip;
        const b = document.createElement('b'); b.id = id; b.textContent = '–';
        const i = document.createElement('i'); i.textContent = 'ms';
        const sm = document.createElement('small'); sm.id = id + 'L'; sm.textContent = label;
        if (sub) { const x = document.createElement('span'); x.id = id + 'Fps'; x.textContent = '–'; sm.append(' · ', x, ' fps'); }
        d.append(b, i, sm); return d;
      };
      perf.append(tile('mrInfer', 'GPU server: YOLO inference', 'The YOLO detector on the server: the time its model took for one frame (median of the last 30). The server runs only this detector.'),
                  tile('mrTrip', 'GPU server: round trip', 'From sending a frame to having its boxes back: the network both ways plus the server (median of the last 30)'),
                  tile('mrGap', 'GPU server: a result every', 'The time between two results from the server, with up to ' + IN_FLIGHT + ' frames in flight (and its frames a second)', true),
                  tile('mrOwn', 'This tab: a frame every', 'The time between two frames of this tab’s own models, which keep running here (and its frames a second, as “Whole frame” above)', true, true));
      cap = document.createElement('p'); cap.className = 'mantis-remote-cap'; cap.id = 'mantisRemoteCap'; cap.hidden = true;
      const bb = document.createElement('b'); bb.textContent = 'GPU server: only the YOLO detector';
      cap.append(bb, ' (the dashed cyan boxes), to compare. This tab’s own models (body, objects, depth, hands) keep running here, and the page shows their results: the tiles above.');
      tiles.insertAdjacentElement('afterend', perf);
      perf.insertAdjacentElement('afterend', cap);
    }
    if (perf) {
      perf.hidden = cap.hidden = !on;
      if (on) {
        $('mrInfer').textContent = f1(s.infer_ms); $('mrTrip').textContent = f1(s.round_trip_ms);
        $('mrGap').textContent = f1(gap); $('mrGapFps').textContent = f1(s.fps);
        $('mrOwn').textContent = f1(ownGap); $('mrOwnFps').textContent = isFinite(own) ? f1(own) : '–';
        $('mrInferL').textContent = `GPU server: YOLO inference${s.model ? ` (${String(s.model).slice(0, 18)})` : ''}`;
      }
    }
    // section 2: one more line in the Live card, under the page's fps and ms a frame
    const list = $('kvDets') && $('kvDets').parentElement;
    if (list && !kv) {
      const dt = document.createElement('dt'); dt.textContent = 'GPU server'; dt.id = 'mantisRemoteKvT';
      kv = document.createElement('dd'); kv.id = 'mantisRemoteKv'; list.append(dt, kv); dt.hidden = kv.hidden = true;
    }
    if (kv) {
      kv.hidden = kv.previousElementSibling.hidden = !on;
      if (on) kv.textContent = `YOLO only${s.model ? ` (${s.model}, ${s.backend})` : ''}: ${f1(s.infer_ms)} ms inference, ${f1(s.round_trip_ms)} ms round trip, a result every ${f1(gap)} ms (${f1(s.fps)} fps); ` +
        `this tab: a frame every ${f1(ownGap)} ms (${isFinite(own) ? own.toFixed(1) : '–'} fps)${isFinite(ownMs) ? `, ${ownMs.toFixed(0)} ms of work a frame` : ''}`;
    }
  }
  setInterval(() => { if (on) { readout(); if (!last || performance.now() - last.at > STALE_MS) draw(); } }, 500);

  Mantis.remote = { set, stats };
  function start() {
    ui();
    /* Frames go only to the server they were switched on for. Connecting to another one (a new link, perhaps from a
       page that is not the person's) stops them; they go there only if the person turns this on again. */
    if (Mantis.link && Mantis.link.on) Mantis.link.on('change', s => {
      if (on && !s.connected) stop('');
      else if (on && s.url !== server) stop('This page now uses another server, so frames stopped going to the last one. Turn this on again to send them to the new one.');
      ui();
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
