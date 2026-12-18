"""Write colab/mantisclaw_colab.ipynb: a MantisClaw agent server on a Colab GPU, from an empty VM, timed step by step.

Usage: python3 colab/make_notebook.py [--model TAG] [--idle-min N] [--cap-min N] [--ref BRANCH] [--no-artifacts] [--out PATH]
The options exist to write a test copy; the committed notebook uses the defaults (a T4).
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ap = argparse.ArgumentParser()
ap.add_argument("--model", default="nemotron-3.5-bolt:e2b")
ap.add_argument("--vision-model", default="nemotron-3.5-bolt:e4b")
ap.add_argument("--idle-min", type=int, default=240)
ap.add_argument("--cap-min", type=int, default=720)
ap.add_argument("--ref", default="main")
ap.add_argument("--no-artifacts", action="store_true")
ap.add_argument("--page", choices=["mantisclaw", "fast-eyes"], default="mantisclaw", help="which page step 4's link opens")
ap.add_argument("--out", default=None)
A = ap.parse_args()
if A.out is None:
    A.out = str(ROOT / "colab" / ("fasteyes_colab.ipynb" if A.page == "fast-eyes" else "mantisclaw_colab.ipynb"))
PAGE_NAME = "Fast Eyes" if A.page == "fast-eyes" else "MantisClaw"
PAGE_URL = f"https://grassyhilltop.github.io/{A.page}/"
OTHER_NAME, OTHER_URL = ("MantisClaw", "https://grassyhilltop.github.io/mantisclaw/") if A.page == "fast-eyes" else ("Fast Eyes", "https://grassyhilltop.github.io/fast-eyes/")


def md(s):
    return {"cell_type": "markdown", "metadata": {}, "source": s.strip("\n").splitlines(True)}


def code(s):
    return {"cell_type": "code", "metadata": {}, "execution_count": None, "outputs": [], "source": s.strip("\n").splitlines(True)}


CELLS = [
    md("""
# MantisClaw on a Colab GPU: an agent for your camera page in about two minutes

Run this notebook top to bottom (**Runtime > Run all**). It turns an empty Colab GPU into a MantisClaw agent server and
prints a link back to the {PAGE_NAME} page. A **T4** GPU is enough. Use a **paid runtime** (Pay As You Go or Pro):
Colab's FAQ does not allow free runtimes to be used mainly through another web UI, which is what the page does.

| Step | What happens |
|---|---|
| 1 | settings, a hard time limit on the VM, GPU check; the tunnel and two prebuilt files start downloading in the background |
| 2 | fetch MantisClaw and build its guard (a small C++ program that checks every action the model proposes) |
| 3 | install Ollama and download **NVIDIA Nemotron 3.5 Bolt E2B**, the fast model that turns your words into page actions |
| 4 | start the MantisClaw server behind a private-by-token tunnel; **the link to click appears here; open it once it says READY** |
| 5 | while you already use the agent: add the vision model (**Bolt E4B**, for "what do you see?") and the GPU detector (YOLO26 on TensorRT) |
| 6 | a self-test, then keep serving; the VM releases itself when idle |

Measured on a Colab T4 (17 December 2026, `results/colab_t4/` in the repository): one spoken command takes about
0.3 s with Bolt E2B (70 to 90 tokens a second); Bolt E4B answers at 48 tokens a second with NVIDIA's DFlash drafter off
and 28 with it on, so this notebook turns it off on this GPU; YOLO26n runs at 2.7 ms a frame on TensorRT FP16 against
11.7 ms on PyTorch.

**Why it starts fast.** The first time a model runs on a fresh GPU, the NVIDIA driver compiles its CUDA kernels, which
took about two minutes on a T4, and TensorRT spends about five minutes building the detector's engine. Both results
depend only on the GPU model and the software versions, so this notebook downloads them ready-made (made on a Colab T4,
checked by SHA-256) when the VM matches, and builds them itself when it does not.

**Tested versions.** The notebook installs the versions it was tested with (Ollama 0.40.23, cloudflared 2026.12.1,
Ultralytics 8.4.244, TensorRT 11.5.0.63) and checks the SHA-256 of each program it downloads before using it (TensorRT
by its version). If a file no longer matches, the step stops and says so; set `LATEST = True` in step 1 to take
whatever is current instead.

**What the agent can do.** Only what the page offers: each control on the page is one action, and the guard refuses
anything else (a link, a download, a shell command, an action the page does not list, a value out of range). The model
gets no shell, browser or network tool. This is an allowlist enforced by the server, not a kernel sandbox: a Colab VM
cannot run NVIDIA OpenShell (it blocks the Linux features OpenShell needs). The last section shows how to put a full
NemoClaw sandbox in front of this server from a machine that runs Docker.

**Secrets:** none needed. **Cost:** a T4 uses about 1.3 compute units (roughly $0.13) an hour; the notebook releases the
VM 4 hours after the last use (a connected page open in front counts) and at a hard cap of 12 hours.
"""),
    md("## 1. Settings, the time limit, the GPU"),
    code(f'''
PAGE_NAME, PAGE_URL = "{PAGE_NAME}", "{PAGE_URL}"          # the page step 4's link opens
OTHER_NAME, OTHER_URL = "{OTHER_NAME}", "{OTHER_URL}"   # the same agent works there too
MODEL = "{A.model}"       # turns words into page actions. Bolt E2B: text only, 4 GB, the fastest on a T4.
VISION_MODEL = "{A.vision_model}"  # answers questions about the camera picture (step 5). "none" to skip.
DRAFT = "auto"                       # NVIDIA's DFlash drafter for Bolt E4B. auto: off on a T4, where it is slower (48 against 28
                                     # tokens a second), on for newer GPUs, where it helps (L4, llama.cpp: 74 against 64). Or 0 (off), -1 (on)
DETECTOR = "yolo26n.pt"              # the detector for step 5 ("none" to skip it)
PREBUILT = {not A.no_artifacts}                      # use the ready-made CUDA kernel cache and TensorRT engine when this VM matches
CAP_MIN = {A.cap_min}                        # the VM releases itself this many minutes from now, whatever happens
IDLE_MIN = {A.idle_min}                        # ... or after this many minutes without a command, a detection frame, an MCP call
                                     # or a connected page open in front (the VM stays while it is)
CTX = 8192                           # context window: the agent's prompts are small, and a small window is faster to set up
LATEST = False                       # True: take whatever is current instead of the tested versions, as before
REF = "{A.ref}"
ART = "https://raw.githubusercontent.com/grassyhilltop/mantisclaw/artifacts/t4"
TESTED = {{                           # what this notebook was tested with (Colab T4, 17 December 2026): version, file, SHA-256
    "ollama": ("0.40.23", "https://github.com/ollama/ollama/releases/download/v0.40.23/ollama-linux-amd64.tar.zst",
               "fbf188459b018a528cfac8b6b0c084bf090999a4d68e7508d74cc714b30b5963"),   # the prebuilt kernel cache's version
    "cloudflared": ("2026.12.1", "https://github.com/cloudflare/cloudflared/releases/download/2026.12.1/cloudflared-linux-amd64",
                    "0b11d07d65a43a66da5f9a883a8defe8aa5da0d69b4cfcf461601cd32cbf7657"),
    "ultralytics": ("8.4.244", "https://files.pythonhosted.org/packages/f9/8b/b24a4ea2288a748a96a877dc8fb01aa18f4b99d9bd5bbee9037d115b2686/"
                    "ultralytics-8.4.244-py3-none-any.whl", "9db3832e0cfe2d0212a6bf518c2976c55cb760ee976d5a2ca415aa260f5552e5"),
    "tensorrt": ("tensorrt-cu13==11.5.0.63", "", ""),   # by version only: NVIDIA's package fetches its own libraries
}}

import hashlib, json, os, re, subprocess, threading, time, urllib.request
T0 = time.time(); STEPS = {{}}; BG = {{}}
os.environ.update(MODEL=MODEL, CTX=str(CTX), REF=REF)
def done(step, t):
    STEPS[step] = round(time.time() - t, 1); print(f"{{step}}: {{STEPS[step]}} s   (since start: {{time.time() - T0:.0f}} s)")
def sh(cmd, **kw):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True, **kw)
def fetch(what, url, sha, out=None, cmd=None):
    """Download url once, into the file out or into the shell command cmd, hashing it on the way, and stop if it is not
    the tested file. Nothing downloaded runs before this check (cmd only unpacks it, into a directory of its own)."""
    h, part = hashlib.sha256(), f"{{out}}.part"
    unpack = subprocess.Popen(cmd, shell=True, stdin=subprocess.PIPE) if cmd else None
    w = unpack.stdin if unpack else open(part, "wb")
    with urllib.request.urlopen(url, timeout=60) as r:
        for chunk in iter(lambda: r.read(1 << 20), b""):
            h.update(chunk)
            try: w.write(chunk)
            except BrokenPipeError: pass         # the unpacking stopped: the checks below say why
    try: w.close()
    except BrokenPipeError: pass
    rc = unpack.wait() if unpack else 0
    if h.hexdigest() != sha:
        if out: os.remove(part)
        raise RuntimeError(f"{{what}}: {{url.rsplit('/', 1)[1]}} is not the tested file.\\n  expected SHA-256 {{sha}}\\n"
                           f"  actual   SHA-256 {{h.hexdigest()}}\\nSet LATEST = True in step 1 to take the current version anyway.")
    assert rc == 0, f"{{what}}: {{cmd}} failed"
    if out: os.replace(part, out)
if not os.path.exists("/content/.cap_armed"):
    subprocess.Popen(["bash", "-c", f"sleep {{CAP_MIN * 60}}; date -u; python3 -c 'from google.colab import runtime; runtime.unassign()'"],
                     start_new_session=True, stdout=open("/content/cap.log", "ab"), stderr=subprocess.STDOUT)   # what it did, for checking
    open("/content/.cap_armed", "w").write(str(time.time()))
print(f"time limit armed: this VM releases itself in {{CAP_MIN}} minutes")
gpu = sh("nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader").stdout.strip()
print("GPU:", gpu or "none")
if DRAFT == "auto": DRAFT = 0 if "T4" in gpu else -1
mib = int(gpu.split(",")[1].split()[0]) if gpu else 0
need = 22900 if MODEL in ("nemotron-3.5-bolt", "nemotron-3.5-bolt:latest") else 9000 if "e4b" in MODEL else 4500
if VISION_MODEL != "none": need = max(need, 11000)

ZSTD = threading.Event()
def tools():       # in the background: zstd, which both Ollama's download and the kernel cache need (one apt run, not two at once)
    if sh("command -v zstd").returncode != 0:
        sh("apt-get -o DPkg::Lock::Timeout=180 update -qq; apt-get -o DPkg::Lock::Timeout=180 install -y -qq zstd")
    ZSTD.set()

def tunnel():      # in the background: a Cloudflare quick tunnel to the port the server will listen on
    if not os.path.exists("/usr/local/bin/cloudflared"):
        if LATEST:
            sh("curl -fsSL -o /usr/local/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x /usr/local/bin/cloudflared")
        else:
            try: fetch("cloudflared " + TESTED["cloudflared"][0], *TESTED["cloudflared"][1:], out="/usr/local/bin/cloudflared")
            except Exception as e: BG["tunnel_err"] = str(e); return       # step 4 reports it
            os.chmod("/usr/local/bin/cloudflared", 0o755)
    if sh("pgrep -x cloudflared").returncode != 0:
        open("/content/cloudflared.log", "w").close()
        subprocess.Popen(["cloudflared", "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:8765"], start_new_session=True,
                         stdin=subprocess.DEVNULL, stdout=open("/content/cloudflared.log", "ab"), stderr=subprocess.STDOUT)

def prebuilt():    # in the background: the ready-made kernel cache and detector engine, only if made for this GPU and driver
    BG["art"] = None
    try:
        man = json.load(urllib.request.urlopen(ART + "/manifest.json", timeout=30))
        name, _, drv = [x.strip() for x in gpu.split(",")]
        BG["man"] = man if (man["gpu"], man["driver"]) == (name, drv) else None
        if man["gpu"] != name or man["driver"] != drv:
            BG["art_note"] = f"made for {{man['gpu']}} with driver {{man['driver']}}; this VM differs, so it will build its own"; return
        made = (man.get("ollama"), (man.get("pip") or {{}}).get("tensorrt"))
        if not LATEST and made != (TESTED["ollama"][0], TESTED["tensorrt"][0]):    # they only work with the versions they were made with
            BG["art_note"] = f"made with Ollama {{made[0]}} and {{made[1]}}, not the tested versions installed here; this VM will build its own"; return
        os.makedirs("/content/art", exist_ok=True)
        for fname, meta in man["files"].items():
            data = b"".join(urllib.request.urlopen(f"{{ART}}/{{p}}", timeout=300).read() for p in meta["parts"])
            if hashlib.sha256(data).hexdigest() != meta["sha256"]:
                BG["art_note"] = f"{{fname}} did not match its checksum; ignoring the prebuilt files"; return
            open("/content/art/" + fname, "wb").write(data)
        if not os.path.isdir(os.path.expanduser("~/.nv/ComputeCache")):
            os.makedirs(os.path.expanduser("~/.nv"), exist_ok=True)
            ZSTD.wait(timeout=240)
            if sh("zstd -dc /content/art/nv_computecache.tar.zst | tar -C ~/.nv -xf -").returncode != 0:
                BG["art_note"] = "the kernel cache could not be unpacked; this VM will compile its own"; return
        BG["art"] = man
    except Exception as e:
        BG["art_note"] = f"not available ({{type(e).__name__}}); this VM will build its own"

threads = [threading.Thread(target=tunnel, daemon=True)] + ([threading.Thread(target=prebuilt, daemon=True)] if PREBUILT and gpu else [])
for th in threads + [threading.Thread(target=tools, daemon=True)]: th.start()
assert mib >= need, f"FAIL: these models need about {{need}} MiB of GPU memory and this runtime has {{mib}}. Runtime > Change runtime type > T4 GPU."
print("PASS")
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
assert r.returncode == 0, "FAIL: the guard's tests did not pass; the server is not started with it\n" + r.stdout[-2000:] + r.stderr[-1000:]
print("PASS")
'''),
    md("""
## 3. Ollama and the model

Ollama serves the model with llama.cpp's CUDA backend, every layer on the GPU. What makes a turn fast here, each
measured on a T4 (`results/colab_t4/bench/` in the repository): the model's "thinking" switched off (0.3 s a command
instead of 3.8 s), a small fast model for control, a context no larger than the job needs, the model kept loaded, and
the CUDA kernels already compiled (a first load of a few seconds instead of about 150 s).
"""),
    code(r'''
t = time.time()
for _ in range(140 if LATEST else 0):   # LATEST: the prebuilt files say which Ollama version they were made with; wait for that (their download times out at 30 s)
    if "man" in BG or "art_note" in BG or len(threads) < 2: break
    time.sleep(0.25)
OLLAMA_VERSION = (BG.get("man") or {}).get("ollama", "") if LATEST else TESTED["ollama"][0]   # LATEST and empty: the current release
ZSTD.wait(timeout=240)
assert sh("command -v zstd").returncode == 0, "zstd could not be installed (apt): run this cell again"
if sh("command -v ollama").returncode != 0:
    if LATEST:
        subprocess.run("curl -fsSL https://ollama.com/install.sh | " + (f"OLLAMA_VERSION={OLLAMA_VERSION} " if OLLAMA_VERSION else "") + "sh > /content/ollama_install.log 2>&1", shell=True, check=True)
    else:          # the file Ollama's installer fetches for this version, checked, then put where the installer puts it
        new = "/usr/local/.ollama-new"; sh(f"rm -rf {new}; mkdir -p {new}")
        fetch("Ollama " + OLLAMA_VERSION, *TESTED["ollama"][1:], cmd=f"zstd -dcq | tar -C {new} -xf -")
        assert sh(f"rm -rf /usr/local/lib/ollama && mv {new}/lib/ollama /usr/local/lib/ && mv {new}/bin/ollama /usr/local/bin/ && rm -rf {new}").returncode == 0, "Ollama could not be put in place"
if sh("curl -sf http://127.0.0.1:11434/api/version").returncode != 0:
    env = dict(os.environ, OLLAMA_HOST="127.0.0.1:11434", OLLAMA_KEEP_ALIVE="-1", OLLAMA_NUM_PARALLEL="1", OLLAMA_MAX_LOADED_MODELS="2",
               OLLAMA_FLASH_ATTENTION="1", OLLAMA_CONTEXT_LENGTH=str(CTX))
    subprocess.Popen(["ollama", "serve"], env=env, start_new_session=True, stdin=subprocess.DEVNULL,
                     stdout=open("/content/ollama_serve.log", "ab"), stderr=subprocess.STDOUT)
    for _ in range(30):
        if sh("curl -sf http://127.0.0.1:11434/api/version").returncode == 0: break
        time.sleep(1)
done("install and start Ollama", t)
t = time.time()
subprocess.run(["ollama", "pull", MODEL], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
done("download the model", t)
for th in threads[1:]: th.join(timeout=240)      # the kernel cache must be in place before the first load
print("prebuilt CUDA kernel cache:", "in place" if BG.get("art") else BG.get("art_note", "not used"))
t = time.time()
body = {"model": MODEL, "stream": False, "think": False, "keep_alive": -1, "options": {"num_ctx": CTX, "num_predict": 8}, "messages": [{"role": "user", "content": "Say OK."}]}
r = json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:11434/api/chat", json.dumps(body).encode(), {"Content-Type": "application/json"}), timeout=900))
done("load the model onto the GPU", t)
ps = sh("ollama ps").stdout; print(ps)
print("PASS" if "100% GPU" in ps else "FAIL: the model is not fully on the GPU")
'''),
    md("""
## 4. Start the server and get your link

A random token is made here and dies with the VM. The server refuses every request without it. **The link below holds
the token (after the `#`, which browsers do not send to web servers): treat it like a password** and clear this cell's
output before sharing the notebook.
"""),
    code(r'''
import secrets
t = time.time()
tok_path = "/content/mantis_token"
if not os.path.exists(tok_path):
    fd = os.open(tok_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600); os.write(fd, secrets.token_urlsafe(36).encode()); os.close(fd)
TOKEN = open(tok_path).read().strip()

def start_server(detector, vision="", engine="", tensorrt_pip=""):
    sh("pkill -f mantis_server.py"); time.sleep(1)
    extra = (["--vision-model", vision] if vision else []) + (["--engine", engine] if engine else []) + (["--tensorrt-pip", tensorrt_pip] if tensorrt_pip else [])
    subprocess.Popen(["python3", "server/mantis_server.py", "--token-file", tok_path, "--listen", "127.0.0.1:8765", "--model", MODEL,
                      "--num-ctx", str(CTX), "--draft", str(DRAFT), "--detector", detector, "--page-keeps-alive"] + extra,
                     cwd="/content/mantisclaw", start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=open("/content/mantis_server.log", "ab"), stderr=subprocess.STDOUT)
    for _ in range(40):
        if sh("curl -sf http://127.0.0.1:8765/health").returncode == 0: return True
        time.sleep(0.5)
    return False

assert start_server("none"), "the server did not start: see /content/mantis_server.log"
threads[0].join(timeout=120)
assert "tunnel_err" not in BG, "FAIL: " + BG.get("tunnel_err", "")
URL = None
for _ in range(90):
    m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", open("/content/cloudflared.log").read()) if os.path.exists("/content/cloudflared.log") else None
    if m: URL = m.group(0); break
    time.sleep(1)
assert URL, "no tunnel address: see /content/cloudflared.log"
def status(u, tok=None):
    try: return urllib.request.urlopen(urllib.request.Request(u, headers={"Authorization": "Bearer " + tok} if tok else {}), timeout=20).status
    except urllib.error.HTTPError as e: return e.code
    except Exception: return 0
def via_tunnel(path):
    # A brand-new tunnel address is often unknown to this VM's DNS for a minute, and a "not found" asked too early is
    # then remembered. So ask Cloudflare's resolver directly (DNS over HTTPS), and plain DNS only if curl cannot.
    for doh in ("--doh-url https://1.1.1.1/dns-query", ""):
        code = sh(f"curl -s -m 15 -o /dev/null -w '%{{http_code}}' {doh} {URL}{path}").stdout.strip()
        if code not in ("", "000"): return int(code)
    return 0
a, b = status("http://127.0.0.1:8765/mantis/info"), status("http://127.0.0.1:8765/mantis/info", TOKEN)
print(f"on this VM: without the token HTTP {a}   with the token HTTP {b}")
assert (a, b) == (401, 200), "FAIL: the server must refuse a request without the token and answer one with it; no link is printed"
done("start the server", t)
print("PASS")
def show_link(note=""):
    print(f"\n{note}Your link to the {PAGE_NAME} page (it holds the token: treat it like a password):\n\n  {PAGE_URL}#u={URL}&k={TOKEN}\n")
    print(f"The same agent on the {OTHER_NAME} page:  {OTHER_URL}#u={URL}&k={TOKEN}\n")
    print(f"Or paste on the page:  address {URL}   token {TOKEN}\n", flush=True)
def new_tunnel():
    # A new Cloudflare quick tunnel, so a new address: Cloudflare sometimes takes many minutes to publish one, or never
    # does (17 and 18 Dec 2026). The server, the models and the token stay as they are.
    global URL
    sh("pkill -x cloudflared"); time.sleep(1)
    open("/content/cloudflared.log", "w").close()
    subprocess.Popen(["cloudflared", "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:8765"], start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=open("/content/cloudflared.log", "ab"), stderr=subprocess.STDOUT)
    for _ in range(60):
        m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", open("/content/cloudflared.log").read())
        if m: URL = m.group(0); return True
        time.sleep(1)
    return False
show_link()
# Cloudflare has to publish a new tunnel address before anyone can reach it: usually seconds, sometimes minutes. Wait
# here until it answers, then say READY; an address that has not answered after 4 minutes is replaced (twice at most).
print("Waiting until the tunnel answers (Cloudflare can take a few minutes to publish a new address) ...", flush=True)
t, h, said, since, renewed = time.time(), 0, 0, T0, 0
while time.time() - t < 600:
    h = via_tunnel("/health")
    if h == 200: break
    if time.time() - since > 240 and renewed < 2:
        renewed += 1
        if new_tunnel(): show_link(f"NEW LINK: Cloudflare had not published the last address after 4 minutes. Use this one instead.\n")
        since = time.time()
        continue
    if time.time() - said >= 30: print(f"  {time.time() - T0:.0f} s from the first cell: not reachable yet", flush=True); said = time.time()
    time.sleep(5)
p = via_tunnel("/mantis/info") if h == 200 else 0
done("the tunnel answers", t)
TOTAL = time.time() - T0
if (h, p) == (200, 401): print(f"\nREADY: the link above works now. Open it and click Connect.")
else: print("\nWARNING: the tunnel still does not answer from this VM. Try the last link anyway (the page waits for it);"
            " the last cell below keeps checking and prints a new link if the address never comes up.")
print(f"\n=== Time to agent: {TOTAL:.0f} s from the first cell ===")
for k, v in STEPS.items(): print(f"  {v:7.1f} s  {k}")
json.dump({"time_to_agent_s": round(TOTAL), "steps_s": STEPS, "gpu": gpu, "model": MODEL, "prebuilt": bool(BG.get("art"))}, open("/content/mantis_timeline.json", "w"), indent=1)
'''),
    md("""
## 5. Add the vision model and the GPU detector (optional)

Run this while you already use the agent. It downloads **Bolt E4B** for questions about the camera picture and makes
a copy of it named `bolt-e4b-fast` with a 64k context (the size a NemoClaw sandbox agent needs) and, on a T4, the drafter off,
installs Ultralytics, and restarts the server (a second or two) with a YOLO detector. The detector answers on PyTorch
within about a minute and moves itself to TensorRT FP16 in the background (about four times faster per frame): with
the prebuilt engine that takes as long as installing TensorRT, a few minutes; without it, about five minutes more to
build the engine for this GPU. The page shows which one is answering.
"""),
    code(r'''
vision_tag = ""
if VISION_MODEL != "none":
    t = time.time()
    subprocess.run(["ollama", "pull", VISION_MODEL], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    draft = f"PARAMETER draft_num_predict {DRAFT}\n" if DRAFT >= 0 else ""
    open("/content/Modelfile.vision", "w").write(f"FROM {VISION_MODEL}\n{draft}PARAMETER num_ctx 65536\n")
    subprocess.run("ollama create bolt-e4b-fast -f /content/Modelfile.vision", shell=True, check=True, capture_output=True)
    vision_tag = "bolt-e4b-fast"
    done("download the vision model", t)
engine = trt_pip = ""
if DETECTOR != "none":
    t = time.time()
    if LATEST:     # the versions the prebuilt engine was made with; empty means "whatever is current"
        pins = (BG.get("art") or {}).get("pip", {})
        sh("python3 -c 'import ultralytics' 2> /dev/null || pip -q install ultralytics" + ("==" + pins["ultralytics"] if pins.get("ultralytics") else "") + " > /content/pip_ultralytics.log 2>&1")
    else:          # the tested versions (also the prebuilt engine's); the server installs this TensorRT whether or not it builds the engine
        pins = {"tensorrt": TESTED["tensorrt"][0]}; trt_pip = pins["tensorrt"]
        if sh("python3 -c 'import ultralytics'").returncode != 0:
            whl = "/content/" + TESTED["ultralytics"][1].rsplit("/", 1)[1]
            fetch("Ultralytics " + TESTED["ultralytics"][0], *TESTED["ultralytics"][1:], out=whl)
            sh(f"pip -q install {whl} > /content/pip_ultralytics.log 2>&1")
    if pins.get("tensorrt") and os.path.exists("/content/art/" + DETECTOR.replace(".pt", ".engine")):
        engine, trt_pip = "/content/art/" + DETECTOR.replace(".pt", ".engine"), pins["tensorrt"]
    done("install Ultralytics", t)
    print("TensorRT engine:", "prebuilt, loads once TensorRT is installed" if engine else "will be built on this GPU in the background")
t = time.time()
assert start_server(DETECTOR, vision_tag, engine, trt_pip)
if vision_tag:   # load it now so the first "what do you see?" does not wait
    body = {"model": vision_tag, "stream": False, "think": False, "keep_alive": -1, "options": {"num_predict": 8}, "messages": [{"role": "user", "content": "Say OK."}]}
    json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:11434/api/chat", json.dumps(body).encode(), {"Content-Type": "application/json"}), timeout=1200))
    done("load the vision model onto the GPU", t)
    t = time.time()   # Ollama may have set the control model aside to make room while loading; bring it back now, not on your first command
    body = {"model": MODEL, "stream": False, "think": False, "keep_alive": -1, "options": {"num_ctx": CTX, "num_predict": 4}, "messages": [{"role": "user", "content": "Say OK."}]}
    json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:11434/api/chat", json.dumps(body).encode(), {"Content-Type": "application/json"}), timeout=900))
    done("control model back in place", t)
info = {}
if DETECTOR != "none":
    t = time.time()
    for _ in range(200):
        info = json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:8765/mantis/info", headers={"Authorization": "Bearer " + TOKEN}), timeout=20))
        if (info.get("detector") or {}).get("state") in ("ready", "failed"): break
        time.sleep(3)
    done("detector answering", t)
    print(info.get("detector"), "\n(the keep-serving cell below reports when TensorRT takes over)")
print(sh("ollama ps; nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader; free -m | sed -n 2p").stdout)
print("PASS" if DETECTOR == "none" or (info.get("detector") or {}).get("state") == "ready" else "FAIL: see /content/mantis_server.log")
'''),
    md("## 6. Self-test, then keep serving\n\nThe 32 spoken-style requests of the command eval, with the page's own 18 actions: the right action must come back, and out-of-scope requests must produce no action (Bolt E2B on a T4 got 30 of 32). Below 28 the cell says FAIL; the agent keeps running either way, so that the next cell can release the VM."),
    code(r'''
r = subprocess.run(["python3", "tests/eval_commands.py", "http://127.0.0.1:8765", tok_path, "tests/fasteyes_manifest.json", "tests/fasteyes_cases.json",
                    "/content/mantis_selftest.json"], cwd="/content/mantisclaw", capture_output=True, text=True)
print(r.stdout[-4000:] + r.stderr[-1500:])
try: s = json.loads(r.stdout.strip().splitlines()[-1])
except Exception: s = {}
print("PASS" if s.get("passed", 0) >= 28 else f"FAIL: {s['passed']} of {s['total']} right, 28 expected (every answer is in /content/mantis_selftest.json)" if s else "FAIL: the eval did not finish (its output is above)")
'''),
    md("""
Leave the next cell running while you use the page. It prints a line every five minutes and **releases the VM** after
`IDLE_MIN` minutes without a command, a question, a detection frame, an MCP call or a connected page open in front
(its tab showing: the VM stays while it is). Interrupt it to keep the VM without the idle release (the time
limit from step 1 still applies). It also watches the tunnel: if its address stops answering for a few minutes while
nobody is using the page, it starts a new tunnel and prints a **NEW LINK** here (same server, same token). If the page
cannot connect, look here for the newest link before running anything again.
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
            s = json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:8765/mantis/info", headers={"Authorization": "Bearer " + TOKEN}), timeout=20))
        except Exception: s = {}
        print(f"{time.strftime('%H:%M:%S')} UTC  up {int((time.time() - T0) / 60)} min  requests {s.get('stats', {})}  detector {(s.get('detector') or {}).get('backend')}  idle {idle:.0f} min", flush=True); shown = time.time()
    if idle >= IDLE_MIN:
        print(f"no request for {IDLE_MIN} minutes: releasing the VM"); break
    # the tunnel too: if its address stops answering (six checks in a row, a few minutes), a new tunnel and a new link (printed here);
    # never while the page is in use (a request in the last 3 minutes came through the tunnel, so it works)
    tun_fail = 0 if time.time() - last < 180 or via_tunnel("/health") == 200 else globals().get("tun_fail", 0) + 1
    if tun_fail >= 6 and new_tunnel():
        show_link(f"{time.strftime('%H:%M:%S')} UTC  NEW LINK: the tunnel's address stopped answering. Use this one; the server and token are the same.\n"); tun_fail = 0
    time.sleep(30)
runtime.unassign()
'''),
    md("""
## A NemoClaw sandbox in front of this server (from a machine that runs Docker)

The server above also answers as a model endpoint (`<address>/v1`) and as an MCP server (`<address>/mcp`). On a Linux
machine or cloud container with Docker, this gives you an OpenClaw agent inside an NVIDIA OpenShell sandbox with the
page's actions as its MCP tools. It keeps its own shell and file tools, which OpenShell confines; its network reaches
NemoClaw's baseline hosts, this model route and `/mcp`. The page's actions are its only tools that reach the page.
`tools/sandbox_up.sh <address> [action to deny ...]` does the steps below in one command:

```bash
export NEMOCLAW_DISABLE_TELEMETRY=1 COMPATIBLE_API_KEY='<token>' MANTIS_TOKEN='<token>'
git clone https://github.com/grassyhilltop/mantisclaw && cd mantisclaw
ENDPOINT_URL=<address>/v1 MODEL=bolt-e4b-fast SANDBOX=mantis TIER=restricted nemoclaw/setup_container.sh
nemoclaw mantis mcp add mantis --url <address>/mcp --env MANTIS_TOKEN        # --deny-tool <action> --deny-tool mantis_do forbids an action
nemoclaw mantis agent --agent main --session-id "demo-$(date +%s)" -m "Using the mantis tools, turn the depth map off and set the confidence to 0.8."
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
    if c["cell_type"] == "markdown":                 # the intro names the page this notebook links to
        c["source"] = [line.replace("{PAGE_NAME}", PAGE_NAME) for line in c["source"]]
nb = {"cells": CELLS, "metadata": {"accelerator": "GPU", "colab": {"gpuType": "T4", "provenance": []},
                                   "kernelspec": {"display_name": "Python 3", "name": "python3"}, "language_info": {"name": "python"}},
      "nbformat": 4, "nbformat_minor": 5}
Path(A.out).write_text(json.dumps(nb, indent=1) + "\n")
print("wrote", A.out, len(CELLS), "cells")
