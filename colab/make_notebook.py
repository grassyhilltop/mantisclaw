"""Write colab/mantisclaw_colab.ipynb: a MantisClaw agent server on a Colab GPU, from an empty VM, timed step by step.

Usage: python3 colab/make_notebook.py [--model TAG] [--idle-min N] [--cap-min N] [--out PATH]
The options exist to write a test copy; the committed notebook uses the defaults (free T4).
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ap = argparse.ArgumentParser()
ap.add_argument("--model", default="nemotron-3.5-bolt:e2b")
ap.add_argument("--vision-model", default="nemotron-3.5-bolt:e4b")
ap.add_argument("--idle-min", type=int, default=30)
ap.add_argument("--cap-min", type=int, default=180)
ap.add_argument("--ref", default="main")
ap.add_argument("--out", default=str(ROOT / "colab" / "mantisclaw_colab.ipynb"))
A = ap.parse_args()


def md(s):
    return {"cell_type": "markdown", "metadata": {}, "source": s.strip("\n").splitlines(True)}


def code(s):
    return {"cell_type": "code", "metadata": {}, "execution_count": None, "outputs": [], "source": s.strip("\n").splitlines(True)}


CELLS = [
    md("""
# MantisClaw on a Colab GPU: an agent for your camera page in a few minutes

Run this notebook top to bottom (**Runtime > Run all**). It turns an empty Colab GPU into a MantisClaw agent server and
prints a link back to the MantisClaw page. The free **T4** GPU is enough.

| Step | What happens |
|---|---|
| 1 | settings, a hard time limit on the VM, GPU check |
| 2 | fetch MantisClaw and build its guard (a small C++ program that checks every action the model proposes) |
| 3 | install Ollama and download **NVIDIA Nemotron 3.5 Bolt E2B**, the fast model that turns your words into page actions |
| 4 | start the MantisClaw server and a private-by-token tunnel; **the link to click appears here** (about 2 minutes in) |
| 5 | while you already use the agent: add the vision model (**Bolt E4B**, for "what do you see?") and the GPU detector (YOLO26 on TensorRT) |
| 6 | a self-test, then keep serving; the VM releases itself when idle |

Measured on a Colab T4 (17 December 2026, `results/colab_t4/` in the repository): one spoken command takes about
0.3 s with Bolt E2B (70 to 90 tokens a second); Bolt E4B answers at 48 tokens a second with NVIDIA's DFlash drafter off
and 28 with it on, so this notebook turns it off on this GPU; YOLO26n runs at 2.7 ms a frame on TensorRT FP16 against
11.7 ms on PyTorch.

**What the agent can do.** Only what the page offers: each control on the page is one action, and the guard refuses
anything else (a link, a download, a shell command, an action the page does not list, a value out of range). The model
gets no shell, browser or network tool. This is an allowlist enforced by the server, not a kernel sandbox: a Colab VM
cannot run NVIDIA OpenShell (it blocks the Linux features OpenShell needs). The last section shows how to put a full
NemoClaw sandbox in front of this server from a machine that runs Docker.

**Secrets:** none needed. **Cost:** free on the free tier; a paid T4 uses about 1.2 compute units an hour.
"""),
    md("## 1. Settings, the time limit, the GPU"),
    code(f'''
MODEL = "{A.model}"       # turns words into page actions. Bolt E2B: text only, 4 GB, the fastest on a T4.
VISION_MODEL = "{A.vision_model}"  # answers questions about the camera picture (step 5). "none" to skip.
DRAFT = 0                            # NVIDIA's DFlash drafter for Bolt E4B: off is faster on a T4 (48 against 28 tokens a second)
DETECTOR = "yolo26n.pt"              # the detector for step 5 ("none" to skip it)
CAP_MIN = {A.cap_min}                        # the VM releases itself this many minutes from now, whatever happens
IDLE_MIN = {A.idle_min}                        # ... or after this many minutes without a request from your page
CTX = 8192                           # context window: the agent's prompts are small, and a small window is faster to set up
FAST_LOAD = True                     # keep the downloaded model in RAM so loading it does not wait on Colab's slow disk
REF = "{A.ref}"

import json, os, subprocess, time
T0 = time.time(); STEPS = {{}}
os.environ.update(MODEL=MODEL, CTX=str(CTX), REF=REF)
def done(step, t):
    STEPS[step] = round(time.time() - t, 1); print(f"{{step}}: {{STEPS[step]}} s   (since start: {{time.time() - T0:.0f}} s)")
if not os.path.exists("/content/.cap_armed"):
    subprocess.Popen(["bash", "-c", f"sleep {{CAP_MIN * 60}}; python3 -c 'from google.colab import runtime; runtime.unassign()'"],
                     start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    open("/content/.cap_armed", "w").write(str(time.time()))
print(f"time limit armed: this VM releases itself in {{CAP_MIN}} minutes")
gpu = subprocess.run("nvidia-smi --query-gpu=name,memory.total --format=csv,noheader", shell=True, capture_output=True, text=True).stdout.strip()
print("GPU:", gpu or "none")
mib = int(gpu.split(",")[1].split()[0]) if gpu else 0
need = 22900 if MODEL in ("nemotron-3.5-bolt", "nemotron-3.5-bolt:latest") else 9000 if "e4b" in MODEL else 4500
if VISION_MODEL != "none": need = max(need, 11000)
print("PASS" if mib >= need else f"FAIL: {{MODEL}} needs about {{need}} MiB of GPU memory and this runtime has {{mib}}. Runtime > Change runtime type > T4 GPU.")
'''),
    md("## 2. MantisClaw and its guard"),
    code(r'''
t = time.time()
if not os.path.isdir("/content/mantisclaw/.git"):
    subprocess.run(["git", "clone", "-q", "--depth", "1", "--branch", REF, "https://github.com/grassyhilltop/mantisclaw", "/content/mantisclaw"], check=True)
subprocess.run(["g++", "-O2", "-std=c++17", "-o", "/content/mantisclaw/guard/mantis_guard", "/content/mantisclaw/guard/mantis_guard.cpp"], check=True)
r = subprocess.run(["python3", "-m", "pytest", "-q", "/content/mantisclaw/tests/test_guard.py"], capture_output=True, text=True)
print(r.stdout.strip().splitlines()[-1])
done("fetch MantisClaw and build the guard", t)
print("PASS" if r.returncode == 0 else "FAIL")
'''),
    md("""
## 3. Ollama and the model

Ollama serves the model with llama.cpp's CUDA backend, every layer on the GPU. What makes a turn fast here, each
measured on a T4 (`results/colab_t4/bench/tricks.json`): the model's "thinking" switched off (0.3 s a command instead
of 3.8 s), a small fast model for control, a context no larger than the job needs, the model kept loaded, and the
model file held in RAM while it loads, because Colab's disk reads at about 40 MB/s.
"""),
    code(r'''
t = time.time()
subprocess.run("command -v zstd > /dev/null || { apt-get update -qq > /dev/null 2>&1; apt-get install -y -qq zstd > /dev/null 2>&1; }; "
               "command -v ollama > /dev/null || { curl -fsSL https://ollama.com/install.sh | sh > /content/ollama_install.log 2>&1; }", shell=True, check=True)
models_dir = None
if FAST_LOAD:   # Colab's disk reads at about 40 MB/s, so a 7.9 GB model takes minutes to load from it; RAM does not have that limit
    size_gb = 26 if MODEL in ("nemotron-3.5-bolt", "nemotron-3.5-bolt:latest") else 8.2 if "e4b" in MODEL else 4.4
    avail_gb = int([l for l in open("/proc/meminfo") if l.startswith("MemAvailable")][0].split()[1]) / 1e6
    if avail_gb >= size_gb + 3:
        st = os.statvfs("/dev/shm")
        if st.f_bavail * st.f_frsize / 1e9 < size_gb + 0.3:       # the default RAM disk is too small for this model: grow it
            subprocess.run(f"mount -o remount,size={int(size_gb + 1.5)}G /dev/shm", shell=True, capture_output=True)
            st = os.statvfs("/dev/shm")
        if st.f_bavail * st.f_frsize / 1e9 >= size_gb + 0.3:
            models_dir = "/dev/shm/ollama"; os.makedirs(models_dir, exist_ok=True)
    print("model files in RAM:", bool(models_dir), f"(RAM available {avail_gb:.1f} GB, model about {size_gb} GB)")
if subprocess.run("curl -sf http://127.0.0.1:11434/api/version", shell=True, capture_output=True).returncode != 0:
    if models_dir: os.environ["OLLAMA_MODELS"] = models_dir
    env = dict(os.environ, OLLAMA_HOST="127.0.0.1:11434", OLLAMA_KEEP_ALIVE="-1", OLLAMA_NUM_PARALLEL="1", OLLAMA_MAX_LOADED_MODELS="2",
               OLLAMA_FLASH_ATTENTION="1", OLLAMA_CONTEXT_LENGTH=str(CTX))
    subprocess.Popen(["ollama", "serve"], env=env, start_new_session=True, stdin=subprocess.DEVNULL,
                     stdout=open("/content/ollama_serve.log", "ab"), stderr=subprocess.STDOUT)
    for _ in range(30):
        if subprocess.run("curl -sf http://127.0.0.1:11434/api/version", shell=True, capture_output=True).returncode == 0: break
        time.sleep(1)
done("install and start Ollama", t)
t = time.time()
subprocess.run(["ollama", "pull", MODEL], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
done("download the model", t)
t = time.time()
import urllib.request
body = {"model": MODEL, "stream": False, "think": False, "keep_alive": -1, "options": {"num_ctx": CTX, "num_predict": 8}, "messages": [{"role": "user", "content": "Say OK."}]}
r = json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:11434/api/chat", json.dumps(body).encode(), {"Content-Type": "application/json"}), timeout=900))
done("load the model onto the GPU", t)
ps = subprocess.run("ollama ps", shell=True, capture_output=True, text=True).stdout; print(ps)
print(subprocess.run("free -m | sed -n 2p; df -h /dev/shm | tail -1; nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader", shell=True, capture_output=True, text=True).stdout)
print("PASS" if "100% GPU" in ps else "FAIL: the model is not fully on the GPU")
'''),
    md("""
## 4. Start the server and get your link

A random token is made here and dies with the VM. The server refuses every request without it. **The link below holds
the token (after the `#`, which browsers do not send to web servers): treat it like a password** and clear this cell's
output before sharing the notebook.
"""),
    code(r'''
import re, secrets
t = time.time()
tok_path = "/content/mantis_token"
if not os.path.exists(tok_path):
    fd = os.open(tok_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600); os.write(fd, secrets.token_urlsafe(36).encode()); os.close(fd)
TOKEN = open(tok_path).read().strip()

def start_server(detector, vision=""):
    subprocess.run("pkill -f mantis_server.py", shell=True); time.sleep(1)
    subprocess.Popen(["python3", "server/mantis_server.py", "--token-file", tok_path, "--listen", "127.0.0.1:8765", "--model", MODEL,
                      "--num-ctx", str(CTX), "--draft", str(DRAFT), "--detector", detector] + (["--vision-model", vision] if vision else []),
                     cwd="/content/mantisclaw", start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=open("/content/mantis_server.log", "ab"), stderr=subprocess.STDOUT)
    for _ in range(40):
        if subprocess.run("curl -sf http://127.0.0.1:8765/health", shell=True, capture_output=True).returncode == 0: return True
        time.sleep(0.5)
    return False

assert start_server("none"), "the server did not start: see /content/mantis_server.log"
if not os.path.exists("/usr/local/bin/cloudflared"):
    subprocess.run("curl -fsSL -o /usr/local/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64"
                   " && chmod +x /usr/local/bin/cloudflared", shell=True, check=True)
if subprocess.run(["pgrep", "-x", "cloudflared"], capture_output=True).returncode != 0:
    open("/content/cloudflared.log", "w").close()
    subprocess.Popen(["cloudflared", "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:8765"], start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=open("/content/cloudflared.log", "ab"), stderr=subprocess.STDOUT)
URL = None
for _ in range(60):
    m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", open("/content/cloudflared.log").read())
    if m: URL = m.group(0); break
    time.sleep(1)
assert URL, "no tunnel address: see /content/cloudflared.log"
def status(u, tok=None):
    try: return urllib.request.urlopen(urllib.request.Request(u, headers={"Authorization": "Bearer " + tok} if tok else {}), timeout=20).status
    except urllib.error.HTTPError as e: return e.code
    except Exception: return 0
for _ in range(40):
    if status(URL + "/health") == 200: break
    time.sleep(2)
a, b = status(URL + "/mantis/info"), status(URL + "/mantis/info", TOKEN)
done("start the server and the tunnel", t)
print(f"without the token: HTTP {a}   with the token: HTTP {b}")
print("PASS" if (a, b) == (401, 200) else "FAIL")
TOTAL = time.time() - T0
print(f"\n=== Time to agent: {TOTAL:.0f} s from the first cell ===")
for k, v in STEPS.items(): print(f"  {v:7.1f} s  {k}")
json.dump({"time_to_agent_s": round(TOTAL), "steps_s": STEPS, "gpu": gpu, "model": MODEL}, open("/content/mantis_timeline.json", "w"), indent=1)
print(f"\nOpen this link to connect the MantisClaw page to this GPU:\n\n  https://grassyhilltop.github.io/mantisclaw/#u={URL}&k={TOKEN}\n")
print(f"Or paste on the page:  address {URL}   token {TOKEN}")
'''),
    md("""
## 5. Add the vision model and the GPU detector (optional)

Run this while you already use the agent. It downloads **Bolt E4B** for questions about the camera picture and makes
a copy of it named `bolt-e4b-fast` with the drafter off and a 64k context (the size a NemoClaw sandbox agent needs),
installs Ultralytics, and restarts the server (a second or two) with a YOLO detector. The first start builds a
TensorRT FP16 engine for this GPU, which takes three to five minutes; the page's "Detect on the GPU server" switch works
once it reports ready.
"""),
    code(r'''
vision_tag = ""
if VISION_MODEL != "none":
    t = time.time()
    subprocess.run(["ollama", "pull", VISION_MODEL], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    open("/content/Modelfile.vision", "w").write(f"FROM {VISION_MODEL}\nPARAMETER draft_num_predict {DRAFT}\nPARAMETER num_ctx 65536\n")
    subprocess.run("ollama create bolt-e4b-fast -f /content/Modelfile.vision", shell=True, check=True, capture_output=True)
    vision_tag = "bolt-e4b-fast"
    done("download the vision model", t)
if DETECTOR != "none":
    t = time.time()
    subprocess.run("python3 -c 'import ultralytics' 2> /dev/null || pip -q install ultralytics > /content/pip_ultralytics.log 2>&1", shell=True)
    done("install Ultralytics", t)
t = time.time()
assert start_server(DETECTOR, vision_tag)
if vision_tag:   # load it now so the first "what do you see?" does not wait
    body = {"model": vision_tag, "stream": False, "think": False, "keep_alive": -1, "options": {"num_predict": 8}, "messages": [{"role": "user", "content": "Say OK."}]}
    json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:11434/api/chat", json.dumps(body).encode(), {"Content-Type": "application/json"}), timeout=1200))
    done("load the vision model onto the GPU", t)
info = {}
if DETECTOR != "none":
    t = time.time()
    for _ in range(200):
        info = json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:8765/mantis/info", headers={"Authorization": "Bearer " + TOKEN}), timeout=20))
        if (info.get("detector") or {}).get("state") in ("ready", "failed"): break
        time.sleep(3)
    done("build the detector for this GPU", t)
    print(info.get("detector"))
print(subprocess.run("ollama ps; nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader; free -m | sed -n 2p", shell=True, capture_output=True, text=True).stdout)
print("PASS" if DETECTOR == "none" or (info.get("detector") or {}).get("state") == "ready" else "FAIL: see /content/mantis_server.log")
'''),
    md("## 6. Self-test, then keep serving\n\nEight spoken-style commands through the server: the right action must come back, and out-of-scope requests must produce no action."),
    code(r'''
r = subprocess.run(["python3", "tests/eval_commands.py", "http://127.0.0.1:8765", tok_path, "tests/example_manifest.json", "tests/example_cases.json",
                    "/content/mantis_selftest.json"], cwd="/content/mantisclaw", capture_output=True, text=True)
print(r.stdout[-2500:])
'''),
    md("""
Leave the next cell running while you use the page. It prints a line every five minutes and **releases the VM** after
`IDLE_MIN` minutes without a request from your page. Interrupt it to keep the VM without the idle release (the time
limit from step 1 still applies).
"""),
    code(r'''
from google.colab import runtime
shown = 0
while True:
    try: last = int(open("/content/mantis_last_request").read())
    except Exception: last = int(T0)
    idle = (time.time() - last) / 60
    if time.time() - shown >= 300:
        try:
            s = json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:8765/mantis/info", headers={"Authorization": "Bearer " + TOKEN}), timeout=20))["stats"]
        except Exception: s = {}
        print(f"{time.strftime('%H:%M:%S')} UTC  up {int((time.time() - T0) / 60)} min  requests {s}  idle {idle:.0f} min", flush=True); shown = time.time()
    if idle >= IDLE_MIN:
        print(f"no request for {IDLE_MIN} minutes: releasing the VM"); break
    time.sleep(30)
runtime.unassign()
'''),
    md("""
## A NemoClaw sandbox in front of this server (from a machine that runs Docker)

The server above also answers as a model endpoint (`<address>/v1`) and as an MCP server (`<address>/mcp`). On a Linux
machine or cloud container with Docker, this gives you an OpenClaw agent inside an NVIDIA OpenShell sandbox whose only
way to act is the page's actions:

```bash
export NEMOCLAW_DISABLE_TELEMETRY=1 COMPATIBLE_API_KEY='<token>' MANTIS_TOKEN='<token>'
git clone https://github.com/grassyhilltop/mantisclaw && cd mantisclaw
ENDPOINT_URL=<address>/v1 MODEL=bolt-e4b-fast SANDBOX=mantis TIER=restricted nemoclaw/setup_container.sh
nemoclaw mantis mcp add mantis --url <address>/mcp --env MANTIS_TOKEN        # add --deny-tool <action> to forbid single actions
nemoclaw mantis agent --agent main -m "Using the mantis tools, turn the depth map off and set the confidence to 0.8."
```

Open the MantisClaw page and connect it to this server first: the sandbox learns the page's actions when the MCP server
is added (`nemoclaw mantis mcp restart mantis` refreshes them). Measured with the sandbox in a cloud container and
Bolt E4B on a T4: about 60 s for a two-action request, against 0.3 s for the direct controller, because OpenClaw sends
a 25,000-token prompt and takes several model turns.

`nemoclaw/README.md` in the repository has what was measured with this layout and its limits.
"""),
]
for i, c in enumerate(CELLS):
    c["id"] = "mc-%02d" % i
nb = {"cells": CELLS, "metadata": {"accelerator": "GPU", "colab": {"gpuType": "T4", "provenance": []},
                                   "kernelspec": {"display_name": "Python 3", "name": "python3"}, "language_info": {"name": "python"}},
      "nbformat": 4, "nbformat_minor": 5}
Path(A.out).write_text(json.dumps(nb, indent=1) + "\n")
print("wrote", A.out, len(CELLS), "cells")
