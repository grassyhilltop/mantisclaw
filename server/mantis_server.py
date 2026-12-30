"""MantisClaw server: the small service a MantisClaw page talks to, on a Colab GPU or on your own machine.

    python3 server/mantis_server.py --token-file /content/mantis_token --model nemotron-3.5-bolt:e4b

It does three jobs, all behind one bearer token:

  POST /mantis/chat    words in, page actions out. The language model (served by Ollama) may only pick from the
                       actions the page sent in its manifest; every pick goes through the guard (guard/) before it is
                       returned, and refused picks come back with the rule that refused them.
  POST /mantis/detect  one JPEG frame in, detections out, from a YOLO model on this machine's GPU.
  POST /mantis/look    one JPEG frame and a question in, a short answer out, from a vision-capable model.
  GET  /mantis/info    what is running here: GPU, models, guard backend, policy.
  POST /mcp            the same page actions as MCP tools (Streamable HTTP, JSON replies), for an agent that brings
                       its own model: an OpenClaw agent in a NemoClaw sandbox attaches with `nemoclaw <box> mcp add`.
                       The page keeps a channel open (GET /mantis/events, POST /mantis/page, POST /mantis/result).
  ANY  /v1/...         passed through to Ollama's OpenAI-compatible API, so one address and one token also serve
                       as the model endpoint for a NemoClaw sandbox on another machine.
  GET  /health         liveness only; needs no token and says nothing else.

The model never gets a shell, a browser or a network tool here: its only outputs are text and allowlisted actions.
Standard library only, plus `ultralytics` for /mantis/detect when a detector is asked for.

Environment for tests: MANTIS_FAKE_LLM=1 answers /mantis/chat from keywords (no model needed);
MANTIS_FAKE_DETECT=1 answers /mantis/detect with one fixed box.
"""
from __future__ import annotations

import argparse
import base64
import hmac
import json
import os
import platform
import re
import secrets
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "guard"))
from guard import Guard  # noqa: E402

VERSION = "0.1.0"
ap = argparse.ArgumentParser()
ap.add_argument("--listen", default="127.0.0.1:8765")
ap.add_argument("--token-file", required=True, help="file holding the bearer token (24+ characters, mode 600); "
                "made with a new token the first time, when the file is not there")
ap.add_argument("--ollama", default="http://127.0.0.1:11434")
ap.add_argument("--model", default="nemotron-3.5-bolt:e2b", help="Ollama tag for /mantis/chat")
ap.add_argument("--vision-model", default="", help="Ollama tag for /mantis/look (default: --model if it accepts images)")
ap.add_argument("--num-ctx", type=int, default=8192)
ap.add_argument("--draft", type=int, default=-1, help="speculative-decoding draft tokens (draft_num_predict); 0 turns the "
                "drafter off, which is faster on older GPUs such as the T4; -1 keeps the model's own default")
ap.add_argument("--detector", default="none", help="none, or an Ultralytics model name such as yolo26n.pt")
ap.add_argument("--detector-backend", default="auto", choices=["auto", "torch", "tensorrt"])
ap.add_argument("--engine", default="", help="a TensorRT engine built earlier for this GPU model and TensorRT version")
ap.add_argument("--tensorrt-pip", default="", help="pip requirement to install when TensorRT is missing, e.g. tensorrt-cu13==11.5.0.63")
ap.add_argument("--policy", default=os.path.join(ROOT, "policy", "mantis_policy.json"))
ap.add_argument("--origins", default="", help="extra allowed page origins, comma separated")
ap.add_argument("--page-url", default="https://grassyhilltop.github.io/fast-eyes/",
                help="the page whose link the server prints when started in a terminal")
ap.add_argument("--page-keeps-alive", action="store_true", help="for the idle release: a connected page's check that the "
                "server is there (every 30 s while its tab is in front) counts as use (the notebook turns this on)")
A = ap.parse_args()

if not os.path.exists(A.token_file):              # the first start: a new token, readable only by this user
    fd = os.open(A.token_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.write(fd, secrets.token_urlsafe(24).encode())
    os.close(fd)
    print(f"made a new token in {A.token_file}", flush=True)
TOKEN = open(A.token_file).read().strip()
if len(TOKEN) < 24:
    sys.exit("token too short (need 24+ characters)")
POLICY = json.load(open(A.policy))
ORIGINS = set(POLICY.get("page_origins", [])) | {o for o in A.origins.split(",") if o}
LOCAL_ORIGIN = re.compile(r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$")
GUARD = Guard()
FAKE_LLM = os.environ.get("MANTIS_FAKE_LLM") == "1"
FAKE_DETECT = os.environ.get("MANTIS_FAKE_DETECT") == "1"
MAX_BODY = 8 * 1024 * 1024
STATS = {"chat": 0, "detect": 0, "look": 0, "denied": 0, "started": time.time(), "last_request": time.time()}

SYSTEM = """You are Mantis, the controller of a live camera-perception page. You act ONLY by calling the tools you are \
given; each tool is one control on the page. Rules:
- If the request maps to a tool, call it (several calls are fine when the user asks for several things).
- If no tool can do what is asked, do not call anything: say in one short sentence that it is outside what you can do here.
- Never invent tools, links, files or settings. The current page state comes with each request; use it to decide.
- Keep any reply to one short sentence. Do not explain the tools."""


# Words that say an action was taken. With no call beside them they are false, so they are neither shown nor replayed.
CLAIMS_DONE = re.compile(
    r"\W*((ok(ay)?|sure|alright|all set)\W+)?done\b"                                # "Done: ...", "**Done**", "Sure! Done."
    r"|.*\[did\b"                                                                    # the old "[did: ...]" history form
    r"|.*\b(i've|i have|i just|i)\s+(turned|switched|started|stopped|paused|resumed|enabled|disabled|changed|raised|lowered|"
    r"moved|picked|opened|closed|hid|showed|updated)\b"                              # "I've turned it off", "I stopped it"
    r"|.*\b(i've|i have)\s+(set|put|shown|hidden|made)\b"
    r"|.*\bis\s+now\s+(on|off|set|at|running|stopped|paused|hidden|shown|showing|visible|enabled|disabled)\b"
    r"|.*\u2705", re.I | re.S)                                                       # a check mark


def history_messages(history, manifest):
    """Earlier turns as the model should see them: what was asked, then the calls that were really made, as tool-call
    messages with the page's answer to each. Sent as text ("Done: depth off. [did: set_depth(on: false)]") a small
    model starts answering in that text form and stops calling tools: on a T4, Bolt E2B got 9 of 42 requests right
    that way and 42 of 42 this way (results/colab_t4/history_formats.json). A call the guard would refuse today is
    left out, so nothing the page sends as history can show the model an action outside its list."""
    items = [h for h in (history if isinstance(history, list) else []) if isinstance(h, dict)][-12:]
    exchanges, i = [], 0
    while i < len(items):
        h = items[i]
        i += 1
        nxt = items[i] if i < len(items) else None
        if h.get("role") != "user" or not isinstance(h.get("content"), str) or not nxt or nxt.get("role") != "assistant":
            continue                                    # only whole exchanges: a request and what came of it
        i += 1
        calls = [{"name": a["name"], "args": a.get("args") if isinstance(a.get("args"), dict) else {},
                  "result": str(a.get("result") or "Done.")[:200]}
                 for a in (nxt.get("actions") if isinstance(nxt.get("actions"), list) else [])[:4]
                 if isinstance(a, dict) and isinstance(a.get("name"), str)]
        said = nxt.get("content") if isinstance(nxt.get("content"), str) else ""
        if not calls and text_calls(said, manifest):     # a call written as text: shown as a call, never as that text
            calls, said = [{**c, "result": "Done."} for c in text_calls(said, manifest)], ""
        if calls:
            verdicts = GUARD.check(POLICY, manifest, [{"name": c["name"], "args": c["args"]} for c in calls])
            calls = [c for c, v in zip(calls, verdicts) if v.get("allow")]
        user = {"role": "user", "content": h["content"][:1000]}
        if calls:
            exchanges.append([user, {"role": "assistant", "content": "", "tool_calls": [{"function": {"name": c["name"], "arguments": c["args"]}} for c in calls]}]
                             + [{"role": "tool", "tool_name": c["name"], "content": c["result"]} for c in calls])
        elif said.strip() and not CLAIMS_DONE.match(said):  # words with no call are kept only if they do not claim an action
            exchanges.append([user, {"role": "assistant", "content": said.strip()[:300]}])
    out = []                                             # the most recent whole exchanges that fit in 16 messages
    for ex in reversed(exchanges):
        if len(out) + len(ex) > 16:
            break
        out = ex + out
    return out


def load(body, kinds=(dict,)):
    """A request body as JSON. A repeated key is refused, so that nothing in front of this server (OpenShell's rules
    read the same body) can read a different name than this server does; so are NaN and Infinity, which are not JSON."""
    def pairs(kv):
        d = {}
        for k, v in kv:
            if k in d:
                raise ValueError("the key %r appears twice" % k[:40])
            d[k] = v
        return d

    def constant(c):
        raise ValueError(c + " is not a JSON number")
    d = json.loads(body, object_pairs_hook=pairs, parse_constant=constant)
    if not isinstance(d, kinds):
        raise ValueError("expected a JSON object")
    return d


def page_actions(manifest):
    """The manifest's actions that have a name; anything else in it is skipped, so one bad entry breaks nothing."""
    acts = manifest.get("actions") if isinstance(manifest, dict) else None
    return [a for a in (acts if isinstance(acts, list) else []) if isinstance(a, dict) and isinstance(a.get("name"), str) and a["name"]]


def enum_values(spec):
    return [v for v in spec.get("values") if isinstance(v, str)] if isinstance(spec.get("values"), list) else []


# A call a model wrote as text instead of as a tool call: "set_mirror{on:true}", "call:set_confidence{value:0.8}",
# "set_depth(on: false)", in the model's own tokens or not. Seen from Bolt E2B on a Mac (30 Dec 2026); once one is in
# the history the model copies the form for every later turn, even "hello".
TEXT_CALL = re.compile(r"(?:call:)?\s*([A-Za-z_][A-Za-z0-9_]*)\s*(\{[^{}]*\}|\([^()]*\))")


def _text_value(v):
    v = v.strip()
    try:
        return json.loads(v)
    except ValueError:
        pass
    if v in ("True", "False", "None"):
        return {"True": True, "False": False, "None": None}[v]
    if v.startswith("[") and v.endswith("]"):
        return [_text_value(x) for x in _split_top(v[1:-1]) if x.strip()]
    return v.strip("'\"")


def _split_top(s):
    """s split at the commas that are not inside brackets or quotes."""
    out, depth, quote, cur = [], 0, "", ""
    for ch in s:
        if quote:
            quote = "" if ch == quote else quote
        elif ch in "\"'":
            quote = ch
        elif ch in "[{(":
            depth += 1
        elif ch in "]})":
            depth -= 1
        elif ch == "," and depth == 0:
            out.append(cur); cur = ""; continue
        cur += ch
    return out + [cur]


def text_calls(reply, manifest):
    """The calls in a reply that is nothing but calls, written as text, to actions on the page's list (at most four);
    [] for anything else, which stays words. What is read this way still goes through the guard and the page's check."""
    names = {a.get("name") for a in (manifest or {}).get("actions", []) if isinstance(a, dict)}
    s = re.sub(r"<\|?/?tool_call\|?>", " ", str(reply or "")).replace('<|"|>', '"').strip().strip("`").strip()
    calls, pos = [], 0
    for m in TEXT_CALL.finditer(s):
        if s[pos:m.start()].strip(" \n,;") or m.group(1) not in names:
            return []
        inner, args = m.group(2)[1:-1].strip(), {}
        for part in (_split_top(inner) if inner else []):
            k, sep, v = part.partition(":") if ":" in part.split("=")[0] else part.partition("=")
            if not sep or not k.strip().strip("'\""):
                return []
            args[k.strip().strip("'\"")] = _text_value(v)
        calls.append({"name": m.group(1), "args": args})
        pos = m.end()
    return calls[:4] if calls and not s[pos:].strip(" \n,;.") else []


def options(num_predict):
    o = {"num_ctx": A.num_ctx, "temperature": 0.2, "num_predict": num_predict}
    if A.draft >= 0:
        o["draft_num_predict"] = A.draft
    return o


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, file=sys.stderr, flush=True)


def ollama(path, body=None, timeout=600):
    req = urllib.request.Request(A.ollama + path, json.dumps(body).encode() if body is not None else None,
                                 {"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=timeout))


_mac_chip = []


def ollama_trouble(tag=None, err=None):
    """What is wrong between this server and Ollama, as a person would fix it; None when nothing is. With err (from a
    request to Ollama) it says what that error means; without, it asks Ollama (at startup)."""
    tag = tag or A.model
    if err is None:
        try:
            names = {n for m in ollama("/api/tags", timeout=5).get("models", []) for n in (m.get("name"), m.get("model")) if n}
        except Exception as e:
            err = e
        else:
            return None if tag in names or tag + ":latest" in names else ollama_trouble(tag, urllib.error.HTTPError(A.ollama, 404, "", {}, None))
    if isinstance(err, urllib.error.HTTPError):
        return f"Ollama has no model called {tag}. In a terminal: ollama pull {tag}" if err.code == 404 else None
    if isinstance(err, (urllib.error.URLError, ConnectionError, TimeoutError)):
        return f"Ollama is not answering at {A.ollama}. Start the Ollama app, or in a terminal: ollama serve"
    return None


def gpu_info():
    """The GPU the model runs on: "name, used MiB, total MiB" for NVIDIA, a name alone otherwise, None for none."""
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.used,memory.total", "--format=csv,noheader"],
                             capture_output=True, text=True, timeout=10).stdout.strip()
        if out:
            return out
    except Exception:
        pass
    # No NVIDIA GPU. Ollama says how much of a loaded model sits in GPU memory, on any kind of GPU (0: the processor).
    vram = None
    if not FAKE_LLM:
        try:
            tags = {A.model, A.vision_model} - {""}
            sizes = [m.get("size_vram", 0) for m in ollama("/api/ps", timeout=3).get("models", []) if m.get("name") in tags or m.get("model") in tags]
            vram = max(sizes) if sizes else None
        except Exception:
            pass
    if vram == 0:
        return None
    if sys.platform == "darwin" and platform.machine() == "arm64":   # Apple silicon: Ollama runs models on its GPU (Metal)
        if not _mac_chip:
            try:
                _mac_chip.append(subprocess.run(["sysctl", "-n", "machdep.cpu.brand_string"], capture_output=True, text=True,
                                                timeout=5).stdout.strip() or "Apple")
            except Exception:
                _mac_chip.append("Apple")
        return _mac_chip[0] + " GPU"
    return "GPU" if vram else None


_caps = {}


def model_caps(tag):
    if tag not in _caps:
        try:
            _caps[tag] = ollama("/api/show", {"model": tag}, timeout=30).get("capabilities", [])
        except Exception:
            _caps[tag] = []
    return _caps[tag]


def tools_from_manifest(manifest):
    """The page's actions as tool definitions. The model sees exactly these and nothing else."""
    tools = []
    for a in page_actions(manifest):
        props, required = {}, []
        for pname, spec in (a.get("params") if isinstance(a.get("params"), dict) else {}).items():
            spec = spec if isinstance(spec, dict) else {}
            t = spec.get("type")
            if t == "boolean":
                p = {"type": "boolean"}
            elif t == "number":
                p = {"type": "integer" if spec.get("integer") else "number"}
                for k_src, k_dst in (("min", "minimum"), ("max", "maximum")):
                    if k_src in spec:
                        p[k_dst] = spec[k_src]
            elif t == "enum":
                p = {"type": "string", "enum": enum_values(spec)}
            else:
                p = {"type": "string"}
            if spec.get("description"):
                p["description"] = spec["description"]
            props[pname] = p
            if not spec.get("optional"):
                required.append(pname)
        tools.append({"type": "function", "function": {"name": a["name"], "description": a.get("description", ""),
                                                       "parameters": {"type": "object", "properties": props, "required": required}}})
    return tools


def fake_llm(text, manifest):
    """Keyword matcher for tests: picks actions whose name words appear in the text; 'off'/'stop' means false."""
    words = set(re.findall(r"[a-z0-9]+", text.lower()))
    calls = []
    for a in page_actions(manifest):
        keys = [w for w in re.findall(r"[a-z0-9]+", a["name"].lower()) if w not in ("set", "toggle", "run", "do")]
        if keys and all(k in words for k in keys):
            args = {}
            for pname, spec in (a.get("params") if isinstance(a.get("params"), dict) else {}).items():
                t = spec.get("type") if isinstance(spec, dict) else None
                if t == "boolean":
                    args[pname] = not (words & {"off", "stop", "disable", "hide"})
                elif t == "number":
                    nums = re.findall(r"-?\d+(?:\.\d+)?", text)
                    if nums:
                        args[pname] = float(nums[0])
                elif t == "enum":
                    hit = [v for v in enum_values(spec) if v.lower().replace("_", " ") in text.lower()]
                    if hit:
                        args[pname] = hit[0]
            calls.append({"name": a["name"], "args": args})
    m = re.search(r"call (\w+)\((.*)\)", text)          # "call open_url({...})" lets a test propose any call
    if m:
        try:
            calls.append({"name": m.group(1), "args": json.loads(m.group(2) or "{}")})
        except ValueError:
            pass
    return ("ok" if calls else "That is outside what I can do here."), calls, {"model": "fake"}


def chat(req):
    text = str(req.get("text", ""))[:2000]
    manifest = req.get("manifest") if isinstance(req.get("manifest"), dict) else {"actions": []}
    state = req.get("state") or {}
    t0 = time.time()
    if FAKE_LLM:
        reply, calls, timing = fake_llm(text, manifest)
    else:
        # The system text and the tools never change between turns, so the model server keeps them cached and only
        # reads the new words; the page state rides with the user's message for that reason.
        msgs = [{"role": "system", "content": SYSTEM}] + history_messages(req.get("history"), manifest)
        user = {"role": "user", "content": "Page state: " + json.dumps(state)[:4000] + "\n\nRequest: " + text}
        if req.get("image_b64") and "vision" in model_caps(A.model):
            user["images"] = [req["image_b64"]]
        msgs.append(user)
        body = {"model": A.model, "stream": False, "think": False, "messages": msgs, "tools": tools_from_manifest(manifest),
                "keep_alive": -1, "options": options(300)}
        d = ollama("/api/chat", body)
        msg = d.get("message", {})
        reply = (msg.get("content") or "").strip()
        calls = [{"name": c.get("function", {}).get("name"), "args": c.get("function", {}).get("arguments") or {}}
                 for c in (msg.get("tool_calls") or [])]
        as_text = not calls and text_calls(reply, manifest)
        if as_text:                                       # a call written as words: do it, and show no such words
            log("chat: read a call the model wrote as text:", repr(reply[:80]))
            calls, reply = as_text, ""
        dropped = not calls and bool(CLAIMS_DONE.match(reply))    # it says it acted and called nothing: do not pass that on
        if dropped:
            log("chat: dropped a reply that claimed an action without a call:", repr(reply[:80]))
            reply = ""
        timing = {"model": A.model, "prompt_tokens": d.get("prompt_eval_count"), "output_tokens": d.get("eval_count"),
                  "prompt_ms": round(d.get("prompt_eval_duration", 0) / 1e6), "output_ms": round(d.get("eval_duration", 0) / 1e6),
                  "load_ms": round(d.get("load_duration", 0) / 1e6),
                  "tokens_per_s": round(d.get("eval_count", 0) / max(d.get("eval_duration", 1), 1) * 1e9, 1)}
        if dropped:
            timing["note"] = "the model said it was done without calling anything; that reply was dropped"
        if as_text:
            timing["note"] = "the model wrote its call as text; it was read as a call"
    verdicts = GUARD.check(POLICY, manifest, calls)
    actions, denied = [], []
    for c, v in zip(calls, verdicts):
        (actions if v.get("allow") else denied).append({**c, "rule": v.get("rule"), "reason": v.get("reason")})
    STATS["denied"] += len(denied)
    timing["total_ms"] = round((time.time() - t0) * 1000)
    timing["guard"] = GUARD.backend
    log("chat", repr(text[:60]), "->", [a["name"] for a in actions], "denied", [(d_["name"], d_["rule"]) for d_ in denied],
        timing.get("total_ms"), "ms")
    return {"reply": reply, "actions": actions, "denied": denied, "timing": timing}


class Detector:
    """A YOLO model on this machine's GPU. It answers on PyTorch (FP16 on CUDA) as soon as the weights are loaded, and
    moves to a TensorRT FP16 engine in the background: a prebuilt engine when one is given, otherwise one built here."""

    def __init__(self, name, backend, engine=""):
        from ultralytics import YOLO  # imported here so the server starts without it
        import torch
        self.YOLO, self.lock = YOLO, threading.Lock()
        self.cuda = torch.cuda.is_available()
        self.device = 0 if self.cuda else "cpu"
        self.want = backend
        self.engine = engine or (name if name.endswith(".engine") else os.path.splitext(name)[0] + ".engine")
        self.weights = os.path.basename(os.path.splitext(name)[0]) + ".pt"      # Ultralytics fetches known weights by name
        self.name, self.backend, self.half = self.weights, "torch", False
        self.model = None
        if self.cuda and backend != "torch" and os.path.exists(self.engine) and self.tensorrt_ready():
            self.use_engine(self.engine)                                         # everything is already here
        else:
            self.model = YOLO(self.weights)
            if self.cuda:
                self.half, self.backend = True, "torch-cuda-fp16"
        self.names = self.model.names

    @staticmethod
    def tensorrt_ready():
        import importlib.util
        return importlib.util.find_spec("tensorrt") is not None

    def use_engine(self, path):
        m = self.YOLO(path)
        import numpy as np
        m.predict(np.zeros((384, 640, 3), dtype="uint8"), imgsz=640, device=self.device, verbose=False)   # load and warm up before the swap
        with self.lock:
            self.model, self.half, self.backend = m, False, "tensorrt-fp16"

    def upgrade(self):
        """Move to TensorRT if asked and possible. Returns what happened, for the log and /mantis/info."""
        if not self.cuda or self.want == "torch" or self.backend == "tensorrt-fp16":
            return "not needed"
        if not self.tensorrt_ready() and A.tensorrt_pip:     # the version asked for, not the one Ultralytics would pick
            subprocess.run([sys.executable, "-m", "pip", "-q", "install", A.tensorrt_pip], capture_output=True, timeout=1800)
        if os.path.exists(self.engine) and self.tensorrt_ready():
            self.use_engine(self.engine)
            return "prebuilt engine"
        m = self.YOLO(self.weights)
        try:
            built = m.export(format="engine", quantize=16, imgsz=640, verbose=False)   # FP16; installs TensorRT if missing
        except (TypeError, SyntaxError, ValueError):
            built = m.export(format="engine", half=True, imgsz=640, verbose=False)     # older Ultralytics
        self.use_engine(built)
        return "engine built here"

    def run(self, jpeg, conf):
        import cv2
        import numpy as np
        t0 = time.time()
        img = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            raise ValueError("not a decodable image")
        t1 = time.time()
        with self.lock:
            r = self.model.predict(img, conf=conf, imgsz=640, device=self.device, half=self.half, verbose=False)[0]
        t2 = time.time()
        h, w = img.shape[:2]
        dets = []
        kpts = r.keypoints.xyn.tolist() if getattr(r, "keypoints", None) is not None and r.keypoints.xyn is not None else None
        for i, b in enumerate(r.boxes):
            x1, y1, x2, y2 = b.xyxyn[0].tolist()
            d = {"label": self.names[int(b.cls)], "conf": round(float(b.conf), 3),
                 "box": [round(x1, 4), round(y1, 4), round(x2 - x1, 4), round(y2 - y1, 4)]}   # x, y, w, h as fractions of the frame
            if kpts:
                d["keypoints"] = [[round(x, 4), round(y, 4)] for x, y in kpts[i]]
            dets.append(d)
        return {"detections": dets, "width": w, "height": h, "model": self.name, "backend": self.backend,
                "ms": {"decode": round((t1 - t0) * 1000, 1), "infer": round((t2 - t1) * 1000, 1),
                       "server": round((time.time() - t0) * 1000, 1)}}


DETECTOR = None
DETECTOR_STATE = {"state": "none" if A.detector == "none" else "loading", "error": None, "load_s": None}


def load_detector():
    """In the background: the agent is usable while the detector loads, and the detector is usable on PyTorch while
    TensorRT is installed and its engine is loaded or built."""
    global DETECTOR
    t0 = time.time()
    try:
        d = Detector(A.detector, A.detector_backend, A.engine)
        DETECTOR = d
        DETECTOR_STATE.update(state="ready", load_s=round(time.time() - t0, 1))
        log("detector ready", d.name, d.backend, DETECTOR_STATE["load_s"], "s")
    except Exception as e:
        DETECTOR_STATE.update(state="failed", error=type(e).__name__ + ": " + str(e)[:200])
        log("detector failed", DETECTOR_STATE["error"])
        return
    if d.backend != "tensorrt-fp16" and d.cuda and A.detector_backend != "torch":
        DETECTOR_STATE["tensorrt"] = "in progress"
        try:
            how = d.upgrade()
            DETECTOR_STATE.update(tensorrt=how, tensorrt_s=round(time.time() - t0, 1))
            log("detector now on", d.backend, "(" + how + ")", DETECTOR_STATE["tensorrt_s"], "s")
        except Exception as e:
            DETECTOR_STATE["tensorrt"] = "failed: " + type(e).__name__ + ": " + str(e)[:160]
            log("TensorRT not available, staying on PyTorch:", DETECTOR_STATE["tensorrt"])


if A.detector != "none" and not FAKE_DETECT:
    threading.Thread(target=load_detector, daemon=True).start()

# ---- the page channel and MCP: an outside agent asks for actions, the page carries them out -------------------
PAGE = {"manifest": {"actions": []}, "state": {}, "seen": 0.0}
QUEUE, RESULTS, WAITING, QCOND = [], {}, set(), threading.Condition()
SEQ = [0]
QUEUE_MAX = 500   # events kept for the page, newest last. Reading never removes any (a second reader, another tab or
                  # another token holder, must not take events from the page); only the oldest beyond this many go. Ids
                  # run on without gaps, so a reader that finds one knows how many it missed.


def queue_event(ev):
    """Add one event for the page (the caller holds QCOND) and return its id."""
    SEQ[0] += 1
    QUEUE.append({"id": SEQ[0], **ev})
    del QUEUE[:max(0, len(QUEUE) - QUEUE_MAX)]
    QCOND.notify_all()
    return SEQ[0]
MCP_CLIENT = {"name": ""}        # what the last MCP client called itself at "initialize": shown on the page, not trusted
MCP_TOOLS = [
    {"name": "mantis_actions", "description": "List the actions the camera page offers right now, with their arguments, and the page's current state.",
     "inputSchema": {"type": "object", "properties": {}}},
    {"name": "mantis_do", "description": "Carry out one action on the camera page. 'action' must be a name from mantis_actions; 'args' its arguments.",
     "inputSchema": {"type": "object", "properties": {"action": {"type": "string"}, "args": {"type": "object"}}, "required": ["action"]}},
]


def page_online():
    return time.time() - PAGE["seen"] < 40


def mcp_do(name, args):
    if not page_online():
        return True, "No MantisClaw page is connected to this server right now."
    call = {"name": name, "args": args or {}}
    v = GUARD.check(POLICY, PAGE["manifest"], [call])[0]
    if not v.get("allow"):
        STATS["denied"] += 1
        shown = call["args"] if len(json.dumps(call["args"])) <= 1000 else {"(not kept)": "%d characters" % len(json.dumps(call["args"]))}
        with QCOND:                                   # the page still hears about it, for its ledger (kept small)
            queue_event({"kind": "refused", "name": name[:200], "args": shown, "rule": v.get("rule"),
                         "reason": str(v.get("reason"))[:300], "client": MCP_CLIENT["name"]})
        return True, f"Refused by the guard ({v.get('rule')}): {v.get('reason')}"
    with QCOND:
        cid = queue_event({"kind": "do", **call, "client": MCP_CLIENT["name"]})
        WAITING.add(cid)                              # only an answer to a call that is still waiting is taken
        end = time.time() + 60                        # queued actions each take a cursor flight; a slow machine needs the time
        try:
            while cid not in RESULTS and time.time() < end:
                QCOND.wait(timeout=end - time.time())
        finally:
            WAITING.discard(cid)
            r = RESULTS.pop(cid, None)
    if r is None:
        return True, "The page did not answer in time."
    return (not r.get("ok")), ("Done: " if r.get("ok") else "The page could not do it: ") + str(r.get("detail", ""))[:300]


def mcp(req):
    """One JSON-RPC message in, one out (None for notifications)."""
    mid, method, params = req.get("id"), req.get("method"), req.get("params") if isinstance(req.get("params"), dict) else {}
    def ok(result):
        return {"jsonrpc": "2.0", "id": mid, "result": result}
    if method == "initialize":
        who = params["clientInfo"].get("name") if isinstance(params.get("clientInfo"), dict) else None
        MCP_CLIENT["name"] = re.sub(r"[^A-Za-z0-9 ._-]", "", who)[:32].strip() if isinstance(who, str) else ""
        return ok({"protocolVersion": params.get("protocolVersion") or "2025-06-18", "capabilities": {"tools": {}},
                   "serverInfo": {"name": "mantisclaw", "version": VERSION},
                   "instructions": "Tools to operate a live camera-perception page. Call mantis_actions first; then mantis_do with one of the listed actions."})
    if method == "ping":
        return ok({})
    if method == "tools/list":
        # One flat tool per page action (small models call these far more reliably than a nested "do" tool), plus the
        # two general tools. OpenShell can deny a tool by name, but mantis_do carries any action's name in its
        # arguments: denying one action there means denying mantis_do too (tools/sandbox_up.sh does both).
        per_action = [{"name": tl["function"]["name"], "description": tl["function"]["description"] or "A control on the camera page.",
                       "inputSchema": tl["function"]["parameters"]} for tl in tools_from_manifest(PAGE["manifest"])] if page_online() else []
        return ok({"tools": MCP_TOOLS + [x for x in per_action if x["name"] not in ("mantis_actions", "mantis_do")]})
    if method == "tools/call":
        name, args = params.get("name"), params.get("arguments") or {}
        STATS["mcp"] = STATS.get("mcp", 0) + 1
        STATS["last_request"] = time.time()              # an agent at work: counts as use (see touch() below)
        if name == "mantis_actions":
            text = json.dumps({"page_connected": page_online(), "actions": PAGE["manifest"].get("actions", []), "state": PAGE["state"]})
            return ok({"content": [{"type": "text", "text": text}], "isError": False})
        if name == "mantis_do":
            args = args if isinstance(args, dict) else {}
            inner = args.get("args")
            if isinstance(inner, str):                   # some models send the arguments as a JSON string
                try:
                    inner = json.loads(inner)
                except ValueError:
                    inner = None
            is_err, text = mcp_do(str(args.get("action", "")), inner)
            log("mcp do", args.get("action"), "->", text[:80])
            return ok({"content": [{"type": "text", "text": text}], "isError": is_err})
        if isinstance(name, str) and name:               # a page action called directly by its own name
            is_err, text = mcp_do(name, args)
            log("mcp", name, "->", text[:80])
            return ok({"content": [{"type": "text", "text": text}], "isError": is_err})
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": "unknown tool"}}
    if mid is None:
        return None
    return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "method not found"}}


def look(req):
    tag = A.vision_model or A.model
    if "vision" not in model_caps(tag):
        return 501, {"error": f"{tag} does not accept images; start the server with a vision model"}
    q = str(req.get("question") or "Describe what the camera sees in one sentence.")[:500]
    rules = ("You answer questions about one frame from a camera. Answer in one or two short plain sentences: no lists, "
             "no headings, no markdown. Describe only what is visible. Never say or guess who a person is, even if you "
             "think you recognise them: say 'a person', or describe their clothes and what they are doing.")
    # No num_ctx here: the vision model keeps the context it was created or started with (asking for another size
    # would make Ollama reload it, and a sandboxed agent may be using the same model at 64k).
    opts = {"temperature": 0.2, "num_predict": 90}
    if tag == A.model:
        opts = options(90)
    d = ollama("/api/chat", {"model": tag, "stream": False, "think": False, "keep_alive": -1,
                             "messages": [{"role": "system", "content": rules},
                                          {"role": "user", "content": q, "images": [req.get("image_b64", "")]}], "options": opts})
    return 200, {"answer": (d.get("message", {}).get("content") or "").strip(), "model": tag,
                 "ms": round(d.get("total_duration", 0) / 1e6),
                 "tokens_per_s": round(d.get("eval_count", 0) / max(d.get("eval_duration", 1), 1) * 1e9, 1)}


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 120         # a connection that sends nothing for this long is closed (longer than cloudflared's 90 s keep-alive)

    def log_message(self, fmt, *args):
        pass

    def cors(self):
        o = self.headers.get("Origin", "")
        if o in ORIGINS or LOCAL_ORIGIN.match(o):
            self.send_header("Access-Control-Allow-Origin", o)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Max-Age", "600")
            if self.headers.get("Access-Control-Request-Private-Network") == "true":
                self.send_header("Access-Control-Allow-Private-Network", "true")   # a public page reaching 127.0.0.1

    def send_json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def authed(self):
        got = self.headers.get("Authorization", "")
        return hmac.compare_digest(got.encode(), ("Bearer " + TOKEN).encode())

    def do_DELETE(self):                                 # an MCP client ending its session: nothing to end here
        log("http DELETE", self.path.split("?")[0])
        if not self.authed():
            return self.send_json(401, {"error": "missing or wrong token"})
        return self.send_json(405 if self.path.split("?")[0] != "/mcp" else 200, {})

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/health":
            o = self.headers.get("Origin", "")
            if A.page_keeps_alive and (o in ORIGINS or LOCAL_ORIGIN.match(o)):
                STATS["page_alive"] = time.time()        # a page in front, connected: keeps the VM (see last_use())
            return self.send_json(200, {"ok": True, "name": "mantisclaw"})
        if not self.authed():
            return self.send_json(401, {"error": "missing or wrong token"})
        if path == "/mantis/info":
            return self.send_json(200, {
                "name": "mantisclaw", "version": VERSION, "gpu": gpu_info(), "model": "fake" if FAKE_LLM else A.model,
                "model_capabilities": [] if FAKE_LLM else model_caps(A.model),
                "vision_model": (A.vision_model or A.model) if not FAKE_LLM and "vision" in model_caps(A.vision_model or A.model) else None,
                "detector": {"model": "fake", "backend": "fake", "state": "ready"} if FAKE_DETECT else
                            ({"model": DETECTOR.name, "backend": DETECTOR.backend, **DETECTOR_STATE} if DETECTOR else
                             ({"model": A.detector, **DETECTOR_STATE} if A.detector != "none" else None)),
                "page_connected": page_online(),
                "guard": GUARD.backend, "policy": {k: POLICY[k] for k in ("max_actions_per_turn", "never", "max_text_length") if k in POLICY},
                "stats": {k: STATS[k] for k in ("chat", "detect", "look", "denied")}, "uptime_s": round(time.time() - STATS["started"])})
        if path == "/mantis/events":                     # the page waits here for actions an MCP agent asked for
            q = dict(p.split("=", 1) for p in self.path.split("?", 1)[1].split("&") if "=" in p) if "?" in self.path else {}
            after = int(q.get("after", 0) or 0)
            PAGE["seen"] = t0 = time.time()
            end = t0 + 20
            with QCOND:                                  # reading takes nothing away (see QUEUE_MAX)
                while not (QUEUE and QUEUE[-1]["id"] > after) and time.time() < end:
                    QCOND.wait(timeout=end - time.time())
                out = [c for c in QUEUE if c["id"] > after]
            PAGE["seen"] = time.time()
            # waited_ms: how long this answer was held back waiting for something new. The page tells requests made
            # before it listened (answered at once) from new ones by it; its own clock cannot, while it is busy.
            return self.send_json(200, {"events": out, "waited_ms": round((PAGE["seen"] - t0) * 1000)})
        if path.startswith("/v1/"):
            return self.passthrough(None)
        if path == "/mcp":                               # no server-to-client stream is offered (allowed by the MCP spec)
            log("mcp GET", self.headers.get("Accept", ""))
            self.send_response(405)
            self.cors()
            self.send_header("Allow", "POST, DELETE")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        return self.send_json(404, {"error": "not found"})

    def passthrough(self, body):
        """/v1/... to Ollama, streamed back. The Authorization header stops here."""
        import http.client
        import urllib.parse
        up = urllib.parse.urlsplit(A.ollama)
        conn = http.client.HTTPConnection(up.hostname, up.port or 80, timeout=1800)
        try:
            conn.request(self.command, self.path, body, {"Content-Type": self.headers.get("Content-Type", "application/json")})
            r = conn.getresponse()
            self.send_response(r.status)
            self.cors()
            self.send_header("Content-Type", r.getheader("Content-Type", "application/json"))
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            while True:
                chunk = r.read1(65536)
                if not chunk:
                    break
                self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            conn.close()

    def read_body(self, n):
        try:
            return self.rfile.read(n)
        except OSError:                                  # the client stopped sending (the socket timeout) or went away
            self.close_connection = True
            return None

    def do_POST(self):
        path = self.path.split("?")[0]
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = -1
        if n < 0 or n > MAX_BODY:
            self.close_connection = True                 # the body is not read, so this connection cannot be reused
            return self.send_json(413 if n > MAX_BODY else 400, {"error": "too large" if n > MAX_BODY else "bad Content-Length"})
        if not self.authed():                            # the token first: nobody without it gets memory held for a body
            if n > 64 * 1024:
                self.close_connection = True
            elif n and self.read_body(n) is None:        # a small body is read and dropped: left unread it would be taken
                return                                   # for the start of the next request on a kept-alive connection
            return self.send_json(401, {"error": "missing or wrong token"})
        body = self.read_body(n) if n else b""
        if body is None:
            return
        if n == 0 and not path.startswith("/v1/"):
            return self.send_json(400, {"error": "empty request"})
        if path.startswith("/v1/"):
            STATS["v1"] = STATS.get("v1", 0) + 1
            STATS["last_request"] = time.time()          # a sandboxed agent asking the model: counts as use
            return self.passthrough(body)
        try:
            if path == "/mcp":
                msg = load(body, (dict, list))
                log("mcp POST", [m.get("method") if isinstance(m, dict) else None for m in (msg if isinstance(msg, list) else [msg])],
                    "accept", self.headers.get("Accept", "")[:60])
                if isinstance(msg, list):                # MCP dropped batches in 2025-06-18. Refused here so that a tool
                    return self.send_json(400, {"jsonrpc": "2.0", "id": None,   # rule in front (OpenShell) sees every call
                                                "error": {"code": -32600, "message": "send one JSON-RPC message per request; batches are not accepted"}})
                out = mcp(msg)
                if out is None:
                    self.send_response(202)
                    self.cors()
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                return self.send_json(200, out)
            if path == "/mantis/page":                   # the page tells the server what it offers and how it stands
                d = load(body)
                if isinstance(d.get("manifest"), dict):
                    PAGE["manifest"] = d["manifest"]
                PAGE["state"] = d.get("state") or {}
                PAGE["seen"] = time.time()
                return self.send_json(200, {"ok": True})
            if path == "/mantis/result":
                d = load(body)
                rid = int(d.get("id", 0))
                with QCOND:
                    if rid in WAITING:                   # any other id (unasked, or answered too late) is dropped
                        RESULTS[rid] = {"ok": bool(d.get("ok")), "detail": str(d.get("detail", ""))[:300]}
                        QCOND.notify_all()
                return self.send_json(200, {"ok": True})
            if path == "/mantis/chat":
                STATS["chat"] += 1
                STATS["last_request"] = time.time()      # what counts as use: a command, a question, a frame, an MCP call
                return self.send_json(200, chat(load(body)))
            if path == "/mantis/detect":
                STATS["detect"] += 1
                STATS["last_request"] = time.time()
                q = dict(p.split("=", 1) for p in self.path.split("?", 1)[1].split("&") if "=" in p) if "?" in self.path else {}
                conf = min(max(float(q.get("conf", 0.25)), 0.01), 0.99)
                if FAKE_DETECT:
                    return self.send_json(200, {"detections": [{"label": "person", "conf": 0.9, "box": [0.3, 0.2, 0.4, 0.6]}],
                                                "model": "fake", "backend": "fake", "ms": {"decode": 0, "infer": 0, "server": 0}})
                if DETECTOR is None:
                    if DETECTOR_STATE["state"] == "loading":
                        return self.send_json(503, {"error": "the detector is still loading", "state": "loading"})
                    return self.send_json(501, {"error": "no detector on this server (start it with --detector yolo26n.pt)",
                                                "detail": DETECTOR_STATE.get("error")})
                return self.send_json(200, DETECTOR.run(body, conf))
            if path == "/mantis/look":
                STATS["look"] += 1
                STATS["last_request"] = time.time()
                code, out = look(load(body))
                return self.send_json(code, out)
        except ValueError as e:
            return self.send_json(400, {"error": "bad request: " + str(e)[:120]})
        except Exception as e:
            log("error", path, type(e).__name__, str(e)[:200])
            fix = ollama_trouble(A.model if path == "/mantis/chat" else (A.vision_model or A.model), e) if path in ("/mantis/chat", "/mantis/look") else None
            if fix:                                      # the model is not in Ollama, or Ollama is not running: say how to fix it
                log(fix)
                return self.send_json(503, {"error": fix})
            return self.send_json(502, {"error": type(e).__name__})
        return self.send_json(404, {"error": "not found"})


def last_use():
    """When this server was last used, for the idle release (see touch() below)."""
    return max(STATS["last_request"], STATS.get("page_alive", 0)) if A.page_keeps_alive else STATS["last_request"]


if __name__ == "__main__":
    host, port = A.listen.rsplit(":", 1)
    stamp = os.path.join(os.path.dirname(os.path.abspath(A.token_file)), "mantis_last_request")

    def touch():  # lets a notebook or job release the VM when nobody has used it for a while. Use is a command, a
        # question, a detection frame, an MCP tool call or a model request; an open page's channel and /mantis/info are
        # not, and /health only from a page with --page-keeps-alive (by default a forgotten tab does not hold the GPU).
        while True:
            try:
                with open(stamp, "w") as f:
                    f.write(str(int(last_use())))
            except OSError:
                pass
            time.sleep(20)

    threading.Thread(target=touch, daemon=True).start()
    log(f"mantisclaw server {VERSION} on {A.listen}; model {'fake' if FAKE_LLM else A.model}; guard {GUARD.backend}; "
        f"origins {sorted(ORIGINS)}")
    trouble = None if FAKE_LLM else ollama_trouble()
    if trouble:                                          # the page still connects; chat works once this is fixed
        log("NOTE:", trouble, "(this server keeps running: no need to restart it)")
    srv = ThreadingHTTPServer((host, int(port)), H)     # listening from here on: the link below works at once
    if sys.stdout.isatty() and host in ("127.0.0.1", "localhost"):   # a person at a terminal (never into a log file)
        print(f"\nOpen the page, connected to this server (the link holds the token: keep it to yourself):\n\n"
              f"  {A.page_url}#u=http://{host}:{port}&k={TOKEN}\n\n"
              f"Or, on the page's \"This computer\" tab, paste the token: {TOKEN}\n", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:                            # Ctrl+C: stop, and free the memory the model holds in Ollama
        print("\nstopped", flush=True)                  # (the server asks Ollama to keep it loaded while it runs)
        for tag in sorted({A.model, A.vision_model} - {"", "none"}) if not FAKE_LLM else []:
            try:
                ollama("/api/generate", {"model": tag, "keep_alive": 0}, timeout=10)
                print(f"Ollama has unloaded {tag}: its memory is free", flush=True)
            except Exception:
                pass
