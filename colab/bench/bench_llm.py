"""Tokens per second for an Ollama model, on the three kinds of request MantisClaw makes.

Usage: python3 bench_llm.py <tag> <manifest.json> <out.json> [--options '{"draft_num_predict": 0}'] [--label text]
  controller  a short spoken command plus the page's actions as tools (what every agent turn costs)
  generation  about 250 tokens of free text (raw decode speed)
  vision      one question about a 512 px image, when the model accepts images
Each is run once to warm up and then N times; medians are reported. Ollama on 127.0.0.1:11434. Standard library only.
"""
import argparse, base64, io, json, statistics, struct, subprocess, sys, time, urllib.request, zlib

ap = argparse.ArgumentParser()
ap.add_argument("tag"); ap.add_argument("manifest"); ap.add_argument("out")
ap.add_argument("--options", default="{}"); ap.add_argument("--label", default=""); ap.add_argument("--n", type=int, default=5)
ap.add_argument("--num-ctx", type=int, default=8192)
ap.add_argument("--openai", default="", help="base URL of an OpenAI-compatible server (llama.cpp's llama-server) instead of Ollama")
A = ap.parse_args()
EXTRA = json.loads(A.options)
MANIFEST = json.load(open(A.manifest))
SYSTEM = ("You are Mantis, the controller of a live camera-perception page. You act ONLY by calling the tools you are given; "
          "each tool is one control on the page. If no tool fits, say so in one short sentence. Current page state: "
          + json.dumps({"camera": "on", "objects": True, "depth": True, "hands": False, "confidence": 0.6, "fps": 24, "seen": {"person": 1, "cup": 2}}))
SAY = ["turn off the depth map", "raise the confidence to 0.8", "show hands", "stop detecting objects please", "pick up the cup",
       "look around the room", "mirror the camera", "open my email"]


def tools():
    out = []
    for a in MANIFEST["actions"]:
        props, req = {}, []
        for k, s in (a.get("params") or {}).items():
            t = s.get("type")
            p = {"type": "boolean"} if t == "boolean" else {"type": "number"} if t == "number" else \
                {"type": "string", "enum": s.get("values", [])} if t == "enum" else {"type": "string"}
            props[k] = p
            if not s.get("optional"):
                req.append(k)
        out.append({"type": "function", "function": {"name": a["name"], "description": a.get("description", ""),
                                                     "parameters": {"type": "object", "properties": props, "required": req}}})
    return out


def call_openai(messages, tools_=None, num_predict=300):
    msgs = []
    for m in messages:
        if m.get("images"):
            msgs.append({"role": m["role"], "content": [{"type": "text", "text": m["content"]}] +
                         [{"type": "image_url", "image_url": {"url": "data:image/png;base64," + i}} for i in m["images"]]})
        else:
            msgs.append(m)
    body = {"model": A.tag, "messages": msgs, "temperature": 0.2, "max_tokens": num_predict, "chat_template_kwargs": {"enable_thinking": False}}
    if tools_:
        body["tools"] = tools_
    t0 = time.time()
    req = urllib.request.Request(A.openai.rstrip("/") + "/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
    r = json.load(urllib.request.urlopen(req, timeout=1200))
    tm, msg = r.get("timings", {}), r["choices"][0]["message"]
    calls = [{"function": {"name": c["function"]["name"], "arguments": json.loads(c["function"].get("arguments") or "{}")}} for c in msg.get("tool_calls") or []]
    return {"wall_ms": (time.time() - t0) * 1000, "prompt_eval_count": tm.get("prompt_n", r.get("usage", {}).get("prompt_tokens", 0)),
            "prompt_eval_duration": tm.get("prompt_ms", 0) * 1e6, "eval_count": tm.get("predicted_n", r.get("usage", {}).get("completion_tokens", 0)),
            "eval_duration": tm.get("predicted_ms", 0) * 1e6, "load_duration": 0, "draft_n": tm.get("draft_n"), "draft_n_accepted": tm.get("draft_n_accepted"),
            "message": {"content": msg.get("content") or "", "tool_calls": calls}}


def call(messages, tools_=None, num_predict=300):
    if A.openai:
        return call_openai(messages, tools_, num_predict)
    body = {"model": A.tag, "stream": False, "think": False, "messages": messages, "keep_alive": -1,
            "options": {"num_ctx": A.num_ctx, "temperature": 0.2, "num_predict": num_predict, **EXTRA}}
    if tools_:
        body["tools"] = tools_
    t0 = time.time()
    req = urllib.request.Request("http://127.0.0.1:11434/api/chat", json.dumps(body).encode(), {"Content-Type": "application/json"})
    d = json.load(urllib.request.urlopen(req, timeout=1200))
    d["wall_ms"] = (time.time() - t0) * 1000
    return d


def row(d):
    return {"wall_ms": round(d["wall_ms"]), "prompt_tokens": d.get("prompt_eval_count", 0), "prompt_ms": round(d.get("prompt_eval_duration", 0) / 1e6),
            "out_tokens": d.get("eval_count", 0), "out_ms": round(d.get("eval_duration", 0) / 1e6),
            "tokens_per_s": round(d.get("eval_count", 0) / max(d.get("eval_duration", 1), 1) * 1e9, 1), "load_ms": round(d.get("load_duration", 0) / 1e6)}


def med(rows, k):
    return round(statistics.median(r[k] for r in rows), 1)


def png(w=512, h=384):
    """A plain test picture (three coloured blocks on grey) without any imaging library."""
    rows = b""
    for y in range(h):
        line = bytearray()
        for x in range(w):
            c = (120, 120, 120)
            if 60 < x < 200 and 80 < y < 300: c = (220, 40, 40)
            if 260 < x < 460 and 60 < y < 180: c = (40, 90, 220)
            if 300 < x < 420 and 230 < y < 350: c = (240, 220, 40)
            line += bytes(c)
        rows += b"\x00" + bytes(line)
    def chunk(t, d): return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


def gpu():
    try:
        return subprocess.run(["nvidia-smi", "--query-gpu=name,memory.used,memory.total", "--format=csv,noheader"], capture_output=True, text=True).stdout.strip()
    except Exception:
        return None


res = {"tag": A.tag, "label": A.label, "options": EXTRA, "num_ctx": A.num_ctx}
if A.openai:
    caps = ["completion", "tools"] + (["vision"] if "vision" in A.label else [])
else:
    caps = json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:11434/api/show", json.dumps({"model": A.tag}).encode(), {"Content-Type": "application/json"}), timeout=60)).get("capabilities", [])
res["capabilities"] = caps
first = call([{"role": "user", "content": "Say OK."}], num_predict=8)
res["first_request"] = row(first)
res["gpu_after_load"] = gpu()
T = tools()
rows, picks = [], []
call([{"role": "system", "content": SYSTEM}, {"role": "user", "content": "start the camera"}], T)          # warm-up
for s in SAY[:max(A.n, 5)] + SAY[-1:]:
    d = call([{"role": "system", "content": SYSTEM}, {"role": "user", "content": s}], T)
    rows.append(row(d))
    picks.append({"say": s, "calls": [(c["function"]["name"], c["function"].get("arguments")) for c in d.get("message", {}).get("tool_calls") or []],
                  "reply": (d.get("message", {}).get("content") or "")[:80]})
res["controller"] = {"median_wall_ms": med(rows, "wall_ms"), "median_prompt_tokens": med(rows, "prompt_tokens"), "median_prompt_ms": med(rows, "prompt_ms"),
                     "median_out_tokens": med(rows, "out_tokens"), "median_tokens_per_s": med(rows, "tokens_per_s"), "rows": rows, "picks": picks}
rows = []
call([{"role": "user", "content": "Write two sentences about cameras."}], num_predict=40)
for i in range(3):
    rows.append(row(call([{"role": "user", "content": "Write about 200 words on how a robot arm decides what to pick up. Topic %d." % i}], num_predict=260)))
res["generation"] = {"median_tokens_per_s": med(rows, "tokens_per_s"), "median_out_tokens": med(rows, "out_tokens"), "rows": rows}
if "vision" in caps:
    img = base64.b64encode(png()).decode()
    rows, answers = [], []
    call([{"role": "user", "content": "What colours do you see?", "images": [img]}], num_predict=30)
    for q in ["How many coloured rectangles are in this picture, and what colours?", "Which colour is the largest block?", "Describe the picture in one sentence."]:
        d = call([{"role": "user", "content": q, "images": [img]}], num_predict=60)
        rows.append(row(d)); answers.append((d.get("message", {}).get("content") or "")[:160])
    res["vision"] = {"median_wall_ms": med(rows, "wall_ms"), "median_prompt_tokens": med(rows, "prompt_tokens"), "median_prompt_ms": med(rows, "prompt_ms"),
                     "median_tokens_per_s": med(rows, "tokens_per_s"), "answers": answers, "rows": rows}
res["gpu_after_tests"] = gpu()
json.dump(res, open(A.out, "w"), indent=1)
print(json.dumps({k: (v if not isinstance(v, dict) else {kk: vv for kk, vv in v.items() if kk.startswith("median")}) for k, v in res.items() if k != "capabilities"}))
