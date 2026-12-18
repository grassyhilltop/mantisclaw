/* MantisClaw actions: the list of things an agent may do on this page, and the code that does them.

   Mantis.actions.manifest()            the list (name, description, group, params) sent to the language model
   Mantis.actions.run(name, args)       checks the call, then operates the page's own control; -> {ok, detail, target}
   Mantis.actions.targetFor(name, args) the control a cursor should point at
   Mantis.actions.state()               what the page is doing now, small enough to send with every request
   Mantis.actions.frame(maxWidth)       the current camera frame as base64 JPEG
   Mantis.actions.check(name, args)     the verdict alone, {allow, rule, reason}, in the guard's own words

   Every action presses a control that Fast Eyes already has, the way a person would: a checkbox is set and its
   input and change events fire, a button is clicked. Nothing here navigates, opens a link, reads a file or runs text
   as code. Not offered on purpose: arming the real arm (Fast Eyes needs two real clicks for it), screen sharing, file
   pickers and every field that takes an address.

   run() checks each call with the same rules, in the same order and words, as the server's guard (guard/guard.py):
   a call the guard would refuse is refused here too, even if it reaches the page some other way. Actions run one at
   a time, in the order asked; a stop of the arm never waits its turn. After each one the window gets a
   "mantis:action" event ({name, ok}), which link.js uses to tell a connected server how the page stands. */
(function () {
  'use strict';
  const Mantis = window.Mantis = window.Mantis || {};
  const $ = id => document.getElementById(id);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  /* Fast Eyes keeps its state in top-level let/const of its own script: visible here by name, not on window. A name
     that is missing (the page changed, or its script stopped early) reads as the fallback instead of throwing. */
  const page = (read, fallback) => { try { const v = read(); return v === undefined ? fallback : v; } catch (e) { return fallback; } };

  /* ---- the same rules as the guard ---- */
  const SAFE = /^[A-Za-z0-9 _-]+$/;
  const POLICY = { max_text_length: 40,
    never: ['url', 'navigate', 'browse', 'fetch', 'download', 'upload', 'eval', 'exec', 'shell', 'script', 'install',
            'delete', 'submit', 'login', 'password', 'pay', 'purchase', 'email', 'record', 'share'] };
  const isNum = v => typeof v === 'number' && isFinite(v);
  const bytes = s => new TextEncoder().encode(s).length;
  function policy() {                                  // the copy above; a connected server's policy can add to it, never take away
    const p = page(() => Mantis.link.status.info.policy, null) || {};
    const more = Array.isArray(p.never) ? p.never.filter(w => typeof w === 'string' && w && !POLICY.never.includes(w)) : [];
    const len = isNum(p.max_text_length) && p.max_text_length > 0 ? Math.floor(p.max_text_length) : POLICY.max_text_length;
    return { never: POLICY.never.concat(more), max_text_length: Math.min(POLICY.max_text_length, len) };
  }
  function check(name, args) {
    const no = (rule, reason) => ({ allow: false, rule, reason });
    const pol = policy();
    if (typeof name !== 'string' || !name) return no('G1', 'the call has no action name');
    for (const w of pol.never) if (typeof w === 'string' && w && name.toLowerCase().includes(w.toLowerCase())) return no('G2', `actions named like '${w}' are never allowed`);
    const action = ACTIONS.find(a => a.name === name);
    if (!action) return no('G1', `'${name}' is not an action this page offers`);
    const params = paramsOf(action);
    if (args === null || args === undefined) args = {};
    if (typeof args !== 'object' || Array.isArray(args)) return no('G5', 'the arguments are not an object');
    for (const k of Object.keys(args)) if (!Object.prototype.hasOwnProperty.call(params, k)) return no('G3', `'${name}' has no argument '${k}'`);
    for (const [pname, spec] of Object.entries(params)) {
      const v = args[pname];
      if (v === null || v === undefined) { if (spec.optional === true) continue; return no('G4', `'${name}' needs the argument '${pname}'`); }
      if (spec.type === 'boolean') { if (typeof v !== 'boolean') return no('G5', `'${pname}' must be true or false`); }
      else if (spec.type === 'number') {
        if (!isNum(v)) return no('G5', `'${pname}' must be a number`);
        if ((isNum(spec.min) && v < spec.min) || (isNum(spec.max) && v > spec.max)) return no('G6', `'${pname}' is outside the range the page allows`);
        if (spec.integer === true && Math.floor(v) !== v) return no('G6', `'${pname}' must be a whole number`);
      } else if (spec.type === 'enum') {
        if (typeof v !== 'string') return no('G5', `'${pname}' must be one of the listed words`);
        if (!(Array.isArray(spec.values) && spec.values.includes(v))) return no('G7', `'${pname}' is not one of the values the page lists`);
      } else if (spec.type === 'string') {
        if (typeof v !== 'string') return no('G5', `'${pname}' must be text`);
        if (!v || bytes(v) > pol.max_text_length || !SAFE.test(v)) return no('G8', `'${pname}' must be short plain words (no links, paths or symbols)`);
      } else return no('G5', `'${pname}' has a type the guard does not know`);
    }
    return { allow: true, rule: 'G0', reason: 'allowed' };
  }

  /* ---- operating a control the way a person would ---- */
  class Refuse extends Error {}                         // the page cannot do it now; the message is shown to the person
  const fire = (el, type) => el.dispatchEvent(new Event(type, { bubbles: true }));
  function need(id) { const el = $(id); if (!el) throw new Refuse(`This page has no control "${id}" (Fast Eyes changed).`); return el; }
  function setCheck(id, on) {
    const el = need(id);
    if (el.checked === on) return false;
    if (el.disabled) throw new Refuse(el.title || 'That switch cannot be changed right now.');
    el.checked = on; fire(el, 'input'); fire(el, 'change'); return true;
  }
  function setValue(id, value) {                        // a select or a slider
    const el = need(id), v = String(value);
    if (el.disabled) throw new Refuse(el.title || 'That control cannot be changed right now.');
    if (el.tagName === 'SELECT') {
      const o = [...el.options].find(x => x.value === v);
      if (!o) throw new Refuse('That choice is not in the list on this page.');
      if (o.disabled) throw new Refuse('That choice is not available here.');
    }
    if (el.value === v) return false;
    el.value = v; fire(el, 'input'); fire(el, 'change'); return true;
  }
  function press(id) {
    const el = need(id);
    if (el.disabled) throw new Refuse(el.title || `“${el.textContent.trim()}” cannot be pressed right now.`);
    el.click(); return el;
  }
  async function until(test, ms, step = 100) { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (page(test, false)) return true; await sleep(step); } return !!page(test, false); }
  const shown = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  /* The first of these that is on screen; else the nearest shown ancestor of the first (a card, a section). */
  function visible(...ids) {
    const els = ids.map(id => (typeof id === 'string' ? $(id) : id)).filter(Boolean);
    for (const el of els) { if (shown(el)) return el; const lab = el.closest && el.closest('label'); if (shown(lab)) return lab; }
    for (let el = els[0]; el; el = el.parentElement) if (shown(el)) return el === document.body || el === document.documentElement ? null : el;
    return null;
  }
  const short = (s, n = 180) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const errText = id => { const e = $(id); return e && e.classList.contains('err') ? short(e.textContent) : ''; };

  /* ---- what the page is doing ---- */
  const section = () => page(() => active, 'main');                      // 'yt': section 1 (the live view); 'main': section 2 (the robot view)
  /* The live view has the analysis, or is taking it over. The page opens section 1's stream first, waits for its first
     picture (up to 4 s), then starts its models (yt.running) and only then moves `active`; and section 1 never keeps a
     stream open while section 2 has the analysis. */
  const liveNow = () => section() === 'yt' || page(() => !!yt.running, false) || liveOpen();
  const liveStarting = () => section() !== 'yt' && liveOpen();
  const liveOpen = () => page(() => !!(yt.stream && yt.stream.active), false);
  const liveRuns = () => page(() => !!(yt.running && active === 'yt' && running), false);
  const robotSrc = () => page(() => mainSrc.kind, null);
  const robotRuns = () => page(() => !!(active === 'main' && running && mainSrc.kind), false);
  const armMod = () => page(() => arm.mod, null);
  const motion = () => { const m = armMod(); return m ? page(() => m.motionState(), {}) || {} : {}; };
  const realArmBusy = () => { const s = motion(); return !!(s.armed || s.arming || s.pending); };
  const ARMED = 'The real arm is armed. The agent only stops it; release the arm to use the other controls.';
  /* The arm's skills that do something on the simulated arm (the only arm the agent moves). Left out of arm.js' list:
     look_around and explore (the page plays them on the real arm only), go_home (the pose the real arm was armed in:
     there is none without arming), verify and follow (on the drawn arm they only repeat look_at's aim). */
  const SKILLS = ['pick_up', 'look_at', 'put_down', 'find', 'open_gripper', 'stop'];
  const NEEDS_TARGET = ['pick_up', 'look_at', 'find'];
  const PEOPLE = { stick_figures: 'stick', depth_skeleton: 'depth', body_mesh: 'mesh' };              // #wPeople
  const VIEWS = { from_camera: 'camera', from_behind: 'behind', from_above: 'top' };                   // #wViewMode
  const LABELS = { on_hover: 'hover', always: 'always', off: 'off' };                                  // #wLabels
  const keyOf = (map, v) => Object.keys(map).find(k => map[k] === v) || v;
  const yes = (detail, target) => ({ ok: true, detail, target: target || null });
  const no = (detail, target) => ({ ok: false, detail, target: target || null });
  const onOff = on => (on ? 'on' : 'off');

  /* ---- the actions ---- */
  const T = { boolean: d => ({ type: 'boolean', description: d }) };
  const ACTIONS = [
    { name: 'start_camera', group: 'camera', description: 'Turn the webcam on and start the live view.',
      params: { where: { type: 'enum', values: ['live_view', 'robot_view'], optional: true, description: 'live_view unless the robot arm is wanted' } },
      target: a => visible(a.where === 'robot_view' ? 's2Cam' : 's1Cam'),
      async run({ where }) {
        if (where === 'robot_view') {
          const on = () => robotSrc() === 'cam' && page(() => !!stream, false);
          if (on() && robotRuns()) return yes('The webcam is already on in the robot view.', visible('s2Cam'));
          const b = press('s2Cam');
          if (!await until(on, 20000)) return no(errText('status') || 'The webcam did not start. Allow the camera in the browser if it asks.', b);
          return yes(robotRuns() ? 'The webcam is on in the robot view.' : 'The webcam is on in the robot view. The models are loading.', b);
        }
        const on = () => yt.mode === 'cam' && liveOpen();
        if (page(on, false) && liveRuns()) return yes('The webcam is already on.', visible('s1Cam'));
        const b = press('s1Cam');
        if (!await until(() => on() || !!errText('ytStatus'), 20000) || !page(on, false)) return no(errText('ytStatus') || 'The webcam did not start. Allow the camera in the browser if it asks.', b);
        await until(() => yt.running || !liveOpen() || !!errText('ytStatus'), 8000);      // the page waits for the first picture, then starts its models
        if (!page(on, false)) return no(errText('ytStatus') || 'The webcam stopped again.', b);
        return yes(liveRuns() ? 'The webcam is on.' : 'The webcam is on. The models are loading.', b);
      } },
    { name: 'pause_or_resume', group: 'camera', description: 'Pause the models or start them again. The camera stays on.',
      params: { to: { type: 'enum', values: ['pause', 'resume'], optional: true, description: 'leave out to switch between the two' } },
      target: () => visible(pauseButton() || 'btnYt'),
      async run({ to }) {
        const id = pauseButton();
        if (!id) return no('Nothing is running. Start the camera first.', visible('s1Cam'));
        const runs = () => (id === 'btnYt' ? page(() => !!yt.running, false) : robotRuns());
        const was = runs();
        if (to === 'pause' && !was) return yes('Already paused.', visible(id));
        if (to === 'resume' && was) return yes('Already running.', visible(id));
        const b = press(id);
        await until(() => runs() !== was, 3000);
        if (runs() === was) return no(errText(id === 'btnYt' ? 'ytStatus' : 'status') || 'That did not change anything.', b);
        return yes(was ? 'Paused. The camera stays on.' : 'Running again.', b);
      } },
    { name: 'stop_camera', group: 'camera', description: 'Turn the camera off.', params: {},
      target: () => visible(page(() => !!(yt.stream || yt.held), false) ? 'ytStop' : 'btnStop', 'ytStop'),
      async run() {
        const live = page(() => !!(yt.stream || yt.held), false), robot = !!robotSrc();
        if (!live && !robot) return yes('No camera was on.', visible('ytStop'));
        let b = null;
        if (live) b = press('ytStop');
        if (robot) b = press('btnStop');
        await until(() => !yt.stream && !yt.held && !mainSrc.kind, 2000);
        return yes('The camera is off.', b);
      } },

    { name: 'set_objects', group: 'detect', description: 'Object boxes (cups, chairs, phones and so on) on or off.', params: { on: T.boolean() },
      target: () => visible('s1Det'),
      async run({ on }) {
        if (robotRuns()) return no('Object boxes can only be switched in the live view (section 1). The robot view always shows them.', visible('s1Det'));
        setCheck('s1Det', on);
        // the page skips its object detector only while the live view runs with the 3D view on (and never on a shared screen)
        const works = on || !liveRuns() || page(() => world.ready && yt.mode !== 'screen', false);
        return yes(works ? `Object boxes are ${onOff(on)}.` : 'The Objects switch is off, but the page keeps drawing boxes while the 3D view is off or a screen is shared.', visible('s1Det'));
      } },
    { name: 'set_depth', group: 'detect', description: 'Depth on or off: the room as 3D points, people at their real distance.', params: { on: T.boolean() },
      target: () => visible(robotRuns() ? 'wDepth' : 's1Depth'),
      async run({ on }) {
        const id = robotRuns() ? 'wDepth' : 's1Depth';                  // section 1's switch drives the World view card's, except while section 2 runs
        setCheck(id, on);
        if (need('wDepth').checked !== on && id === 's1Depth') setCheck('wDepth', on);
        return yes(on ? 'Depth is on. The depth model loads the first time (about 50 MB).' : 'Depth is off.', visible(id));
      } },
    { name: 'set_hands', group: 'detect', description: 'Hand and finger tracking on or off.', params: { on: T.boolean() },
      target: () => visible('s1Hands'),
      async run({ on }) { setCheck('s1Hands', on); return yes(`Hand tracking is ${onOff(on)}.`, visible('s1Hands')); } },
    { name: 'set_mirror', group: 'detect', description: 'Show the webcam picture as a mirror, or as the camera sees it.', params: { on: T.boolean() },
      target: () => visible('s1Mirror'),
      async run({ on }) { setCheck('s1Mirror', on); return yes(on ? 'The picture is mirrored.' : 'The picture is as the camera sees it.', visible('s1Mirror')); } },
    { name: 'set_text_reading', group: 'detect', description: 'Reading text in the picture (signs, labels) on or off.', params: { on: T.boolean() },
      target: () => visible(robotRuns() ? ocrButton(true) : 's1Ocr'),
      async run({ on }) {
        if (robotRuns()) {                                              // section 2: the OCR card's own buttons (C: cached, or Off)
          const b = ocrButton(on);
          if (!b) throw new Refuse('This page has no text reading buttons (Fast Eyes changed).');
          if (page(() => (ocr.mode !== 'off') !== on, true)) b.click();
          return yes(`Text reading is ${onOff(on)}.`, visible(b));
        }
        setCheck('s1Ocr', on);
        return yes(liveRuns() ? `Text reading is ${onOff(on)}.` : `Text reading will be ${onOff(on)} when the webcam runs.`, visible('s1Ocr'));
      } },
    { name: 'set_confidence', group: 'detect', description: 'How sure a detection must be to show. Higher shows fewer boxes.',
      params: { value: { type: 'number', min: 0.05, max: 0.95, description: '0.05 to 0.95; the page starts at 0.6' } },
      target: () => visible('s1Conf'),
      async run({ value }) {
        const v = Math.min(0.95, Math.max(0.05, Math.round(value / 0.05) * 0.05));   // the slider moves in steps of 0.05
        setValue('s1Conf', v.toFixed(2).replace(/0$/, ''));
        if (Math.abs(parseFloat(need('conf').value) - v) > 0.001) return no('The confidence did not change.', visible('s1Conf'));
        return yes(`Confidence is ${v.toFixed(2)}.`, visible('s1Conf'));
      } },

    { name: 'find_things', group: 'find', description: 'Look only for the things you name, such as cup or red ball. Up to 4.',
      params: { thing: { type: 'string', description: 'one thing in plain words, for example cup' },
                thing2: { type: 'string', optional: true, description: 'another thing' }, thing3: { type: 'string', optional: true, description: 'another thing' },
                thing4: { type: 'string', optional: true, description: 'another thing' } },
      target: () => visible('prompts', 'model'),
      async run(a) {
        const list = [...new Set([a.thing, a.thing2, a.thing3, a.thing4].filter(Boolean).map(s => s.replace(/_/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()).filter(Boolean))];
        if (!list.length) return no('Say what to look for, for example cup.', visible('model'));
        const text = list.join(', '), box = need('prompts'), sel = need('model');
        const had = page(() => prompts.length > 0, false), enc = page(() => !!textSess, false), loaded = page(() => modelKey === 'prompt', false);
        if (sel.disabled) throw new Refuse(sel.title || 'The detector cannot be changed right now.');
        box.value = text; fire(box, 'input'); fire(box, 'change');           // typed into "What to find"
        if (loaded && sel.value === 'prompt') findWhenReady(text, enc);      // already finding named things: the Find button
        else if (sel.value === 'prompt' && findLoading()) findWhenReady(text, false);   // the switch below, from an earlier request, is still downloading
        else {
          // the Detector card's "Type what to find". With no prompts yet the page reads the box as it switches; else Find
          if (sel.value === 'prompt') fire(sel, 'change'); else setValue('model', 'prompt');
          if (!enc) findLoad = performance.now();
          if (had) findWhenReady(text, enc);
        }
        return yes(`Looking for: ${text}.` + (enc ? '' : ' The first time this downloads a text model (127 MB), so it can take a minute.'), visible('prompts', 'model'));
      } },
    { name: 'show_everything', group: 'find', description: 'Stop looking for named things: detect all everyday objects again.', params: {},
      target: () => visible('model'),
      async run() {
        const screen = page(() => (active === 'yt' ? yt.mode === 'screen' : !!mainSrc.kind && mainSrc.kind !== 'cam'), false) || page(() => !!still && !mainSrc.kind && active === 'main', false);
        const want = screen ? 'ui' : 'stock', sel = need('model');           // screens get the buttons model, as the page itself chooses
        if (sel.value === want && page(() => modelKey === want, false)) return yes(screen ? 'Already finding buttons on the screen.' : 'Already showing all everyday objects.', visible('model'));
        if (!setValue('model', want)) fire(sel, 'change');                   // the menu said so already, the loaded model did not
        return yes(screen ? 'Finding buttons on the screen again.' : 'Showing all everyday objects again.', visible('model'));
      } },

    { name: 'set_world_view', group: 'world', description: 'The live 3D view of the scene, on or off.', params: { on: T.boolean() },
      target: () => visible('worldOn'),
      async run({ on }) {
        setCheck('worldOn', on);
        if (!on) return yes('The 3D view is off.', visible('worldOn'));
        await until(() => world.ready || !!errText('status'), 1500);
        return page(() => world.ready, false) ? yes('The 3D view is on.', visible('worldOn')) : yes('The 3D view is loading.', visible('worldOn'));
      } },
    { name: 'set_people_style', group: 'world', description: 'How people are drawn in 3D: stick figures, depth skeleton or body mesh.',
      params: { style: { type: 'enum', values: Object.keys(PEOPLE) } },
      target: () => visible('wPeople', 'worldOn'),
      async run({ style }) {
        // the body mesh runs on WebGPU only: without it the page would try, fail and drop back by itself, so it is not started
        if (style === 'body_mesh' && (!navigator.gpu || page(() => backend === 'wasm', false))) return no('The body mesh needs WebGPU, and this page is running without it. Stick figures and the depth skeleton work here.', visible('wPeople', 'worldOn'));
        setValue('wPeople', PEOPLE[style]);
        if (style === 'body_mesh' && page(() => world.ready, false)) {      // the page drops back within a second or two when the mesh cannot load
          await until(() => $('wPeople').value !== 'mesh' || ['ready', 'failed'].includes(world.mod.stats().meshState), 4000, 250);
          if (need('wPeople').value !== 'mesh') return no(short(($('wPeopleNote') || {}).textContent) || 'The body mesh could not start here; the page went back to another style.', visible('wPeople'));
        }
        const say = { stick_figures: 'People are drawn as stick figures.', depth_skeleton: 'People are drawn as depth skeletons.', body_mesh: 'People are drawn as a body mesh. It downloads 83 MB the first time.' }[style];
        return yes(say + worldOffNote(), visible('wPeople', 'worldOn'));
      } },
    { name: 'set_view', group: 'world', description: 'Where the 3D view looks from: the camera, behind and above, or straight above.',
      params: { view: { type: 'enum', values: Object.keys(VIEWS) } },
      target: () => visible('wViewMode', 'worldOn'),
      async run({ view }) {
        setValue('wViewMode', VIEWS[view]);
        return yes({ from_camera: 'The 3D view looks from the camera.', from_behind: 'The 3D view looks from behind and above.', from_above: 'The 3D view looks from above.' }[view] + worldOffNote(), visible('wViewMode', 'worldOn'));
      } },
    { name: 'set_labels', group: 'world', description: 'Name labels in the 3D view: on hover, always, or off.',
      params: { labels: { type: 'enum', values: Object.keys(LABELS) } },
      target: () => visible('wLabels', 'worldOn'),
      async run({ labels }) {
        setValue('wLabels', LABELS[labels]);
        return yes({ on_hover: 'Labels in 3D show on hover.', always: 'Labels in 3D always show.', off: 'Labels in 3D are off.' }[labels] + worldOffNote(), visible('wLabels', 'worldOn'));
      } },
    { name: 'set_stop_zone', group: 'world', description: 'Show or hide the stop zone box in the 3D view. Display only.', params: { on: T.boolean() },
      target: () => visible('wZoneOn', 'worldOn'),
      async run({ on }) { setCheck('wZoneOn', on); return yes((on ? 'The stop zone is shown. It is a picture only: it stops nothing.' : 'The stop zone is hidden.') + worldOffNote(), visible('wZoneOn', 'worldOn')); } },

    { name: 'arm_skill', group: 'arm', description: 'Make the simulated robot arm do one skill, such as pick_up a cup. Never the real arm.',
      params: { skill: { type: 'enum', values: SKILLS },
                target: { type: 'string', optional: true, description: 'the thing to act on, in plain words, for example cup; needed for pick_up, look_at, find' } },
      target: () => visible('skPick', 'skGo', 'armOn', 'worldOn'),
      run: armSkill },
    { name: 'arm_stop', group: 'arm', description: 'Stop the robot arm now.', params: {}, whenArmed: true, urgent: true,
      target: () => visible('skStop', 'armedStop', 'askCard'),
      run: armStop },
  ];
  /* Stop: the Ask row's Stop (it ends a plan that is playing, and holds the real arm if a person armed it), and, while
     the real arm is armed or arming, the red bar's STOP as well (it also cancels an arming). Never waits its turn. */
  async function armStop() {
    const moving = page(() => !!(SK.run || SK.sim), false) || realArmBusy();
    const b = press('skStop'), bar = $('armedStop');
    if (realArmBusy() && bar && shown(bar) && !bar.disabled) bar.click();
    return yes(moving ? 'Stopped.' : 'Nothing was moving.', visible(b));
  }
  /* The parameters as the manifest lists them. Once the page's arm has loaded, arm_skill offers only the skills it has. */
  function paramsOf(a) {
    if (a.name !== 'arm_skill') return a.params;
    const live = page(() => Object.keys(arm.mod.SKILLS), null);
    const values = live && live.length ? SKILLS.filter(k => live.includes(k)) : SKILLS;
    return values.length === SKILLS.length ? a.params : { ...a.params, skill: { ...a.params.skill, values } };
  }
  function pauseButton() {                               // the Run / Pause button of whichever section has something open
    if (liveNow() && liveOpen()) return 'btnYt';
    if (robotSrc()) return 'btnRun';
    return liveOpen() ? 'btnYt' : null;
  }
  const ocrButton = on => document.querySelector(`#modeSeg button[data-mode="${on ? 'C' : 'off'}"]`);
  const worldOffNote = () => (page(() => world.on, false) ? '' : ' It shows once the 3D view is on.');
  /* find_things, after the first time: the page's Find button, pressed only once its text model is loaded (pressing it
     while that model downloads would start a second download). */
  let findSeq = 0, findLoad = 0;
  const findLoading = () => findLoad > 0 && performance.now() - findLoad < 600000 && !page(() => !!textSess, false) &&
    !/Could not load the model|Text prompts failed/.test(errText('status') + errText('ytStatus'));
  async function findWhenReady(text, ready) {
    const seq = ++findSeq;
    if (!ready && !await until(() => !!textSess, 600000, 500)) return;
    if (seq !== findSeq || need('prompts').value !== text) return;       // a newer request, or someone typed something else
    if (page(() => prompts.join(', ') === text && (modelKey !== 'prompt' || names.join(', ') === text), false)) return;
    press('btnFind');
  }

  /* arm_skill: the page's own "Ask the arm" path by hand: Skill, Target, "Plan this", then "Do it". Only ever on the
     drawn arm: with the real arm armed, arming, or its angles coming from USB or a feed, nothing is pressed. */
  async function armSkill({ skill, target }) {
    const said = [];
    if (skill === 'stop') return armStop();
    if (realArmBusy()) return no(ARMED, visible('armedStop', 'skStop'));
    if (need('armSrc').value !== 'sim') return no('The arm on this page follows the real arm now. The agent only moves the simulated one: set Joint angles to Simulated.', visible('armSrc', 'armOn'));
    const wants = NEEDS_TARGET.includes(skill) || (skill === 'put_down' && !!target);
    if (wants && !target) return no(`Say what to ${skill.replace('_', ' ')}, for example the cup.`, visible('skPick', 'armOn'));
    // the arm is drawn in section 2's 3D view, and things to act on come from section 2's webcam
    if (section() !== 'main' || (wants && !robotSrc())) { press('s2Cam'); said.push('started the webcam in the robot view'); }
    else if (wants && !robotRuns()) { press('btnRun'); said.push('started the robot view again'); }
    if (said.length && !await until(() => section() === 'main' && (!wants || robotRuns()), 60000)) return no(errText('status') || 'The robot view is still starting. Try again in a moment.', visible('s2Cam'));
    if (!page(() => world.on, false)) { setCheck('worldOn', true); said.push('turned the 3D view on'); }
    if (!await until(() => world.ready && !!world.mod, 90000, 200)) return no(errText('status') || 'The 3D view is still loading. Try again in a moment.', visible('worldOn'));
    if (!need('armOn').checked) { setCheck('armOn', true); said.push('turned the arm on'); }
    if (!await until(() => !!arm.mod && arm.mod.stats().ready, 60000, 200)) return no(short($('armStatus') && $('armStatus').textContent) || 'The arm is still loading. Try again in a moment.', visible('armOn'));
    const src = page(() => arm.mod.stats().src, '');
    if (src !== 'sim' && src !== 'manual') return no('The arm on this page follows the real arm now. The agent only moves the simulated one.', visible('armSrc', 'armOn'));

    const skSel = need('skSkill'), tgSel = need('skTarget');
    fire(skSel, 'focus'); fire(tgSel, 'focus');                           // the page fills both lists when they get the focus
    if (![...skSel.options].some(o => o.value === skill)) return no(`The arm has no skill "${skill.replace('_', ' ')}" on this page.`, visible('skSkill'));
    let id = '';
    if (target) {
      const word = target.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
      id = await pickTarget(word, tgSel, wants);
      if (!id) return no(`I do not see ${/^(the|a|an|my) /i.test(word) ? word : 'a ' + word} near the arm. Things in view: ${things(tgSel) || 'none yet'}.`, visible('skTarget'));
    }
    setValue('skSkill', skill); setValue('skTarget', id);
    // checked again in the same breath as the clicks, so a person arming the real arm meanwhile is never overtaken
    if (realArmBusy() || need('armSrc').value !== 'sim') return no(ARMED, visible('armedStop', 'skStop'));
    press('skPick');                                                      // "Plan this"
    const st = need('skStatus'), go = need('skGo');
    if (st.classList.contains('err') || go.disabled) return no(short(st.textContent.replace(/^Chosen: /, '')) || 'The arm could not plan that.', visible('skPick'));
    go.click();                                                           // "Do it": not armed, so the drawn arm only
    // the page plays the plan pose by pose and says how it went; a long plan is left playing after 12 s
    await sleep(60);
    const done = await until(() => !SK.sim, 12000, 150);
    const bad = st.classList.contains('err'), pre = said.length ? `First I ${said.join(', ')}. ` : '';
    const text = short(st.textContent.replace(/^Drawn arm only \(not armed\): /, 'On the simulated arm: ').replace(/^Played on the drawn arm: /, 'Played on the simulated arm: ').replace(/ Arm the real arm to do it for real\.$/, ''), 220);
    if (bad) return no(pre + text, visible('skGo'));
    return yes(pre + (done ? text : `Still playing. ${text}`), visible('skGo'));
  }
  const things = sel => [...new Set([...sel.options].filter(o => o.value).map(o => o.value.replace(/ \d+\w*$/, '')))].slice(0, 8).join(', ');
  /* The scene's id for a few plain words: an id as the page lists it ("cup 12"), else the nearest thing of that kind
     (the page's own matching of kinds: "mug" is a cup). A webcam that has just started gets a few seconds to see it. */
  async function pickTarget(word, sel, wait) {
    const w = word.toLowerCase().replace(/^(the|a|an|my|some) /, '');
    const find = () => {
      fire(sel, 'focus');
      const opts = [...sel.options].filter(o => o.value);
      const exact = opts.find(o => o.value.toLowerCase() === w); if (exact) return exact.value;
      const g = page(() => world.mod.sceneGraph(), null), objs = g && g.objects ? g.objects.filter(o => opts.some(x => x.value === o.id)) : [];
      const base = page(() => arm.mod.baseWorld(), null);
      const dist = o => (base && o.position ? Math.hypot(o.position[0] - base[0], o.position[1] - base[1]) : 1e9);
      const hits = objs.filter(o => page(() => skKind(o.class, w, o.size), String(o.class).toLowerCase() === w))
        .sort((x, y) => ((x.seen && x.seen !== 'visible') - (y.seen && y.seen !== 'visible')) || dist(x) - dist(y));
      return hits.length ? hits[0].id : '';
    };
    let id = find();
    for (const end = performance.now() + 6000; !id && wait && performance.now() < end;) { await sleep(500); id = find(); }
    return id;
  }

  /* ---- the public API ---- */
  function manifest() {
    return { version: 1, page: 'fast-eyes',
      actions: ACTIONS.map(a => ({ name: a.name, description: a.description, group: a.group,
        params: JSON.parse(JSON.stringify(paramsOf(a))) })) };
  }
  function targetFor(name, args) {
    const a = ACTIONS.find(x => x.name === name);
    return a ? page(() => a.target(args && typeof args === 'object' ? args : {}), null) : null;
  }
  let queue = Promise.resolve();                         // one action at a time, in the order asked; stopping never waits
  function run(name, args) {
    const first = ACTIONS.find(x => x.name === name);
    const now = !!first && (first.urgent || (name === 'arm_skill' && !!args && args.skill === 'stop'));   // a stop, whichever way it was asked
    const job = (now ? Promise.resolve() : queue).then(async () => {
      const v = check(name, args);
      if (!v.allow) return { ok: false, detail: `Refused: ${v.reason}.`, target: null, rule: v.rule, reason: v.reason };
      const a = ACTIONS.find(x => x.name === name), clean = {};
      for (const k of Object.keys(args || {})) if (args[k] !== null && args[k] !== undefined) clean[k] = args[k];
      if (!a.whenArmed && !now && realArmBusy()) return no(ARMED, visible('armedStop', 'skStop'));
      let r;
      try { r = await a.run(clean); }
      catch (e) {
        if (e instanceof Refuse) r = no(short(e.message), targetFor(name, clean));
        else { console.error('Mantis action failed:', name, e); r = no(`That did not work: ${short(e && e.message ? e.message : e, 120)}`, targetFor(name, clean)); }
      }
      // for whoever keeps a copy of the page's state (link.js tells the connected server)
      try { window.dispatchEvent(new CustomEvent('mantis:action', { detail: { name, ok: !!r.ok } })); } catch (e) { /* nobody listening */ }
      return r;
    });
    if (!now) queue = job.then(() => {}, () => {});
    return job;
  }

  /* What the page is doing now, for the model: small (under 1,500 characters as JSON) and read from the page's own
     state each time, never remembered here. `seen` counts the boxes on the frame analysed last, by class; `fps` is the
     page's own frame rate; `loading` shows only while models are still getting ready. */
  function state() {
    const live = liveNow();
    const source = live ? page(() => ({ cam: 'webcam', screen: 'screen', tab: 'video', element: 'video', crop: 'video' })[yt.mode] || 'none', 'none')
      : page(() => ({ cam: 'webcam', screen: 'screen', video: 'video', replay: 'test screens' })[mainSrc.kind] || (still ? 'image' : 'none'), 'none');
    const runs = page(() => !!running, false), fresh = runs || source === 'image';
    const wanted = live ? page(() => !!yt.running, false) || liveStarting() : page(() => !!mainSrc.kind && !mainSrc.paused, false);   // started, and not paused
    const open = live ? liveOpen() : !!robotSrc();
    const count = list => { const n = {}; for (const [k, v] of list) n[k] = (n[k] || 0) + v; return Object.entries(n).sort((x, y) => y[1] - x[1]); };
    const top = count(fresh ? (page(() => lastFrame.dets, []) || []).map(d => [short(page(() => names[d.c], d.c), 24), 1]) : []);
    const seen = Object.fromEntries(top);
    const ws = runs ? page(() => (world.ready ? world.mod.stats() : null), null) : null;
    const fps = runs ? page(() => fpsNow(), NaN) : NaN;
    const kind = page(() => MODELS[modelKey].kind, '');
    const m = armMod(), ms = motion(), checked = (id, d) => { const e = $(id); return e ? !!e.checked : d; }, val = (id, d) => { const e = $(id); return e ? e.value : d; };
    const s = {
      view: live ? 'live' : 'robot', source, running: runs, paused: open && !wanted,
      fps: isFinite(fps) ? Math.round(fps * 10) / 10 : null,
      objects: live || !runs ? checked('s1Det', true) : true, depth: checked('wDepth', false), hands: checked('wHands', false),
      mirror: page(() => !!mirrorCam, checked('s1Mirror', true)),
      text_reading: runs ? page(() => ocr.mode !== 'off', false) : checked('s1Ocr', false),
      confidence: Math.round(parseFloat(val('conf', '0')) * 100) / 100,
      detector: kind === 'prompt' ? 'named things' : kind === 'ui' ? 'screen buttons' : kind === 'pf' ? 'everyday objects' : 'loading',
      seen: Object.fromEntries(top.slice(0, 10)),
      people: ws && isNum(ws.people) ? ws.people : (seen.person || 0),
      world_view: { on: page(() => !!world.on, false), people_style: keyOf(PEOPLE, val('wPeople', 'stick')), view: keyOf(VIEWS, val('wViewMode', 'behind')),
                    labels: keyOf(LABELS, val('wLabels', 'hover')), stop_zone: checked('wZoneOn', false) },
      arm: { on: !!m && checked('armOn', false), kind: !m ? 'off' : ['sim', 'manual'].includes(page(() => m.stats().src, 'sim')) ? 'simulated' : 'real', armed: !!(ms.armed || ms.arming),
             busy: page(() => !!(SK.run || SK.sim), false), says: short(($('skStatus') || {}).textContent, 110) },
    };
    if (wanted && !runs) s.loading = true;
    if (kind === 'prompt') s.finding = (page(() => prompts, []) || []).slice(0, 8).map(p => short(p, 24));
    const r = page(() => Mantis.remote.stats(), null);                 // the GPU server's own boxes, when frames go to it
    if (r && r.on) s.gpu_server = { detecting: true, fps: isNum(r.fps) ? r.fps : null,
      seen: Object.fromEntries(count(Object.entries(r.seen || {}).map(([k, v]) => [short(k, 24), isNum(v) ? v : 0])).slice(0, 6)) };
    const c = page(() => Mantis.cloud.stats(), null);                  // cloud mode: "seen" is the GPU server's boxes, this old
    if (c && c.on) s.objects_from = c.state !== 'serving' ? 'this tab' : isNum(c.age_ms) ? `gpu server, ${Math.round(c.age_ms)} ms old` : 'gpu server, none recent enough';
    const size = () => JSON.stringify(s).length;
    if (size() > 1400) { s.arm.says = short(s.arm.says, 40); s.seen = Object.fromEntries(top.slice(0, 5)); if (s.gpu_server) s.gpu_server.seen = {}; }
    if (size() > 1400) { s.arm.says = ''; s.seen = Object.fromEntries(top.slice(0, 2)); delete s.finding; delete s.gpu_server; delete s.objects_from; }
    return s;
  }

  /* The frame the models see now (never mirrored), at most maxWidth wide, as base64 JPEG without the "data:" prefix. */
  const shot = document.createElement('canvas');
  async function frame(maxWidth = 512) {
    const v = page(() => (active === 'yt' ? yt.video : video), null);
    let src = null, w = 0, h = 0;
    if (v && v.videoWidth && v.readyState >= 2) { src = v; w = v.videoWidth; h = v.videoHeight; }
    else { const im = page(() => (active === 'main' ? still : null), null); if (im && im.width) { src = im; w = im.width; h = im.height; } }
    if (!src) return null;
    const W = Math.max(1, Math.round(Math.min(Math.max(16, +maxWidth || 512), w))), H = Math.max(1, Math.round(h * W / w));
    shot.width = W; shot.height = H;
    try {
      shot.getContext('2d').drawImage(src, 0, 0, W, H);
      const url = shot.toDataURL('image/jpeg', 0.8), i = url.indexOf(',');
      return url.startsWith('data:image/jpeg') && i > 0 ? url.slice(i + 1) : null;
    } catch (e) { return null; }                           // a frame the browser will not let the page read
  }

  Mantis.actions = { manifest, run, targetFor, state, frame, check };
})();
