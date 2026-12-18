# MantisClaw design and interface contract

MantisClaw is the Fast Eyes camera-perception page plus an agent you can talk to. The agent can only press the page's
own controls: the page publishes a list of actions (its *manifest*), a language model picks from that list, and a guard
refuses anything that is not on it. The model runs on your own machine or on a Colab GPU that you start from a notebook.

```
 browser: MantisClaw page (GitHub Pages)                    your machine or a Colab GPU
 ┌──────────────────────────────────────────┐   HTTPS +    ┌─────────────────────────────────────────┐
 │ Fast Eyes (camera, detectors, world, arm)│   bearer     │ server/mantis_server.py                 │
 │ mantis/actions.js  manifest + executor   │ ───────────► │  /mantis/chat    words -> page actions  │
 │ mantis/link.js     connect, server calls │   token      │  guard (C++)     allowlist per call     │
 │ mantis/remote.js   cloud detector overlay│ ◄─────────── │  /mantis/detect  YOLO on the GPU        │
 │ mantis/cursor.js   the agent's cursor    │              │  /mantis/look    vision model on a frame│
 │ mantis/chat.js     type or speak         │              │  Ollama: NVIDIA Nemotron 3.5 Bolt       │
 │ mantis/agent.js    one turn, ledger      │              └─────────────────────────────────────────┘
 └──────────────────────────────────────────┘
```

## The page

`index.html` is Fast Eyes' `index.html` (copied from fast-eyes commit `4af5891`) with three additions: a
`<base href="/fast-eyes/">` so that every model, mesh, media file and module still loads from the Fast Eyes site on the
same origin (nothing heavy is copied here), the MantisClaw stylesheet, and the MantisClaw scripts loaded by absolute
path (`/mantisclaw/mantis/*.js`). Because of the base tag, in-page `#anchor` links are handled by a small click handler.
One marked branch in its object pipeline (`processFrame`) lets cloud mode stand in for the object model (below).

Everything MantisClaw adds lives under one global, `window.Mantis`.

### mantis/actions.js

```js
Mantis.actions.manifest()            // -> {version: 1, page: "fast-eyes", actions: [Action]}
Mantis.actions.run(name, args)       // -> Promise<{ok: boolean, detail: string, target: Element|null}>
Mantis.actions.targetFor(name, args) // -> Element|null   the control the cursor should fly to
Mantis.actions.state()               // -> small JSON object (under 1,500 characters when stringified)
Mantis.actions.frame(maxWidth = 512) // -> Promise<string|null>   base64 JPEG (no data: prefix) of the current frame
```

An `Action` is `{name, description, group, params}`; `params` maps a parameter name to one of

```js
{type: "boolean"}
{type: "number", min, max, integer?: true}
{type: "enum", values: ["a", "b"]}
{type: "string"}                      // short plain words only: letters, digits, space, '-' and '_', at most 40
```

each optionally with `description` and `optional: true`. Action names are `snake_case` verbs such as
`set_depth`, `set_confidence`, `find_things`, `arm_skill`. `run` checks the name and arguments itself with the same
rules as the guard (unknown action, unknown or missing argument, wrong type, out of range: refuse with
`ok: false`) and then operates the real control the way a person would: set `.checked` / `.value` and dispatch
`input` and `change`, or click the button. It never calls `eval`, never navigates, never opens links.
`state()` reports what the model needs to act sensibly: which source is running, each toggle, the confidence, the
current frame rate, counts of what is detected right now by class, people count, world view and arm status.

The first vocabulary covers: start, pause and stop the camera; objects, depth, hands, mirror, text reading on or off;
confidence; open-vocabulary "find these things"; the world view and its people style, view and labels; the stop zone;
and the simulated arm's skills (`pick_up`, `look_at`, `put_down`, `find`, `open_gripper`, `stop`).
Real arm motion stays behind Fast Eyes' own two-click arming, and no action reaches those buttons: the agent cannot
arm. (Fast Eyes checks the clicks' count and timing, not that they are trusted, so this protects against the agent and
accidents, not against a hostile script running in the page itself.)
Screen sharing needs a real click and is not an action.

### mantis/link.js

```js
Mantis.link.status                   // {mode: "none"|"local"|"colab", url, connected: boolean, info: object|null}
Mantis.link.connect(url, token)      // -> Promise<info>   GET /health, then GET /mantis/info with the token
Mantis.link.disconnect()
Mantis.link.chat({text, history, image_b64})   // -> Promise<{reply, actions, denied, timing}>  adds manifest and state
Mantis.link.detect(jpegBlob, conf)   // -> Promise<{detections, ms, model, backend}>
Mantis.link.look(image_b64, question)// -> Promise<{answer, ms, model}>
Mantis.link.on("change", fn)
```

A link from the notebook looks like `https://grassyhilltop.github.io/mantisclaw/#u=<server url>&k=<token>`. The
fragment never reaches a web server. The page reads it, removes it from the address bar, shows the address it is about
to use and waits for one click before connecting. The token is kept in `sessionStorage` only.

The connect panel (`Mantis.link.open(tab)`, tab `"colab"`, `"local"` or `"sandbox"`) offers two ways to get a server:
**A Colab GPU** (a click on that tab also opens
`https://colab.research.google.com/github/grassyhilltop/mantisclaw/blob/main/colab/mantisclaw_colab.ipynb` in a new
tab, with `noopener`, as its "Open the notebook in Colab" button does) and **This computer** (the commands to start
Ollama and the server on `http://127.0.0.1:8765`). Once connected, its first tab is **This server** (what the server
reports, the switch for detection on the GPU, Disconnect). A third tab, **A sandboxed agent**, shows how to put an
OpenClaw agent inside an NVIDIA NemoClaw / OpenShell sandbox in front of the same server: an "Open a GitHub Codespace"
button (`https://codespaces.new/grassyhilltop/mantisclaw?quickstart=1`), `tools/sandbox_up.sh <address>` and the
`nemoclaw mantis agent ...` command ready to copy with the connected server's address filled in, and a "Copy token"
button that puts the token on the clipboard only when clicked (it is never written into the panel).

### mantis/remote.js

```js
Mantis.remote.set(on)                // start or stop sending frames to /mantis/detect
Mantis.remote.stats()                // {fps, round_trip_ms, infer_ms, sent, model, backend}
```

Draws the server's boxes on its own overlay canvas above the video, in a different colour and labelled as coming from
the GPU server ("GPU server, YOLO only"). The server runs only that one detector; the page's own models keep running in
the tab and the page uses their results. Under the page's own timing tiles it shows four more, all in milliseconds so
like is compared with like: the server's YOLO inference, the round trip, the time between two results from the server
(its frames a second in small print) and the time between two frames of the tab's own models (likewise), with a line
saying that the server runs only YOLO.

### mantis/cloud.js: cloud mode, objects on the GPU server

```js
Mantis.cloud.set(on)                 // "Objects on the GPU server": the server's boxes stand in for this tab's object model
Mantis.cloud.stats()                 // {on, state, age_ms, age_shown_ms, network_ms, round_trip_ms, results_per_s, late, expired,
                                     //  frame_ms_cloud, frame_ms_local, objects_ms_local, saved_ms, ...}
Mantis.cloud.take(W, H)              // processFrame's hook: {dets, fresh, age, old} in the frame's pixels, or null
Mantis.cloud.offer(status)           // {ok, why}: connected, and the server's detector ready
Mantis.cloud.predict(prev, last, t)  // the motion estimate, a plain function
```

A second switch under the overlay's, offered while the page is connected and the server's detector is ready. While
it is on and the server keeps up, `index.html`'s `processFrame` does not run the object model: one marked branch takes
`take()`'s boxes as the frame's detections (no masks), so the labels, the 3D view's things and the arm's targets, the
Detections line and `Mantis.actions.state().seen` all come from the server, and `state().objects_from` says so
(`"gpu server, 240 ms old"`). The server's names are mapped to the page's (`teddy bear` is `teddy`); a name the page's
list lacks is added at its end. Named things (`find_things`) are served when each one, or its last word, is one of the
server's 80 kinds or a common name for one; screen buttons never are. Body and head pose, hands, depth and the arm's
stop zone always stay in the tab.

Latency: each frame is stamped when it is grabbed (packed at once with `toDataURL`; `toBlob` waits for spare time a
busy tab does not have). The boxes in hand are used until they are `MAX_AGE_MS` (1000) old, faded after `FADE_MS`
(500), and moved on between answers by their speed between the last two answers (a box that moved more than a
twentieth of its size; at most one box size and 1000 ms ahead). Three frames are in flight, a third of the round trip
apart (at most 15 a second, at least 2, no faster than the tab's own frames). The server keeps up while its answers
are in time: under 1000 ms old as the tab reads them, or else by the network's own time for them (resource timing)
plus the packing, so a tab that reads answers late is not mistaken for a slow server. While it keeps up the object
model rests, and a frame whose boxes are all too old shows none. States: `serving`, `waiting` (just on), `late`
(answers take over 1000 ms), `lost` (none, or errors), `loading` (the server's detector), `idle` (nothing analysed),
`unsuited`, `off`. After 1.5 s of `late` or `lost` the tab's own model takes over by itself and the tag on the video
says why; one frame every 2.5 s keeps asking, and the first answer in time brings the server's boxes back. The
comparison overlay and cloud mode are never on together; disconnecting, or a link to another server, turns cloud mode
off. The page's timing window restarts when the boxes change hands; cloud.js keeps its own 30-frame averages of the
tab's frame time with each source, which the tiles under section 1's timings show. The plan for the next parts is in
`docs/CLOUD_MODE.md`.

### mantis/cursor.js, mantis/chat.js, mantis/agent.js

```js
Mantis.cursor.show(label)            // the labelled arrow, after tiny-ai's "bring your own AI" cursor
Mantis.cursor.moveTo(target, {note}) // -> Promise   target: Element or {x, y} in document coordinates
Mantis.cursor.say(text, {tone})      // speech bubble at the cursor; tone: "error" | "thinking" | "note"
Mantis.cursor.dock()                 // back to its resting place: the top right corner, or where a person dragged it
Mantis.cursor.resetSpot()            // the resting place back to the top right corner (also: double-click the cursor)
Mantis.cursor.on("aim", fn)          // the cursor is about to land on a control (the input steps aside)
Mantis.cursor.on("place" | "moved", fn) // set down at its resting place (x, y in window pixels) / dragged or put back
Mantis.chat.open() / .close()        // tap the cursor: a small input with a microphone button (Web Speech API)
Mantis.agent.handle(text)            // one turn: link.chat -> for each allowed action: cursor.moveTo, actions.run
Mantis.agent.remote(event)           // -> Promise<{ok, detail}>   one action that arrived through the server's /mcp
Mantis.agent.practice(on)            // keyword matching in the page, no model and no request; off once connected
Mantis.agent.examples()              // up to 8 things to say, built from the manifest and the page's state
Mantis.agent.demo()                  // {text, title} or null: a request that ends in a refusal, offered as a safety demo
Mantis.agent.presence()              // who is in the room: [{id, kind: "mantis"|"mcp", name, state, ...}], the badges
Mantis.agent.ledger                  // [{t, kind: "did"|"refused"|"said"|"error", name, args, rule, reason, detail, by}]
Mantis.agent.turns                   // the same, grouped by request, with the speed of each
Mantis.agent.exportLedger()          // the ledger as JSON ("Copy as JSON" in the panel)
Mantis.agent.speed                   // the last turn: model, tokens a second, server time, round trip, GPU, guard
Mantis.agent.on("start"|"end"|"queued"|"mode"|"wait"|"presence", fn)
```

The cursor rests in the top right corner of the window, in the band above the MantisClaw card, just left of the
presence badges and the connection chip that share that corner (on a narrow window the chip moves to the bottom edge
and the badges keep the corner), and stays there (position: fixed) as the page scrolls. When the corner's contents
change width (connecting, a new name on the cursor) it glides to its new place (a jump with reduced motion). A person
can drag the resting cursor anywhere: a press that moves less than 5 px (10 px with a finger) is a tap, anything more
moves it; the place is kept in `localStorage` (`mantis.cursor.spot`, distances from the nearest edges), kept whole inside
the window when it changes size, and dropping it near the corner, double-clicking it, or the input's "back to the
corner" button puts it back. A tap on it, or `/`, opens the input beside it (below it, or above it when it rests low in
the window, hanging towards the middle of the window); on a phone (640 px wide or less) the input opens at the bottom,
above the on-screen keyboard. Once per page load the cursor glides in from just off the top-right edge (0.8 s, a CSS
animation; none with reduced motion), so a newcomer sees it is alive. Its arrow has a 1.6 px white edge, as a system
pointer has, so it reads over video.

**The input** is a frosted panel (`backdrop-filter`, the card colour at 86% in the light theme and 92% in the dark one,
so every text keeps 4.5 : 1 over any background; solid where the browser has no backdrop-filter or the reader asked for
less transparency). Header: "Mantis" and the model as people say it ("Nemotron 3.5 Bolt E2B · T4"; the exact name in
the title), the speaker toggle and close. Then the exchanges, a list that scrolls (newest at the bottom, kept in view
unless the reader scrolled up, faded at an edge with more, "Latest" to jump back); under each answer a quiet line with
tokens a second and the round trip that opens, on a click, to the full readout. Then the field: it grows with the text
up to 160 px and then scrolls; Enter sends, Shift+Enter is a new line; the field pops and ripples once each time the
input opens (not with reduced motion). Under it the microphone, the push-to-talk hint and send. Last, up to 5 light
suggestions and the safety demo: a shield, the words and "should be refused" (`Mantis.agent.demo()`: "pick up the teddy"
with a model, which a model sends as `arm_skill {pick_up, teddy}` and the page refuses unless it sees a teddy near the
simulated arm; "set confidence to 2" in practice mode, which the page's check refuses as rule G6).

**Waiting.** While the model works the input says "Thinking…"; after 1.5 s a spinner and the seconds, and for the first
request to a server (whose model is then being loaded onto the GPU) "Warming up the model on the GPU… (the first request
can take up to a minute)". With the input closed the bubble at the cursor says the same.

**Push to talk.** Hold the key left of 1 (`KeyboardEvent.code` "Backquote", whatever the layout prints on it) to talk,
let go to send: listening goes on through pauses while the key is down (`continuous` recognition). No browser shortcut
uses that key and Fast Eyes does not (Space stops its arm, Alt opens a menu on Windows, Ctrl+Space switches the input
language on a Mac). In a text field it stays a character, except in the input itself with Ctrl held. The hint beside
the microphone says which; where the browser has no speech recognition neither is shown and the key says why.

**Voice out** (off until the speaker button is pressed) uses `speechSynthesis` with the most natural voice the browser
offers for the page's language (a name with Natural, Neural, Premium or Enhanced, then Chrome's "Google US English" or
Apple's "Samantha"; never Apple's novelty voices), at rate 1.05. No cloud speech service.

**Presence badges.** While a server is connected, round badges in the top right corner, left of the connection chip, say
who is in the room, as in Google Docs: Mantis (its arrow on green, with a dot: idle, thinking, acting) and each outside
agent that acted through MCP in the last 10 minutes (its initial, the name it gave, "via MCP"). Hovering or focusing one
says what it is (the model and the GPU, or how it came in and when it last acted); a click on Mantis's opens the input,
on another's the ledger. A short toast under the badges says when one arrives.

Also exported: `Mantis.actions.check(name, args)` (the page's own copy of the guard's rules, run before every action,
whoever asked for it), `Mantis.link.open()` / `.close()` (the connect panel), and for the tests `Mantis.agent.match`,
`.renderEntry`, `.renderSpeed`, `.overlaps`, `.ledgerOpen`, `.practiceOn`, `.busy`, `.history`.

Every turn is written to the ledger, and the ledger is visible on the page: what the agent did, and what was refused
and by which rule. A second request while one is running waits its turn. A request that says look, see or describe
and names no control goes to the vision model with the current frame (`Mantis.link.look`), but only when the server
reports a vision model (or a chat model that takes pictures); otherwise the page answers that it cannot look, and sends
nothing. At most 4 actions a turn are carried out, or fewer if the server's policy says so.

**Actions from another agent.** While connected, the page keeps a channel open to its server (`POST /mantis/page`
with its manifest and state, a long poll on `GET /mantis/events`, `POST /mantis/result`). An MCP client that holds the
token can then call the page's actions; each one passes the server's guard and the page's own check, and the page
shows it like any other: the cursor flies to the control, labelled with the name the client gave in the MCP handshake
followed by "via MCP" ("Outside agent" if it gave none), and the ledger line says "asked through the MCP endpoint".
The page cannot know what that client is or where it runs, so it does not claim it is sandboxed. That guarantee comes
from where you run the client (see below). Reading the event channel never removes events: the server keeps the newest
500, so a second reader cannot hide refusals from the page. A result is taken only for a call that is still waiting.
What was asked before the page listened is never carried out late: the first answer of a new connection is carried out
only if the server held it back waiting for something new for at least 1.5 s (`waited_ms` in the answer; with an
older server that does not send it, the browser's network timing, which also counts time the page was too busy to take
the answer in).
An operator who denies an action in OpenShell (`--deny-tool`) must deny `mantis_do` too, because it carries any action's
name in its arguments; `tools/sandbox_up.sh` does both. One token covers the page, MCP and `/v1` (see Limits in the
README).

## The server

`server/mantis_server.py` (standard library; `ultralytics` only for the detector). Every route except `/health` needs
`Authorization: Bearer <token>`, checked before a body is read. JSON bodies with a repeated key or NaN are refused (400),
and `/mcp` takes one JSON-RPC message per request (no batches). Only commands, questions, frames, MCP tool calls and
`/v1` requests count as use for the notebook's idle release; an open page alone does not. Browser origins allowed: the origins in `policy/mantis_policy.json` and `localhost`.

| Route | In | Out |
|---|---|---|
| `GET /health` | | `{ok, name}` |
| `GET /mantis/info` | | `{gpu, model, model_capabilities, vision_model, detector, guard, policy, stats}` |
| `POST /mantis/chat` | `{text, manifest, state, history?, image_b64?}` | `{reply, actions: [{name, args, rule, reason}], denied: [...], timing}` |
| `POST /mantis/detect?conf=0.25` | JPEG bytes | `{detections: [{label, conf, box: [x, y, w, h], keypoints?}], ms: {decode, infer, server}, model, backend}` (fractions of the frame) |
| `POST /mantis/look` | `{image_b64, question}` | `{answer, ms, model}` |

For tests, `MANTIS_FAKE_LLM=1` answers `/mantis/chat` from keywords and `MANTIS_FAKE_DETECT=1` returns one fixed box,
so the whole page can be exercised with no model and no GPU.

## The guard

`guard/mantis_guard.cpp` (C++17, no dependencies) with the same rules in `guard/guard.py`; `tests/test_guard.py` checks
they agree. Rules G1 to G9 are listed at the top of the C++ file. `policy/mantis_policy.json` holds the part no page
can widen: at most 4 actions a turn, free text of at most 40 plain characters, and words that are never allowed in an
action name (`url`, `navigate`, `download`, `shell`, `delete`, `login`, `pay`, ...).

## Two ways to run the agent

* **Controller** (works wherever the server runs: a Colab T4, or your own NVIDIA GPU): the server asks the model for
  tool calls and the guard filters them. The model has no shell, no browser and no network tool. This is an allowlist, not a kernel sandbox.
* **NemoClaw agent** (where Docker runs): an OpenClaw agent inside an NVIDIA OpenShell sandbox reaches the same actions
  through the server's MCP endpoint, attached with `nemoclaw <sandbox> mcp add`. The agent keeps OpenClaw's own tools
  (a shell and files in its workspace); OpenShell confines them with Landlock and seccomp and limits egress to
  NemoClaw's baseline hosts, the model route and this server. The page's actions are the only tools that reach the
  page. A Colab VM cannot host this sandbox
  (`nemoclaw/README.md`), so in that layout Colab serves the model and the sandbox runs on another machine.
