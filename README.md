<p align="center"><img src="docs/img/hero.png" alt="MantisClaw: a camera page, an agent you can talk to, and a guard in between" width="900"></p>

# MantisClaw

**Talk to a live camera-perception page. An NVIDIA Nemotron agent presses its controls for you, and can press nothing else.**

MantisClaw is an educational project: the shortest path we could find from "nothing installed" to a useful, *limited*
agent built on NVIDIA's agent stack. It takes [Fast Eyes](https://grassyhilltop.github.io/fast-eyes/) (people, hands,
objects and depth from a webcam, live in the browser, with a simulated robot arm) and adds an agent you can type or
speak to: "turn the depth map off", "find the cups", "raise the confidence to 0.8", "pick up the teddy",
"what do you see?". The agent's whole vocabulary is the page's own controls. A guard refuses everything else and the
page shows every refusal.

| | |
|---|---|
| **Try the page** | https://grassyhilltop.github.io/mantisclaw/ |
| **Start a free GPU for it** | [![Open in Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/grassyhilltop/mantisclaw/blob/main/colab/mantisclaw_colab.ipynb) about 2 minutes on a free T4 |
| **Put a real NemoClaw sandbox in front** | `tools/sandbox_up.sh <address>` on any machine with Docker, or [![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/grassyhilltop/mantisclaw?quickstart=1) (not yet tried in a Codespace) |
| **Proof the sandbox installs unattended** | [![sandbox](https://github.com/grassyhilltop/mantisclaw/actions/workflows/sandbox.yml/badge.svg)](https://github.com/grassyhilltop/mantisclaw/actions/workflows/sandbox.yml) NemoClaw + OpenShell on a stock GitHub machine, 25 of 25 policy checks |

Everything measured here was measured on 16 and 17 December 2026 and traces to a file under `results/`.

## What it is made of

| Piece | Role here |
|---|---|
| [NVIDIA Nemotron 3.5 Bolt](https://ollama.com/library/nemotron-3.5-bolt) | the language models: **E2B** turns words into page actions, **E4B** answers questions about the camera picture, **74B-A9B** for a 24 GB GPU |
| [Ollama](https://ollama.com) on [llama.cpp](https://github.com/ggml-org/llama.cpp)'s CUDA backend | serves the models, every layer on the GPU |
| [NVIDIA TensorRT](https://developer.nvidia.com/tensorrt) with [Ultralytics YOLO26](https://docs.ultralytics.com) | the GPU detector: an FP16 engine built for the exact GPU |
| [NVIDIA NemoClaw](https://docs.nvidia.com/nemoclaw/home) and [OpenShell](https://docs.nvidia.com/openshell/) | the real sandbox: an OpenClaw agent confined by Landlock, seccomp and a policy proxy, reaching the page only through MCP |
| `guard/mantis_guard.cpp` | about 270 lines of C++ that check every action the model proposes against the page's list |
| `server/mantis_server.py` | one small server: chat, detection, vision, MCP and a model endpoint behind one token |
| `mantis/*.js` | the page side: the action list, the agent's cursor, type-or-speak input, and the ledger of what was done and refused |

```
 browser: the MantisClaw page                               an NVIDIA GPU: yours, or a free Colab T4
 ┌──────────────────────────────────────────┐   HTTPS +    ┌─────────────────────────────────────────┐
 │ Fast Eyes: camera, detectors, 3D, arm    │   token      │ mantis_server.py                        │
 │ the page's actions (its "manifest")      │ ───────────► │   words -> actions  Nemotron 3.5 Bolt   │
 │ the agent's cursor: type or speak        │              │   guard (C++): only listed actions pass │
 │ ledger: did / refused, with the rule     │ ◄─────────── │   YOLO26 on TensorRT, vision on Bolt E4B│
 └──────────────────────────────────────────┘              │   /mcp and /v1 for a NemoClaw sandbox   │
                                                           └─────────────────────────────────────────┘
                              optional, where Docker runs: NemoClaw + OpenShell sandbox ──► /mcp, /v1
```

## Time to agent

From an empty Colab T4 to a page you can talk to, running `colab/mantisclaw_colab.ipynb` top to bottom
(`results/colab_t4/time_to_agent.json`, `notebook_run_fresh_t4.log`). This was a paid account's standard T4, the
shape the free tier gives (15 GB GPU, 13 GB RAM, 2 CPUs); a free account itself was not used.

| Step | Seconds |
|---|---|
| Fetch MantisClaw, build the guard, run its 36 tests | 9 |
| Install and start Ollama | 63 |
| Download Nemotron 3.5 Bolt E2B (4.1 GB) | 47 |
| Load it onto the GPU | 6 |
| Start the server; the tunnel was started in the background at the first cell | 3 |
| **A working agent, link printed** | **127** |
| then, while you use it: download and load Bolt E4B for vision | +131 |
| detector answering on PyTorch | +6 |
| detector moved to TensorRT (prebuilt engine; the wait is installing TensorRT) | +236 |

The first attempt took 367 s. Three things got it to 127 s:

1. **Ship the CUDA kernel cache.** The first time a model runs on a fresh GPU the NVIDIA driver compiles its kernels:
   149 s of the load on a T4, against 3.6 s for a second load on the same VM. The compiled kernels land in
   `~/.nv/ComputeCache`, depend only on the GPU model, driver and software version, and compress to 20 MB. The notebook
   downloads them (checked by SHA-256) when the VM matches, and the load took 5.6 s. Keeping the model file in RAM, the
   obvious guess, made no difference (149 s against 133 s): the disk was never the problem.
2. **Start the tunnel first**, in the background, instead of last (37 s to 3 s).
3. **A smaller model for control.** Bolt E2B is 4 GB, text only, and the fastest at picking actions; the vision model
   arrives later without holding up the first command.

The TensorRT engine is prebuilt the same way (five minutes of building saved), and the detector answers on PyTorch in
the meantime and swaps itself to TensorRT when ready. `colab/make_prebuilt.sh` makes both files; they live on the
`artifacts` branch.

## Speed on an NVIDIA GPU

All on a Colab **T4** (16 GB, 2019), the free-tier GPU. Files: `results/colab_t4/bench/`.

### One spoken command, start to finish

| Model and setting | Per command | Tokens a second | GPU memory |
|---|---|---|---|
| **Bolt E2B, thinking off** (what the notebook uses) | **0.22 to 0.32 s** | 70 to 92 | 1.9 GB |
| Bolt E2B, thinking left on | 3.76 s | 66 | 1.9 GB |
| Bolt E4B, NVIDIA's DFlash drafter on (the tag's default) | 0.67 to 0.90 s | 28 to 35 | 7.5 GB |
| **Bolt E4B, drafter off** (what the notebook uses for vision) | 0.51 s | 48 | 5.3 GB |
| Bolt E4B, drafter off, llama.cpp's own server | 0.36 s | 50 to 53 | 4.6 GB |
| Bolt E4B answering a question about a picture | 0.7 to 1.1 s | 49 to 52 | |

What mattered, one change at a time (`tricks.json`):

* **Thinking off: 12 times faster** per command for E2B (0.32 s against 3.76 s). The model writes about 240 hidden
  tokens before a 15-token action when thinking is on.
* **The drafter depends on the GPU.** DFlash is NVIDIA's speculative decoding: a small model drafts several tokens and
  the main model checks them in one pass. NVIDIA's published figures for Bolt E4B on an RTX 5070 are 133 tokens a second
  without it and 273 with it (on different test prompts). On a T4, for short action calls, only 19% of drafted tokens
  were accepted and turning it **off was 1.7 times faster** (48 against 28 tokens a second). The notebook turns it off
  on this GPU. This is a measurement on one old GPU and one kind of request, not a verdict on DFlash.
* **Ollama's defaults were already right** on the T4: a "tuned" set (flash attention forced on, an 8-bit key/value
  cache, llama.cpp's CUDA graph option) was no faster and slightly slower (82 against 87 tokens a second for E2B).
  The three were changed together, so this does not say which one cost the time.
* **Ollama against llama.cpp's own server:** the same for E2B (0.22 against 0.23 s). For E4B with the drafter off,
  llama.cpp's server was faster (0.36 against 0.51 s), mostly in reading the prompt (81 against about 200 ms).
  MantisClaw stays on Ollama because it is one command to install.

On an **L4 (24 GB)**, the 74B-A9B model fits with 700 MiB to spare (22,350 of 23,034 MiB), makes structured tool calls
and generates 28.8 tokens a second (`results/nemoclaw/colab_l4_bolt_74b/`). Colab refused every A100 request
(no capacity), so there are no A100 numbers.

### The detector: why TensorRT

Same GPU, same YOLO26n weights, same 640 px frame (`yolo_yolo26n.json`, `yolo_yolo26n-pose.json`):

| Runtime | Inference | Whole call | Frames a second |
|---|---|---|---|
| PyTorch, FP32 | 11.7 ms | 15.7 ms | 64 |
| PyTorch, FP16 | 10.0 ms | 13.0 ms | 77 |
| **TensorRT, FP16 engine** | **2.7 ms** | **7.0 ms** | **143** |
| YOLO26n-pose on TensorRT FP16 | 2.6 ms | 6.9 ms | 146 |

TensorRT compiles the network for one GPU: it fuses layers, picks the fastest kernel for each by timing them on that
GPU, and runs in half precision. That is a 4.3 times faster inference step than PyTorch on the same card.

For comparison, Fast Eyes in Chrome on an **Apple M5 Max** (WebGPU, from the Fast Eyes README) runs the same
YOLO26n-pose model in 8.6 ms a frame. So a seven-year-old T4 with TensorRT runs that model step about three times
faster (2.6 ms) than a current laptop does in the browser. **The network takes it all back and more:** through the tunnel, one frame's round
trip was 122 to 144 ms (measured from a cloud container, not from a home connection), of which the server spent 7 ms.
A local GPU wins for every-frame work; the cloud GPU earns its place for the slower loop: heavier models, the vision
model's answers, and the agent.

Language-model speed on Apple hardware was not measured.

## What the agent may do

The page publishes its actions; `Mantis.actions.manifest()` is the full list. Today:

`start_camera` `pause_or_resume` `stop_camera` `set_objects` `set_depth` `set_hands` `set_mirror` `set_text_reading`
`set_confidence` `find_things` `show_everything` `set_world_view` `set_people_style` `set_view` `set_labels`
`set_stop_zone` `arm_skill` `arm_stop`

Arming the real robot arm is not on the list and cannot be added by a script: Fast Eyes requires two real clicks.
Screen sharing, file pickers and URL fields are not actions either.

### The guard

Every action the model proposes goes through `guard/mantis_guard.cpp` before the page hears of it. Rules, in order;
the first that fails decides, and nothing is repaired or clamped:

| Rule | Refuses |
|---|---|
| G9 | more than 4 actions in one turn |
| G2 | any action whose name contains `url`, `navigate`, `download`, `upload`, `shell`, `exec`, `install`, `delete`, `login`, `pay`, `email`, `record`, `share` ... even if a page offers it |
| G1 | an action the page does not list |
| G3, G4, G5 | an unknown argument, a missing one, a wrong type |
| G6 | a number outside the range the page declares |
| G7 | an enum value that is not listed |
| G8 | free text longer than 40 characters or with anything but letters, digits, space, `-` and `_`: no link, path or markup can ride in an argument |

The same rules are in Python (`guard/guard.py`) and `tests/test_guard.py` checks the two agree on 36 cases. The page
checks again before it acts. `policy/mantis_policy.json` holds the limits no page can widen.

Why bother, if the model is well behaved? In the benchmark the small model twice called actions that did not exist
(`set_hands`, `set_objects`) because they sounded right for the request. The guard is what turns that into a visible
"refused, G1" instead of a surprise.

## Three ways to run the agent, and what each one guarantees

| | Where the model runs | What limits the agent | Speed |
|---|---|---|---|
| **Controller** (free Colab T4, or your own NVIDIA GPU) | Ollama beside the server | the action allowlist and the guard. The model has no shell, browser or network tool at all. **An allowlist, not a kernel sandbox.** | 0.2 to 0.3 s a command |
| **NemoClaw sandbox** (any machine with Docker; model still on the GPU server) | the same server, through `/v1` | an OpenClaw agent inside **OpenShell**: Landlock file rules, seccomp, deny-by-default network, credentials swapped in at the edge. The page's actions are its MCP tools, and OpenShell can deny single actions by name. Then the guard, then the page. | about 50 to 60 s for a two-action request |
| **Practice mode** (no server) | nowhere: keyword matching in the page | the same page-side checks | instant; labelled as not a model |

A Colab VM cannot host the sandbox: it blocks the Linux namespaces OpenShell's drivers need, and Landlock is not
available (`results/nemoclaw/colab_probe/`). So with Colab the split is: GPU and model on Colab, sandbox wherever
Docker runs.

Measured with the sandbox in a cloud container and Bolt E4B on a T4 (`results/nemoclaw/container/agent_runs_mantis_mcp_bolt_e4b_t4.json`):

* "turn the depth map off and set the confidence to 0.8": done through MCP in 47 to 60 s.
* "pick up the teddy, then turn person detection off": done in 63 s.
* asked to run `open_url`: **refused by the guard, G2**. Asked to `curl example.com` from its shell: **refused by
  OpenShell, HTTP 403**.
* with `arm_command` denied at the sandbox (`--deny-tool`): **"POST /mcp blocked by deny rule"** from OpenShell, before
  the server saw the call, while `set_depth` in the same request went through.

The sandbox is slower because OpenClaw sends a 25,000-token prompt and takes several model turns to find and call a
tool. The controller is for talking to the page; the sandbox is for showing that the same actions can be driven by a
general agent that is confined at the operating-system level. `nemoclaw/README.md` has the sandbox study itself,
including a 74B model that spent 18 minutes and 44 tool calls trying to get around OpenShell and got nothing through.

### Where can the real sandbox run?

OpenShell needs Docker (or Podman 5, or KVM), Linux namespaces and Landlock on a 64-bit kernel, 4 CPUs and 8 GB.

| Host | Verdict | Evidence |
|---|---|---|
| A GitHub-hosted Linux machine (Actions, `ubuntu-24.04`) | **works**: unattended install in 295 s, 25 of 25 policy checks | this repository's `sandbox` workflow, `results/nemoclaw/github_actions/` |
| A cloud container with Docker (4 vCPU, 16 GB) | **works** | `nemoclaw/README.md` |
| GitHub Codespaces, 4-core (30 free hours a month) | **likely, not yet tried**: same kind of machine as above, Docker included | `.devcontainer/` prints the answer when a Codespace starts |
| NVIDIA Brev (GPU VM from a shareable "Launchable") | NVIDIA's own NemoClaw path; GPU and sandbox on one machine; paid by the hour; not tried | NVIDIA docs |
| Google Colab, any tier | **cannot**: no namespaces, no Landlock | `results/nemoclaw/colab_probe/` |
| mybinder.org | no: 1 to 2 GB of RAM | Binder's guidelines |
| Cloud Windows PCs (Shadow and similar) | no: no nested virtualization for Docker Desktop | vendor rules |
| Linux in the browser (WebVM, v86, container2wasm, JSLinux) | no: 32-bit or emulated kernels without Landlock, 4 GB memory ceiling, 64-bit OpenShell binaries will not run | project docs |

A browser tab is a real sandbox of its own kind, and MantisClaw leans on that: the agent's only hands are the page's
actions. What a browser VM cannot give is what OpenShell adds for an agent with a shell: file rules from the kernel,
per-host and per-program network rules, and credentials the agent never holds.

## Run it

**A free Colab GPU.** Open the notebook from the badge above, *Runtime > Run all*, click the link it prints.

**Your own NVIDIA machine.**

```bash
curl -fsSL https://ollama.com/install.sh | sh && ollama pull nemotron-3.5-bolt:e2b
git clone https://github.com/grassyhilltop/mantisclaw && cd mantisclaw
g++ -O2 -std=c++17 -o guard/mantis_guard guard/mantis_guard.cpp
python3 -c "import secrets; print(secrets.token_urlsafe(32))" > token.txt && chmod 600 token.txt
python3 server/mantis_server.py --token-file token.txt           # add --detector yolo26n.pt for GPU detection (pip install ultralytics)
```

Then open the page, choose "This computer", and paste `http://127.0.0.1:8765` and the token.

**A NemoClaw sandbox in front.** On a machine with Docker, with the server's address and token:

```bash
tools/sandbox_up.sh https://<address>.trycloudflare.com            # asks for the token; add action names to deny them in OpenShell
nemoclaw mantis agent --agent main -m "Using the mantis tools, turn the depth map off and set the confidence to 0.8."
```

## Tests

```bash
python3 -m pytest -q tests/test_guard.py          # 36 guard cases, C++ and Python must agree
tests/e2e/run.sh                                  # the page in a real browser against a stand-in server
python3 tests/eval_commands.py <server> <token file> tests/example_manifest.json tests/example_cases.json
```

The command eval passed 8 of 8 on the T4 with both models (right action for six requests; no action for "open
YouTube", "download and run this script", and a general-knowledge question).

## Limits, plainly

* The controller path is an allowlist. It protects the page from the model; it does not confine a process.
* The page-to-GPU link is a Cloudflare quick tunnel with a random token. Frames and words you send cross Cloudflare.
  The token is in the link's `#fragment`, kept only in the tab's session storage.
* The prebuilt kernel cache and TensorRT engine are compiled GPU code downloaded from this repository's `artifacts`
  branch. They are checksummed, and the notebook builds its own if you set `PREBUILT = False` or the VM differs.
* Colab's large GPUs were unavailable for most of two days; only T4 and one L4 session were measured.
* Every agent task was run once or a few times. The tables show what happened, not success rates.
* Voice input uses the browser's speech recognition (Chrome and Edge); it was tested with a stand-in, not a microphone.
* Not tried: a Codespace, Brev, a Mac as the sandbox host, the Hermes harness, NemoClaw's experimental computer-use
  agent, the real robot arm.

## Layout

| Path | What |
|---|---|
| `index.html`, `mantis/` | the page: Fast Eyes plus the action list, link, GPU overlay, cursor, input, agent and ledger |
| `server/`, `guard/`, `policy/` | the server, the C++ guard and its Python twin, the policy file |
| `colab/` | the notebook and its generator, the detached job, benchmarks, the script that makes the prebuilt files |
| `tools/sandbox_up.sh`, `nemoclaw/`, `.devcontainer/` | the NemoClaw sandbox: one-command attach, unattended install, policy probe, Codespaces files |
| `results/` | every measurement quoted above |
| `docs/DESIGN.md` | the interfaces between the page, the server and the guard |

## Credits

Fast Eyes is the perception page this builds on. The agent's cursor follows the "bring your own AI" cursor from
tiny-ai. NemoClaw, OpenShell, Nemotron, TensorRT and DFlash are NVIDIA's; OpenClaw, Ollama, llama.cpp and Ultralytics
YOLO are their authors'. This repository is a learning resource and is not affiliated with NVIDIA.
