/* MantisClaw cloud inference, first part: "Objects on the GPU server".

   Mantis.cloud.set(on)                 start or stop; returns whether it is on
   Mantis.cloud.stats()                 {on, state, age_ms, round_trip_ms, results_per_s, frame_ms_cloud, frame_ms_local, ...}
   Mantis.cloud.take(W, H)              called once a frame by the page's object pipeline (index.html, processFrame):
                                        the server's boxes for this frame in its pixels, {dets, fresh, age, old}, or null,
                                        and then the page's own object model runs as it always did
   Mantis.cloud.offer(status)           {ok, why}: may the switch be turned on, for a Mantis.link.status
   Mantis.cloud.predict(prev, last, t)  the motion estimate below, as a plain function (the tests call it)

   What moves and what stays. While this is on and the server answers in time, the page's own object detector
   (YOLOE-26n, the heaviest model of the live view after depth) does not run: the boxes from the server's detector
   (YOLO26n, TensorRT on its GPU) go into the page's pipeline in its place, so the labels on the video, the 3D view's
   things and the arm's list of targets, the "Detections" line and the agent's state ("seen") all come from the server.
   Body and head pose, hands, depth and the arm's stop zone stay in this tab: they are used on every frame (head
   tracking, the 3D view, stopping the arm), and a round trip of 170 ms (a US cloud container) to 370 ms (a home
   connection abroad) through the Colab tunnel is too late for them. Objects tolerate it: most things the page cares
   about stand still, and the agent asks about them seconds apart.

   Latency, said and hidden where it can be:
   * Every frame is stamped when it is grabbed. Each answer's age is now minus that stamp; it is shown on the video and
     in the panel, and an answer older than MAX_AGE_MS when it arrives is dropped. The boxes in hand are held, and used
     on every frame of the page, until they are MAX_AGE_MS old; after FADE_MS they are drawn faded.
   * Between answers the boxes move on by a simple motion estimate: a box that is in both of the last two answers
     (same label, centre within one box size, size within a factor of two) and moved more than a twentieth of its size
     between them goes on at that speed, from its own capture time to now (at most MAX_AGE_MS ahead and one box size
     away). Most things stand still and stay where they are; a person walking or a car in a video is put back under
     its box instead of trailing 200 to 400 ms behind. It costs a few comparisons per box.
   * Up to IN_FLIGHT frames are on their way at once, spaced a third of the measured round trip apart, so an answer
     lands every third of a round trip; never faster than MIN_GAP_MS or than this tab takes its frames, never slower
     than MAX_GAP_MS. With a fixed number in flight a slower network sends less by itself.
   * Whether the server keeps up: an answer is in time when it is under MAX_AGE_MS old as this tab reads it, or else
     when the network's own time for it (the browser's resource timing) plus the time to pack the frame is. A tab busy
     with its own models reads answers late, and the cure for that is to stop running the object model, not to keep
     it. While the server keeps up, this tab's object model rests; boxes that are too old by the time a frame uses
     them are dropped, and that frame shows none.
   * If the server stops answering, or its answers take longer than MAX_AGE_MS on the network, for FALLBACK_MS, the
     page's own model takes over by itself and the page says so; one frame every PROBE_MS keeps asking, and the
     server's boxes come back with the first answer that is in time. Disconnecting or connecting to another server
     turns this off.

   The comparison overlay (remote.js, "Detect on the GPU server") sends its own frames and leaves this tab's model on;
   the two are never on together. */
(function () {
  'use strict';
  const Mantis = window.Mantis = window.Mantis || {};
  const $ = id => document.getElementById(id);
  const page = (read, fallback) => { try { const v = read(); return v === undefined ? fallback : v; } catch (e) { return fallback; } };
  const now = () => performance.now();
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  const IN_FLIGHT = 3, MIN_GAP_MS = 66, MAX_GAP_MS = 500, MAX_AGE_MS = 1000, FADE_MS = 500, FALLBACK_MS = 1500, PROBE_MS = 2500;
  const SEND_W = 640, JPEG_Q = 0.72, KEEP = 30, STILL = 0.05;
  const COLOR = '#00E5FF', INK = '#04222A';
  /* What the server's detector can find: YOLO26n's 80 COCO kinds (a pose model: people only). */
  const COCO = ['person', 'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat', 'traffic light', 'fire hydrant',
    'stop sign', 'parking meter', 'bench', 'bird', 'cat', 'dog', 'horse', 'sheep', 'cow', 'elephant', 'bear', 'zebra', 'giraffe', 'backpack',
    'umbrella', 'handbag', 'tie', 'suitcase', 'frisbee', 'skis', 'snowboard', 'sports ball', 'kite', 'baseball bat', 'baseball glove',
    'skateboard', 'surfboard', 'tennis racket', 'bottle', 'wine glass', 'cup', 'fork', 'knife', 'spoon', 'bowl', 'banana', 'apple',
    'sandwich', 'orange', 'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'chair', 'couch', 'potted plant', 'bed',
    'dining table', 'toilet', 'tv', 'laptop', 'mouse', 'remote', 'keyboard', 'cell phone', 'microwave', 'oven', 'toaster', 'sink',
    'refrigerator', 'book', 'clock', 'vase', 'scissors', 'teddy bear', 'hair drier', 'toothbrush'];
  /* The server's name -> the page's own name for the same kind (Fast Eyes' everyday list says "teddy", COCO "teddy bear"),
     so the 3D view's sizes, the arm's targets and the agent's words stay the page's. */
  const TO_PAGE = { 'tv': 'television', 'cell phone': 'phone', 'potted plant': 'houseplant', 'dining table': 'table', 'teddy bear': 'teddy', 'sports ball': 'ball' };
  /* A named thing (find_things) -> the server's kind: the page's names above read back, and a few common words. */
  const SAY = { mug: 'cup', glass: 'wine glass', phone: 'cell phone', smartphone: 'cell phone', 'mobile phone': 'cell phone', television: 'tv',
    monitor: 'tv', screen: 'tv', plant: 'potted plant', houseplant: 'potted plant', table: 'dining table', teddy: 'teddy bear',
    'stuffed animal': 'teddy bear', ball: 'sports ball', sofa: 'couch', bike: 'bicycle', motorbike: 'motorcycle', plane: 'airplane',
    fridge: 'refrigerator', 'hair dryer': 'hair drier', 'remote control': 'remote', computer: 'laptop', people: 'person', man: 'person',
    woman: 'person', child: 'person', kid: 'person', boy: 'person', girl: 'person' };
  const norm = s => String(s == null ? '' : s).toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();

  let on = false, gen = 0, onAt = 0, note = '', server = '', loading = false, fails = 0, lateRun = 0, lastLateAge = 0;
  let last = null, prev = null, usedT0 = -1, inTimeAt = 0, answeredAt = 0, nextAt = 0;
  let sent = 0, received = 0, taken = 0, late = 0, expired = 0, outOfOrder = 0, model = '', backend = '', lastMoved = 0;
  const trips = [], nets = [], encs = [], ages = [], shown = [], stamps = [], infers = [], cloudFr = [], localFr = [], objMs = [];
  const push = (a, v) => { if (typeof v === 'number' && isFinite(v)) { a.push(v); if (a.length > KEEP) a.shift(); } };
  const med = a => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
  const avg = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const r1 = v => (v == null || !isFinite(v) ? null : Math.round(v * 10) / 10);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const rate = () => (stamps.length > 2 ? (stamps.length - 1) * 1000 / (stamps[stamps.length - 1] - stamps[0]) : null);

  /* ---- what the page is doing ---- */
  const source = () => page(() => (active === 'yt' ? yt.video : video), null);
  const sourceKey = () => page(() => (active === 'yt' ? 'yt:' + yt.mode : 'main:' + mainSrc.kind), '');
  const kind = () => page(() => MODELS[modelKey].kind, '');
  const linkInfo = () => page(() => (Mantis.link.status.connected ? Mantis.link.status.info || {} : null), null);
  const vocab = () => { const d = (linkInfo() || {}).detector; return d && /pose/i.test(String(d.model || '')) ? ['person'] : COCO; };
  /* The server's kind for a named thing, or '' when it has none: the words, a common name for them, or their last word
     ("red ball" is a ball: the server's model does not see colours). */
  function kindFor(thing, v) {
    const p = norm(thing), w = p.split(' ').pop();
    for (const c of [p, SAY[p], w, SAY[w]]) if (c && v.includes(c)) return c;
    return '';
  }
  /* '' when the server's detector can stand in for the page's current one, else why not, in plain words. */
  function unsuited() {
    const k = kind();
    if (k === 'ui') return 'This tab is finding buttons on a screen, which the server’s detector does not know, so its own model runs.';
    if (k === 'prompt') {
      const v = vocab(), miss = page(() => prompts, []).filter(p => !kindFor(p, v));
      if (miss.length) return `The server’s detector knows ${v.length === 1 ? 'people only' : '80 everyday kinds'} and cannot look for ${miss.map(m => '“' + m + '”').join(', ')}, so this tab’s own model is finding the named things.`;
    }
    return '';
  }
  /* Is anything analysing frames that this could feed? (§1's Objects switch off with the 3D view on: no objects at all.) */
  const wanted = () => page(() => running && !(active === 'main' && replay) && !(active === 'yt' && world.ready && !$('s1Det').checked), false);

  /* The server's label -> the index of the page's own class (names), the way the page's own detections carry it.
     Everyday objects: the page's name for that kind, or the server's name added at the end of the page's list (the
     page's model never gives that index, and the list is new whenever a model loads). Named things: the named thing
     the label answers, or -1. */
  let mapFor = null, mapKey = '', map = new Map();
  function classFor(label) {
    const k = kind(), nm = page(() => names, null);
    if (!Array.isArray(nm)) return -1;
    const key = k === 'prompt' ? page(() => prompts.join('|'), '') : '';
    if (nm !== mapFor || key !== mapKey) { mapFor = nm; mapKey = key; map = new Map(); }
    const l = norm(label);
    if (map.has(l)) return map.get(l);
    let c = -1;
    if (k === 'prompt') { const v = vocab(); c = nm.findIndex(p => kindFor(p, v) === l); }
    else if (k === 'pf') {
      const want = TO_PAGE[l] || l;
      c = nm.findIndex(n => norm(n) === want);
      if (c < 0) c = nm.findIndex(n => norm(n) === l);
      if (c < 0) { nm.push(String(label).slice(0, 40)); c = nm.length - 1; }
    }
    map.set(l, c);
    return c;
  }

  /* ---- the motion estimate (see the top of the file) ---- */
  function predict(p, l, t) {
    if (!l) return [];
    const dt = p ? l.t0 - p.t0 : 0, ok = !!p && dt >= 20 && dt <= MAX_AGE_MS, ahead = clamp(t - l.t0, 0, MAX_AGE_MS), used = new Set();
    return l.dets.map(d => {
      if (!ok) return d;
      const [x, y, w, h] = d.box, cx = x + w / 2, cy = y + h / 2;
      let best = null, bd = Infinity;
      for (const q of p.dets) {
        if (q.label !== d.label || used.has(q)) continue;
        const [qx, qy, qw, qh] = q.box, dist = Math.hypot(qx + qw / 2 - cx, qy + qh / 2 - cy);
        if (dist > Math.max(w, h) || qw > 2 * w || w > 2 * qw || qh > 2 * h || h > 2 * qh) continue;
        if (dist < bd) { bd = dist; best = q; }
      }
      if (!best) return d;
      used.add(best);
      const mx = cx - (best.box[0] + best.box[2] / 2), my = cy - (best.box[1] + best.box[3] / 2);
      const sx = Math.abs(mx) > STILL * w ? clamp(mx / dt * ahead, -w, w) : 0, sy = Math.abs(my) > STILL * h ? clamp(my / dt * ahead, -h, h) : 0;
      if (!sx && !sy) return d;
      return { ...d, box: [clamp(x + sx, -w / 2, 1 - w / 2), clamp(y + sy, -h / 2, 1 - h / 2), w, h], shifted: true };
    });
  }

  /* ---- where it stands ----
     off | unsuited (the page's detector is one the server's cannot stand in for) | idle (nothing analysed now) |
     serving (an answer in time within FALLBACK_MS: this tab's object model rests) | waiting (just on: not yet) |
     loading (the server's detector) | late (answers take too long on the network) | lost (no answers) */
  let wantAt = 0, wasWanted = false;                                      // when the page last started analysing frames this could feed
  function judge(t) {
    if (!on) return 'off';
    if (unsuited()) return 'unsuited';
    const w = wanted();
    if (w && !wasWanted) wantAt = t;
    wasWanted = w;
    if (!w) return 'idle';
    const since = Math.max(onAt, wantAt), quiet = t - Math.max(inTimeAt, since) >= FALLBACK_MS;
    if (inTimeAt >= since && t - inTimeAt < FALLBACK_MS) return 'serving';
    if (loading) return 'loading';
    if (quiet && lateRun > 0) return 'late';
    // answers still coming whose network time is not known yet (a busy tab reads the browser's timing late): wait
    if (!quiet || (answeredAt >= since && t - answeredAt < FALLBACK_MS && !fails)) return 'waiting';
    return 'lost';
  }
  /* The network's own time for the request that started at t1 (the browser's resource timing, which a busy tab does
     not stretch), or the whole wait as this tab saw it when the browser does not say. */
  const seen = [];
  try {
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) if (e.name.includes('/mantis/detect')) { seen.push({ start: e.startTime, took: e.duration }); if (seen.length > 40) seen.shift(); }
    }).observe({ type: 'resource' });
  } catch (e) { /* no resource timing here: the wait as this tab saw it */ }
  function netNow(t1) {
    const n = seen.find(x => Math.abs(x.start - t1) < 25);
    if (n) return n.took;
    let all = [];
    try { all = performance.getEntriesByType('resource'); } catch (e) { all = []; }   // the timeline itself, when it is not full
    for (let i = all.length - 1; i >= 0 && i >= all.length - 60; i--) if (all[i].name.includes('/mantis/detect') && Math.abs(all[i].startTime - t1) < 25) return all[i].duration;
    return NaN;
  }
  async function netTime(t1, fallback) {
    for (let i = 0; i < 20; i++) {
      const n = netNow(t1);
      if (isFinite(n)) return n;
      await sleep(50);
    }
    return fallback;
  }
  const probing = st => st === 'late' || st === 'lost' || st === 'loading';
  let lastState = 'off';

  /* ---- the page's frame, every frame ---- */
  /* The page's own timing window (section 5's table, section 1's tiles) starts again when the boxes change hands, as
     it does when the page changes its detector; these restarts do not restart this script's own comparison. */
  let feeding = false;
  const mine = new Set();
  function feeds(yes, why) {
    if (yes === feeding) return;
    feeding = yes;
    page(() => resetStats(why), null);
    mine.add(page(() => statsGen, -1));
  }
  function take(W, H) {
    if (!on || !page(() => running, false)) return null;
    const t = now(), st = judge(t);
    if (st !== lastState) { lastState = st; ui(); }
    const held = last && last.key === sourceKey() ? last : null;
    if (held && !held.expired && t - held.t0 > MAX_AGE_MS) { held.expired = true; expired++; }   // held too long: dropped
    tagText(st, t);
    feeds(st === 'serving', st === 'serving' ? 'objects from the GPU server' : 'objects from this tab again');
    if (st !== 'serving') return null;
    if (!held || held.expired) return { dets: [], fresh: false, age: null, old: false };          // none young enough: none shown
    const conf = page(() => parseFloat($('conf').value), 0.25), allow = page(() => allowed, null), dets = [];
    let moved = 0;
    for (const d of predict(prev, last, t)) {
      if (!(d.conf >= conf)) continue;
      const c = classFor(d.label);
      if (c < 0 || (allow && !allow.has(c))) continue;
      const [x, y, w, h] = d.box;
      dets.push({ x1: x * W, y1: y * H, x2: (x + w) * W, y2: (y + h) * H, s: d.conf, c, cloud: true });
      if (d.shifted) moved++;
    }
    dets.sort((a, b) => b.s - a.s);
    const age = t - last.t0, fresh = last.t0 !== usedT0;
    usedT0 = last.t0; push(shown, age); lastMoved = moved;
    return { dets, fresh, age, old: age > FADE_MS };
  }

  /* ---- frames out ---- */
  /* Packed at once, in this task: toBlob waits for the browser's spare time, which a tab busy with its own models
     does not have (in the headless test it called back about 4 s late). toDataURL costs a few ms of this thread. */
  const grab = document.createElement('canvas');
  function jpeg(v) {
    const W = Math.min(SEND_W, v.videoWidth), H = Math.max(1, Math.round(v.videoHeight * W / v.videoWidth));
    if (grab.width !== W || grab.height !== H) { grab.width = W; grab.height = H; }
    grab.getContext('2d').drawImage(v, 0, 0, W, H);                      // the camera's own frame, never mirrored
    const url = grab.toDataURL('image/jpeg', JPEG_Q), i = url.indexOf(',');
    if (!url.startsWith('data:image/jpeg') || i < 0) return null;
    const bin = atob(url.slice(i + 1)), u8 = new Uint8Array(bin.length);
    for (let k = 0; k < bin.length; k++) u8[k] = bin.charCodeAt(k);
    return new Blob([u8], { type: 'image/jpeg' });
  }
  /* How far apart frames go: a third of the round trip, at most 15 a second, not faster than this tab takes frames,
     at least 2 a second. While the server is not answering in time: one frame every PROBE_MS. */
  function gapMs(probe) {
    if (probe) return PROBE_MS;
    const rt = med(trips), fps = page(() => fpsNow(), NaN), tab = isFinite(fps) && fps > 0 ? 1000 / fps : 0;
    return clamp(Math.max(rt ? rt / IN_FLIGHT : MIN_GAP_MS, tab), MIN_GAP_MS, MAX_GAP_MS);
  }
  async function slot(probe) {
    const t = now(), at = Math.max(t, nextAt);
    nextAt = at + gapMs(probe);
    if (at > t) await sleep(at - t);
  }
  async function lane(g, i) {
    while (on && g === gen) {
      const link = Mantis.link;
      if (!link || !link.status.connected) { stop('The agent is not connected, so this tab’s own object model is back on.'); return; }
      const v = source(), st = judge(now());
      if (st === 'idle' || st === 'unsuited' || document.hidden || !v || !v.videoWidth || v.readyState < 2 || v.paused || v.ended || (probing(st) && i > 0)) { await sleep(250); continue; }
      await slot(probing(st));
      if (!on || g !== gen) return;
      if (probing(judge(now())) && i > 0) continue;                       // the server stopped answering while this lane waited
      const key = sourceKey(), t0 = now();                                  // the frame's capture time: its age counts from here
      let blob = null;
      try { blob = jpeg(v); } catch (e) { blob = null; }                    // a frame the browser will not let the page read
      if (!on || g !== gen) return;
      if (!blob) { await sleep(250); continue; }
      const t1 = now();
      try {
        sent++;
        const conf = page(() => parseFloat($('conf').value), 0.25);
        const r = await link.detect(blob, isFinite(conf) ? conf : 0.25);
        if (!on || g !== gen) return;
        const t2 = now();
        received++; fails = 0; loading = false; answeredAt = t2;
        push(trips, t2 - t1); push(encs, t1 - t0); push(ages, t2 - t0); push(infers, r.ms && r.ms.infer);
        model = r.model || ''; backend = r.backend || '';
        const dets = (Array.isArray(r.detections) ? r.detections : []).filter(d => d && typeof d.label === 'string' && Array.isArray(d.box) && d.box.length === 4 && d.box.every(Number.isFinite))
          .map(d => ({ label: d.label, conf: Number.isFinite(d.conf) ? d.conf : 0, box: d.box.slice() }));
        if (t2 - t0 > MAX_AGE_MS) late++;                                                  // too old on arrival: dropped
        else if (last && t0 <= last.t0) outOfOrder++;                                      // older than the boxes in hand: never drawn over them
        else {
          prev = last && last.key === key ? last : null;
          last = { t0, t2, dets, key };
          taken++; stamps.push(t2); if (stamps.length > KEEP) stamps.shift();
        }
        // In time? Surely, when it was not too old even as this tab read it. Else the network's own time plus the
        // packing decides, not this tab's delay in reading the answer (the browser hands its timing over later).
        if (t2 - t0 <= MAX_AGE_MS) { inTimeAt = t2; lateRun = 0; }
        netTime(t1, t2 - t1).then(net => {
          if (!on || g !== gen) return;
          push(nets, net);
          const t3 = now();                                                // answers still coming: the server keeps up as of now
          if (t1 - t0 + net <= MAX_AGE_MS) { inTimeAt = Math.max(inTimeAt, t3 - answeredAt < FALLBACK_MS ? t3 : t2); lateRun = 0; } else { lateRun++; lastLateAge = t1 - t0 + net; }
        });
      } catch (e) {
        if (!on || g !== gen) return;
        if (e && e.status === 503) { loading = true; fails = 0; await sleep(PROBE_MS); continue; }   // the server's detector is still loading
        if (e && (e.code === 'not_connected' || e.code === 'token')) { stop(e.message); return; }
        if (e && e.code === 'server' && e.status === 501) { stop('This server has no detector, so this tab’s own object model is back on.'); return; }
        fails++; lateRun = 0;
        if (!probing(judge(now()))) await sleep(Math.min(PROBE_MS, 300 * fails));   // probing: slot() spaces the asks
      }
    }
  }

  /* ---- on and off ---- */
  function offer(s) {
    s = s || page(() => Mantis.link.status, null);
    if (!s || !s.connected) return { ok: false, why: 'Connect the agent first.' };
    const d = (s.info || {}).detector;
    if (!d) return { ok: false, why: 'This server has no detector. Start it with --detector yolo26n.pt' };
    if (d.state === 'failed') return { ok: false, why: 'The server’s detector did not load.' };
    if (d.state !== 'ready') return { ok: false, why: 'The server’s detector is still loading. Open this panel again in a minute.' };
    return { ok: true, why: '' };
  }
  function set(want, why) {
    want = !!want;
    if (want === on) { ui(); return on; }
    if (want) {
      const o = offer();
      if (!o.ok) { note = o.why; ui(); return false; }
      if (page(() => Mantis.remote.stats().on, false)) page(() => Mantis.remote.set(false), null);   // the comparison overlay sends its own frames
      on = true; gen++; onAt = now(); note = ''; server = Mantis.link.status.url;
      loading = false; fails = 0; lateRun = 0; last = prev = null; usedT0 = -1; inTimeAt = 0; answeredAt = 0; nextAt = 0;
      sent = received = taken = late = expired = outOfOrder = 0;
      for (const a of [trips, nets, encs, ages, shown, stamps, infers]) a.length = 0;
      const g = gen;
      for (let i = 0; i < IN_FLIGHT; i++) lane(g, i);
    } else stop(why || '');
    ui(); readout();
    return on;
  }
  function stop(why) { note = why || ''; on = false; gen++; last = prev = null; loading = false; lastState = 'off'; feeds(false, 'objects from this tab again'); clearTag(); ui(); readout(); }

  /* ---- frame times: this tab's frames with its own object model, and with the server's boxes ---- */
  let seenDone = 0, seenSig = '', baseGen = null;
  function sample() {
    const fr = page(() => frames, null);
    if (!Array.isArray(fr)) return;
    // like with like: a change of source, model, OCR mode, depth, hands or 3D view starts both windows again
    const g = page(() => statsGen, 0);
    if (!mine.has(g)) baseGen = g;
    const sig = page(() => [baseGen, $('wDepth').checked, $('wHands').checked, world.on, active].join('|'), '');
    if (sig !== seenSig) { seenSig = sig; cloudFr.length = localFr.length = objMs.length = 0; }
    for (const f of fr) {
      if (!(f.doneAt > seenDone)) continue;
      seenDone = f.doneAt;
      if (f.cloud) push(cloudFr, f.total);
      else { push(localFr, f.total); if (f.detInf > 0) push(objMs, f.detPre + f.detInf + f.boxPost); }
    }
  }

  /* The age now of the boxes a frame would use, or null when there are none young enough. */
  const ageNow = t => (last && !last.expired && last.key === sourceKey() && t - last.t0 <= MAX_AGE_MS ? t - last.t0 : null);
  function stats() {
    const t = now(), st = judge(t), fc = avg(cloudFr), fl = avg(localFr), rt = med(trips), nt = med(nets);
    return { on, state: st, note: on ? message(st) : note, max_age_ms: MAX_AGE_MS,
      age_ms: r1(st === 'serving' ? ageNow(t) : null), age_shown_ms: r1(med(shown)), age_arrival_ms: r1(med(ages)),
      round_trip_ms: r1(rt), network_ms: r1(nt), encode_ms: r1(med(encs)), tab_delay_ms: r1(rt != null && nt != null ? Math.max(0, rt - nt) : null),
      infer_ms: r1(med(infers)), results_per_s: r1(on ? rate() : null), gap_ms: r1(on ? gapMs(probing(st)) : null),
      sent, received, taken, late, expired, out_of_order: outOfOrder, fails, moved: lastMoved, model, backend,
      frame_ms_cloud: r1(fc), frame_ms_local: r1(fl), objects_ms_local: r1(med(objMs)), saved_ms: r1(fc != null && fl != null ? fl - fc : null),
      frames_cloud: cloudFr.length, frames_local: localFr.length };
  }

  /* ---- what the page says ---- */
  const KEEPS = 'Body and head, hands, depth and the arm’s stop zone stay in this tab: they need every frame, and the network adds 170 to 370 ms.';
  function message(st) {
    const f = v => Math.round(v);
    switch (st) {
      case 'waiting': return 'Waiting for the server’s first boxes; this tab’s own object model runs meanwhile.';
      case 'serving': return `Objects come from your server; this tab’s object model rests. Boxes older than ${MAX_AGE_MS} ms are dropped, and this tab’s model takes over by itself if the server stops answering. ` + KEEPS;
      case 'late': return `The server’s boxes take ${f(lastLateAge)} ms, over the ${MAX_AGE_MS} ms limit, so this tab’s own object model is back on. One frame every ${PROBE_MS / 1000} s keeps asking.`;
      case 'lost': return `The GPU server stopped answering, so this tab’s own object model is back on. One frame every ${PROBE_MS / 1000} s keeps asking.`;
      case 'loading': return 'The server’s detector is still loading; this tab’s own object model runs meanwhile.';
      case 'unsuited': return unsuited();
      case 'idle': return 'On. Nothing is being analysed now: start the camera or a video, or press Run, and the server’s boxes take over from this tab’s object model.';
      default: return '';
    }
  }
  function tagWords(st, t) {
    switch (st) {
      case 'serving': { const a = ageNow(t); return a == null ? `Objects from the GPU server · its last boxes are over ${MAX_AGE_MS} ms old: none shown` : `Objects from the GPU server · ${Math.round(a)} ms old`; }
      case 'late': return `Objects: this tab · the server’s take ${Math.round(lastLateAge)} ms (limit ${MAX_AGE_MS})`;
      case 'lost': return 'Objects: this tab · the GPU server is not answering';
      case 'loading': return 'Objects: this tab · the server’s detector is loading';
      case 'unsuited': return 'Objects: this tab';
      default: return 'Objects: this tab, until the server’s boxes come';
    }
  }

  const CSS = `
.mantis-cloud-tag { position: absolute; left: 8px; top: 6px; z-index: 5; pointer-events: none; font: 600 11px/1.4 var(--f-mono, ui-monospace, monospace);
  color: #E5E7EB; background: rgba(14,16,19,.78); padding: 2px 7px; border-radius: 4px; white-space: nowrap; }
.mantis-cloud-tag.serving { color: ${INK}; background: ${COLOR}; }
.mantis-cloud-row { display: grid; gap: 4px; font-size: 13px; border-top: 1px dashed var(--line, #e5e2db); padding-top: 8px; }
.mantis-cloud-row label { display: flex; gap: 8px; align-items: center; font-weight: 600; cursor: pointer; }
.mantis-cloud-row .mantis-cloud-note { color: var(--ink-2, #5a5a5a); }
.mantis-cloud-row .mantis-cloud-note.err { color: var(--bad, #b91c1c); }
.mantis-cloud-row .mantis-cloud-nums { font: 12.5px var(--f-mono, ui-monospace, monospace); color: var(--ink-2, #5a5a5a); }
.mantis-cloud-perf { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; border-top: 1px dashed var(--line, #e5e2db); padding-top: 6px; }
.mantis-cloud-perf .pft b { color: #0E7490; }
.mantis-cloud-perf[hidden], .mantis-cloud-perfnote[hidden] { display: none; }
.mantis-cloud-perfnote { margin: 0; font-size: 12px; color: var(--ink-2, #5a5a5a); }
@media (max-width: 640px) { .mantis-cloud-perf { grid-template-columns: repeat(2, minmax(0, 1fr)); } }`;
  let styled = false;
  function style() { if (styled) return; styled = true; const s = document.createElement('style'); s.id = 'mantis-cloud-style'; s.textContent = CSS; document.head.append(s); }

  /* The tag on the video: where the boxes come from, and how old they are. */
  let tag = null, tagSaid = '';
  function tagText(st, t) {
    const v = page(() => view, null), stage = v && v.parentElement;
    if (!stage) return;
    style();
    if (!tag) { tag = document.createElement('div'); tag.id = 'mantisCloudTag'; tag.className = 'mantis-cloud-tag'; tag.setAttribute('role', 'status'); }
    if (tag.parentElement !== stage) stage.append(tag);
    const words = tagWords(st, t);
    if (words !== tagSaid) { tagSaid = words; tag.textContent = words; tag.classList.toggle('serving', st === 'serving'); }
  }
  function clearTag() { if (tag) tag.remove(); tagSaid = ''; }

  /* The switch, beside the GPU server's overlay switch in the agent panel. */
  let row = null, box = null, words = null, msg = null, nums = null;
  function ui() {
    const link = Mantis.link;
    if (!row && link && link.extras) {
      style();
      box = document.createElement('input'); box.type = 'checkbox'; box.id = 'mantisCloudOn';
      box.addEventListener('change', () => set(box.checked));
      const lab = document.createElement('label'); words = document.createElement('span'); lab.append(box, words);
      msg = document.createElement('div'); msg.className = 'mantis-cloud-note'; msg.id = 'mantisCloudNote';
      nums = document.createElement('div'); nums.className = 'mantis-cloud-nums'; nums.id = 'mantisCloudNums';
      row = document.createElement('div'); row.className = 'mantis-cloud-row'; row.id = 'mantisCloudRow'; row.append(lab, msg, nums);
      link.extras.append(row);
    }
    if (!row) return;
    const other = $('mantisRemoteRow');                                     // right under the overlay's switch
    if (other && other.parentElement === row.parentElement && other.nextElementSibling !== row) other.after(row);
    const o = offer(), st = judge(now()), info = linkInfo();
    words.textContent = info && !info.gpu ? 'Objects on the server (it reports no GPU)' : 'Objects on the GPU server';
    box.checked = on; box.disabled = !on && !o.ok;
    const say = on ? message(st) : note || (o.ok ? 'Your server finds the objects instead of this tab, so this tab’s object model rests and each frame takes less time. ' + KEEPS : o.why);
    msg.textContent = say;
    msg.classList.toggle('err', on ? st === 'lost' || st === 'late' : !!note || !o.ok);
  }
  const f0 = v => (v == null ? '–' : String(Math.round(v)));
  const f1 = v => (v == null ? '–' : v < 10 ? v.toFixed(1) : v.toFixed(0));
  let perf = null, perfNote = null;
  function readout() {
    const s = stats();
    if (nums) nums.textContent = !on ? '' : `boxes ${f0(s.age_shown_ms)} ms old when used (network ${f0(s.network_ms)} ms, ${f1(s.results_per_s)} a second) · ` +
      `this tab ${f0(s.frame_ms_cloud)} ms a frame; ${f0(s.frame_ms_local)} ms with its own object model`;
    const tiles = document.querySelector('#s1Perf .pftiles');
    if (tiles && !perf) {
      style();
      const tile = (id, label, tip) => { const d = document.createElement('div'); d.className = 'pft'; d.title = tip; const b = document.createElement('b'); b.id = id; b.textContent = '–'; const i = document.createElement('i'); i.textContent = 'ms'; const sm = document.createElement('small'); sm.id = id + 'L'; sm.textContent = label; d.append(b, i, sm); return d; };
      perf = document.createElement('div'); perf.className = 'mantis-cloud-perf'; perf.id = 'mantisCloudPerf'; perf.hidden = true;
      perf.append(tile('mcAge', 'Objects: age of the server’s boxes', 'How old the boxes in use are: from grabbing the frame to now (median over the page’s frames). Older than ' + MAX_AGE_MS + ' ms: dropped.'),
                  tile('mcTrip', 'GPU server: round trip', 'From sending a frame to having its boxes back: the network both ways plus the server, as the browser timed it (median of the last 30)'),
                  tile('mcFrame', 'This tab, a frame: server’s objects', 'This tab’s average time a frame while the server’s boxes stand in for its object model'),
                  tile('mcOwn', 'This tab, a frame: its own objects', 'This tab’s average time a frame with its own object model, with the other settings as they are now'));
      perfNote = document.createElement('p'); perfNote.className = 'mantis-cloud-perfnote'; perfNote.id = 'mantisCloudPerfNote'; perfNote.hidden = true;
      const after = $('mantisRemotePerf') && $('mantisRemotePerf').parentElement === tiles.parentElement ? $('mantisRemotePerf') : tiles;
      after.insertAdjacentElement('afterend', perf); perf.insertAdjacentElement('afterend', perfNote);
    }
    if (perf) {
      perf.hidden = perfNote.hidden = !on;
      if (on) {
        $('mcAge').textContent = s.state === 'serving' ? f0(s.age_shown_ms) : '–'; $('mcTrip').textContent = s.state === 'serving' ? f0(s.network_ms != null ? s.network_ms : s.round_trip_ms) : '–';
        $('mcFrame').textContent = f1(s.frame_ms_cloud); $('mcOwn').textContent = f1(s.frame_ms_local);
        $('mcAgeL').textContent = s.state === 'serving' ? `Objects: age of the server’s boxes · ${f1(s.results_per_s)} a second` : 'Objects: from this tab now';
        $('mcOwnL').textContent = `This tab, a frame: its own objects${s.objects_ms_local != null ? ` (model ${f1(s.objects_ms_local)})` : ''}`;
        perfNote.textContent = s.state === 'serving'
          ? `Objects come from the GPU server (${s.model || 'its detector'}${s.backend ? ', ' + s.backend : ''}) and this tab’s object model rests` +
            (s.saved_ms != null ? `: ${Math.abs(s.saved_ms).toFixed(1)} ms ${s.saved_ms >= 0 ? 'less' : 'more'} a frame on average.` : '.') +
            ` Boxes are held between answers and moved on by their last speed; older than ${MAX_AGE_MS} ms they are dropped (so far ${s.late + s.expired}).` +
            (s.tab_delay_ms != null && s.tab_delay_ms > 100 ? ` This tab reads each answer about ${Math.round(s.tab_delay_ms)} ms after it arrives: its other models keep it busy.` : '')
          : message(s.state);
      }
    }
  }

  setInterval(() => {
    sample();
    if (!on) return;
    if (page(() => Mantis.remote.stats().on, false)) { stop('Off: the comparison overlay (“Detect on the GPU server”) is on, and it keeps this tab’s object model running beside the server’s.'); return; }
    const t = now(), st = judge(t);
    if (st !== lastState) { lastState = st; ui(); }
    if (st === 'idle') clearTag();
    else if (st !== 'serving') tagText(st, t);                              // a slow page still says where its objects come from
    readout();
  }, 500);

  Mantis.cloud = { set, stats, take, offer, predict, MAX_AGE_MS, FADE_MS, FALLBACK_MS, PROBE_MS, IN_FLIGHT };
  function start() {
    ui();
    // the overlay switched on by hand: it compares the two, so this one goes off
    document.addEventListener('change', e => { if (on && e.target && e.target.id === 'mantisRemoteOn' && e.target.checked) stop('Off: the comparison overlay (“Detect on the GPU server”) is on, and it keeps this tab’s object model running beside the server’s.'); });
    if (Mantis.link && Mantis.link.on) Mantis.link.on('change', s => {
      if (on && !s.connected) stop('The agent was disconnected, so this tab’s own object model is back on.');
      else if (on && s.url !== server) stop('This page now uses another server, so frames stopped going to the last one. Turn this on again to use the new one.');
      ui();
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
