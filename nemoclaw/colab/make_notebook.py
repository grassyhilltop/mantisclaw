"""Write colab/nemoclaw_bolt_colab.ipynb: NVIDIA Nemotron 3.5 Bolt on a Colab GPU, served to a NemoClaw sandbox.

Usage: python3 nemoclaw/colab/make_notebook.py [--model TAG] [--idle-min N] [--cap-min N] [--out PATH]
The notebook embeds model_test.py and auth_proxy.py from this directory, so it runs the code that was tested.
The options exist to write a test copy (a small model, a short idle time); the committed notebook uses the defaults.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]

ap = argparse.ArgumentParser()
ap.add_argument("--model", default="nemotron-3.5-bolt")
ap.add_argument("--idle-min", type=int, default=30)
ap.add_argument("--cap-min", type=int, default=120)
ap.add_argument("--out", default=str(ROOT / "colab" / "nemoclaw_bolt_colab.ipynb"))
A = ap.parse_args()


def md(s):
    return {"cell_type": "markdown", "metadata": {}, "source": s.strip("\n").splitlines(True)}


def code(s):
    return {"cell_type": "code", "metadata": {}, "execution_count": None, "outputs": [], "source": s.strip("\n").splitlines(True)}


def embed(name):
    return "%%writefile /content/nc/" + name + "\n" + (HERE / name).read_text()


CELLS = [
    md("""
# NVIDIA Nemotron 3.5 Bolt on Colab, for a NemoClaw (OpenShell) sandboxed agent

**What this notebook does.** It starts from an empty Colab GPU VM, installs Ollama, downloads **NVIDIA Nemotron 3.5 Bolt
74B-A9B** (Ollama tag `nemotron-3.5-bolt`, 25 GB, 2-bit expert weights), checks that it makes structured tool calls,
and serves it through a token-gated tunnel to a **NVIDIA NemoClaw** sandbox running on another machine.

**What it cannot do, and why.** NemoClaw runs its agent (OpenClaw) inside an **OpenShell** sandbox. OpenShell needs to
start containers (Linux namespaces) and needs the Landlock kernel feature. A Colab VM is itself a container that blocks
both (step 4 measures this), so the sandbox cannot run on Colab. The working layout is two machines:

| Machine | Runs | Needs |
|---|---|---|
| **This Colab VM** | Ollama with the Bolt model, a token check, a tunnel | a 24 GB GPU or larger (L4, A100): the model used 22,350 of 23,034 MiB on an L4 |
| **A machine that can run Docker** (a Linux box or cloud container; a Mac with Docker Desktop or Colima) | NemoClaw: the OpenShell sandbox with the OpenClaw agent inside | 4 CPUs, 8 GB RAM, 20 GB disk; no GPU |

Tested 16 December 2026 with NemoClaw v0.0.148, OpenShell 0.0.116, OpenClaw 2026.10.5 and Ollama 0.40.22: the 74B model
on a Colab L4 served a sandbox in a 4-vCPU cloud container. That run used the same steps from the command line
(`nemoclaw/colab/vm_job.sh`); this notebook itself was run top to bottom on a T4 with the small model
(`nemoclaw_bolt_colab.executed_t4_e2b.ipynb`). The record is in `nemoclaw/README.md` of the tiny-cua repository.

**Runtime:** *Runtime > Change runtime type > L4 GPU* (an A100 has more room; it was not available to test). Colab had
neither for an hour on the test day: if the runtime does not start, try again later. To try the flow on any GPU first,
set `MODEL` in step 1 to `nemotron-3.5-bolt:e2b` (4 GB, the small model of the same family).
**Secrets:** none. No NVIDIA, Hugging Face or other key is needed.
**Cost:** an L4 uses about 2.7 compute units an hour, an A100 about 5.4. The VM releases itself after `CAP_MIN` minutes
whatever happens, and step 6 releases it after `IDLE_MIN` minutes without a request.

Each step prints PASS or FAIL.
"""),
    md("## 1. Settings, the hard cap, and the GPU"),
    code(f'''
MODEL = "{A.model}"   # "nemotron-3.5-bolt" = Bolt 74B-A9B, 25 GB.  "nemotron-3.5-bolt:e2b" = 4 GB, any GPU.
CAP_MIN = {A.cap_min}                # the VM releases itself this many minutes from now, whatever happens
IDLE_MIN = {A.idle_min}                # step 6 releases the VM after this many minutes without a model request
CTX = 65536                  # context window to serve (OpenClaw's first prompt alone is about 25,000 tokens)

import os, subprocess
os.environ.update(MODEL=MODEL, CTX=str(CTX))
os.makedirs("/content/nc", exist_ok=True)
subprocess.Popen(["bash", "-c", f"sleep {{CAP_MIN * 60}}; python3 -c 'from google.colab import runtime; runtime.unassign()'"],
                 start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print(f"hard cap armed: this VM releases itself in {{CAP_MIN}} minutes")
gpu = subprocess.run("nvidia-smi --query-gpu=name,memory.total --format=csv,noheader", shell=True, capture_output=True, text=True).stdout.strip()
print("GPU:", gpu or "none")
mib = int(gpu.split(",")[1].split()[0]) if gpu else 0
need = 4000 if ":e2b" in MODEL else (9000 if ":e4b" in MODEL else 22900)   # the 74B model used 22,350 MiB at CTX 65536
print("PASS" if mib >= need else f"FAIL: {{MODEL}} needs about {{need}} MiB of GPU memory; this runtime has {{mib}}. Change the runtime type or the MODEL.")
'''),
    md("## 2. Helper files\n\nThe model test and the token-checking proxy, written to `/content/nc`. Both use only the Python standard library."),
    code(embed("model_test.py")),
    code(embed("auth_proxy.py")),
    md("""
## 3. Ollama and the model

Ollama listens on the VM's loopback address only. Measured on an L4: the 25 GB download took 2 min 50 s, and the first
reply came 3 min 20 s after the first request while the model loaded.
"""),
    code(r'''
%%bash
set -e
command -v zstd > /dev/null || { apt-get update -qq > /dev/null 2>&1; apt-get install -y -qq zstd > /dev/null 2>&1; }
command -v ollama > /dev/null || { curl -fsSL https://ollama.com/install.sh | sh > /content/nc/ollama_install.log 2>&1; }
if ! curl -sf http://127.0.0.1:11434/api/version > /dev/null; then
  OLLAMA_HOST=127.0.0.1:11434 OLLAMA_KEEP_ALIVE=-1 OLLAMA_NUM_PARALLEL=1 OLLAMA_CONTEXT_LENGTH=$CTX \
    setsid nohup ollama serve > /content/nc/ollama_serve.log 2>&1 < /dev/null &
  for i in $(seq 1 30); do curl -sf http://127.0.0.1:11434/api/version > /dev/null && break; sleep 1; done
fi
echo "Ollama $(curl -s http://127.0.0.1:11434/api/version)"
t0=$(date +%s)
ollama pull "$MODEL" 2>&1 | tr '\r' '\n' | grep -oE 'success|[Ee]rror.*' | tail -2
echo "download took $(( $(date +%s) - t0 )) s"
ollama list
ollama list | grep -q "^${MODEL%%:*}" && echo PASS || echo FAIL
'''),
    md("""
### Model check

Loads the model and measures what matters for an agent: a **structured tool call** (NemoClaw refuses a model that
answers with tool-call text instead), generation speed, and the time to read a prompt about as long as the one OpenClaw
sends on the first turn of every conversation. Measured for the 74B model on an L4: 22,350 MiB of GPU memory, 29 tokens
a second, and a 31,800-token prompt read in 40 s.
"""),
    code(r'''
import json, subprocess
subprocess.run(["python3", "/content/nc/model_test.py", MODEL, "/content/nc/model_test.json"], check=True, stdout=subprocess.DEVNULL)
r = json.load(open("/content/nc/model_test.json"))
ps = subprocess.run("ollama ps", shell=True, capture_output=True, text=True).stdout
print(ps)
print(f"load time            {r['load_s']} s")
print(f"GPU memory           {r['gpu_after_tests']}")
print(f"tool call            {r['tool_call']['calls']}")
print(f"generation           {r['generation']['tokens_per_s']} tokens/s")
print(f"long prompt          {r['long_prompt']['prompt_tokens']} tokens read in {r['long_prompt']['prompt_s']} s ({r['long_prompt']['prompt_tokens_per_s']} tokens/s)")
ok_tool = r["tool_call"]["structured"]
ok_gpu = "100% GPU" in ps
print("PASS" if ok_tool and ok_gpu else "FAIL:" + ("" if ok_tool else " no structured tool call;") + ("" if ok_gpu else " the model is not fully on the GPU (it will be slow);"))
'''),
    md("""
## 4. Why the sandbox itself cannot run here

OpenShell's sandbox needs the kernel to allow new namespaces (every one of its drivers starts a container or a small VM)
and needs Landlock for its file rules. This cell asks the Colab kernel for each. Expect every line to say **blocked**:
that is the measured reason the agent's sandbox runs on another machine. Nothing is installed or changed.
"""),
    code(r'''
import ctypes, os, subprocess
libc = ctypes.CDLL(None, use_errno=True)
rows = []
for name, flag in [("user namespace", "--user"), ("network namespace", "--net"), ("mount namespace", "--mount"), ("PID namespace", "--pid")]:
    p = subprocess.run(["unshare", flag, "true"], capture_output=True, text=True)
    rows.append((name, "allowed" if p.returncode == 0 else "blocked (" + p.stderr.strip().split(": ")[-1] + ")"))
abi = libc.syscall(444, None, 0, 1)   # landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION)
rows.append(("Landlock", f"available (ABI {abi})" if abi >= 0 else "blocked (" + os.strerror(ctypes.get_errno()) + ")"))
rows.append(("/dev/kvm (for the MicroVM driver)", "present" if os.path.exists("/dev/kvm") else "absent"))
for n, v in rows:
    print(f"{n:36s} {v}")
can = all(v.startswith(("allowed", "available", "present")) for _, v in rows)
print()
print("The OpenShell sandbox can run on this VM." if can else "The OpenShell sandbox cannot run on this VM: use this VM as the model server (next step).")
'''),
    md("""
## 5. Serve the model to the sandbox machine

This starts two small processes: a proxy that refuses every request without the right `Authorization: Bearer` token,
and a Cloudflare quick tunnel that gives the proxy a public HTTPS address. The token is random, made here, and dies with
the VM. **Treat the printed token like a password** and clear this cell's output before sharing the notebook.

The cell ends by printing the commands for the sandbox machine.
"""),
    code(r'''
import os, re, secrets, subprocess, time, urllib.request
tok_path = "/content/proxy_token"
if not os.path.exists(tok_path):
    fd = os.open(tok_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.write(fd, secrets.token_urlsafe(36).encode()); os.close(fd)
TOKEN = open(tok_path).read().strip()

def up(url, headers=None):
    try:
        return urllib.request.urlopen(urllib.request.Request(url, headers=headers or {}), timeout=20).status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:
        return 0

if up("http://127.0.0.1:11500/api/version") != 401:
    subprocess.Popen(["python3", "/content/nc/auth_proxy.py", "--listen", "127.0.0.1:11500", "--upstream", "http://127.0.0.1:11434",
                      "--token-file", tok_path], start_new_session=True, stdin=subprocess.DEVNULL,
                     stdout=open("/content/nc/auth_proxy.log", "ab"), stderr=subprocess.STDOUT)
    time.sleep(2)
if not os.path.exists("/usr/local/bin/cloudflared"):
    subprocess.run("curl -fsSL -o /usr/local/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64"
                   " && chmod +x /usr/local/bin/cloudflared", shell=True, check=True)
if subprocess.run(["pgrep", "-x", "cloudflared"], capture_output=True).returncode != 0:
    open("/content/nc/cloudflared.log", "w").close()
    subprocess.Popen(["cloudflared", "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:11500"], start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=open("/content/nc/cloudflared.log", "ab"), stderr=subprocess.STDOUT)
URL = None
for _ in range(60):
    m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", open("/content/nc/cloudflared.log").read())
    if m:
        URL = m.group(0); break
    time.sleep(2)
assert URL, "no tunnel address: see /content/nc/cloudflared.log"
for _ in range(30):                      # the new address takes a few seconds to resolve
    if up(URL + "/api/version") == 401:
        break
    time.sleep(3)
no_token, with_token = up(URL + "/v1/models"), up(URL + "/v1/models", {"Authorization": "Bearer " + TOKEN})
print(f"without the token: HTTP {no_token}   with the token: HTTP {with_token}")
print("PASS" if (no_token, with_token) == (401, 200) else "FAIL")
print(f"""
================  On the sandbox machine (Linux with Docker; a Mac needs Docker Desktop or Colima running)  ================

export NEMOCLAW_DISABLE_TELEMETRY=1
export COMPATIBLE_API_KEY='{TOKEN}'

# First time: install NemoClaw and create the sandbox (about 8 minutes, no prompts)
curl -fsSL https://www.nvidia.com/nemoclaw.sh | NEMOCLAW_NON_INTERACTIVE=1 NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE=1 NEMOCLAW_YES=1 \\
  NEMOCLAW_AGENT=openclaw NEMOCLAW_PROVIDER=custom NEMOCLAW_ENDPOINT_URL={URL}/v1 NEMOCLAW_MODEL={MODEL} \\
  NEMOCLAW_CONTEXT_WINDOW={CTX} NEMOCLAW_SANDBOX_NAME=bolt-claw NEMOCLAW_POLICY_TIER=balanced bash

# Later Colab sessions (the address and the token change every time): point the existing sandbox at the new address
nemoclaw inference set --provider custom --model {MODEL} --endpoint-url {URL}/v1 --credential-env COMPATIBLE_API_KEY --sandbox bolt-claw

# Talk to the agent
nemoclaw bolt-claw agent --agent main -m "Say hello and tell me which model you are."
nemoclaw launch bolt-claw          # terminal chat
nemoclaw bolt-claw status          # sandbox, model route and policy

NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE=1 accepts NVIDIA's third-party software notice; the installer prints it.
""")
'''),
    md("""
## 6. Keep serving, then release the VM

Run this cell and leave it running while you use the agent. It prints a line every five minutes and **releases the VM**
after `IDLE_MIN` minutes without a model request (the hard cap from step 1 still applies). Interrupt the cell to keep
the VM without the idle release.
"""),
    code(r'''
import os, time
from google.colab import runtime
log = "/content/nc/ollama_serve.log"
t0 = time.time(); shown = 0
while True:
    idle = (time.time() - os.path.getmtime(log)) / 60
    if time.time() - shown >= 300:
        served = sum(" 200 " in l and "/v1/chat/completions" in l for l in open("/content/nc/auth_proxy.log", errors="replace"))
        print(f"{time.strftime('%H:%M:%S')} UTC  up {int((time.time() - t0) / 60)} min  agent requests served {served}  idle {idle:.0f} min", flush=True)
        shown = time.time()
    if idle >= IDLE_MIN:
        print(f"no request for {IDLE_MIN} minutes: releasing the VM"); break
    time.sleep(30)
runtime.unassign()
'''),
    md("""
## What to expect on the sandbox machine

Measured on 16 December 2026 (sandbox in a 4-vCPU, 16 GB cloud container; see `nemoclaw/README.md`):

* `nemoclaw bolt-claw status` shows the sandbox `Ready`, the model route healthy and the policy presets.
* The agent's shell runs as an unprivileged user with no capabilities. `/usr` and `/etc` are read-only, the workspace
  and `/tmp` are writable, and Landlock blocks paths outside the policy even where file permissions would allow them.
* Network is deny-by-default. `curl https://example.com` gets HTTP 403 from the sandbox proxy; PyPI allows GET but not
  POST; rules are per program (curl may reach github.com, python3 may not).
* The sandbox never holds the model token: OpenShell adds it to the request as it leaves.
* An operator can grant and remove access while the agent runs: `nemoclaw bolt-claw policy add --from-file <preset.yaml>`
  and `nemoclaw bolt-claw policy remove <name>`.
"""),
]

for i, c in enumerate(CELLS):          # nbformat 4.5 wants a stable id on every cell
    c["id"] = "nc-%02d" % i
nb = {"cells": CELLS, "metadata": {"accelerator": "GPU", "colab": {"gpuType": "L4", "provenance": []},
                                   "kernelspec": {"display_name": "Python 3", "name": "python3"}, "language_info": {"name": "python"}},
      "nbformat": 4, "nbformat_minor": 5}
Path(A.out).write_text(json.dumps(nb, indent=1) + "\n")
print("wrote", A.out, len(CELLS), "cells")
