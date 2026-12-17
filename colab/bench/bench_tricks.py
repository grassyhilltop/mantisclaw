"""Which settings make one agent turn faster on this GPU? Each is measured alone against the same baseline.

Usage: python3 bench_tricks.py <manifest.json> <out.json> [model tags...]      (Ollama on 127.0.0.1:11434)
For each model: the baseline turn (thinking off, page state after the cached prefix, the model's default drafter),
then one change at a time: thinking on; page state inside the system text (which defeats the prompt cache);
drafter off (draft_num_predict 0) where the model has one. Medians over 8 commands after a warm-up.
"""
import json, statistics, sys, time, urllib.request

MANIFEST = json.load(open(sys.argv[1])); OUT = sys.argv[2]; TAGS = sys.argv[3:] or ["nemotron-3.5-bolt:e2b", "nemotron-3.5-bolt:e4b"]
SYSTEM = ("You are Mantis, the controller of a live camera-perception page. You act ONLY by calling the tools you are given; each tool is "
          "one control on the page. If no tool can do what is asked, say so in one short sentence. Keep any reply to one short sentence.")
SAY = ["turn off the depth map", "raise the confidence to 0.8", "turn person detection off", "pick up the cup", "look around the room",
       "set confidence to 0.3", "show me the depth map again", "open my email"]


def tools():
    out = []
    for a in MANIFEST["actions"]:
        props, req = {}, []
        for k, s in (a.get("params") or {}).items():
            t = s.get("type")
            props[k] = {"type": "boolean"} if t == "boolean" else {"type": "number"} if t == "number" else \
                {"type": "string", "enum": s.get("values", [])} if t == "enum" else {"type": "string"}
            if not s.get("optional"):
                req.append(k)
        out.append({"type": "function", "function": {"name": a["name"], "description": a.get("description", ""),
                                                     "parameters": {"type": "object", "properties": props, "required": req}}})
    return out


def turn(tag, say, i, think=False, state_in_system=False, extra=None):
    state = json.dumps({"camera": "on", "objects": True, "depth": i % 2 == 0, "hands": False, "confidence": round(0.3 + 0.05 * i, 2), "fps": 20 + i,
                        "seen": {"person": 1, "cup": i % 3}})
    if state_in_system:
        msgs = [{"role": "system", "content": SYSTEM + "\n\nCurrent page state: " + state}, {"role": "user", "content": say}]
    else:
        msgs = [{"role": "system", "content": SYSTEM}, {"role": "user", "content": "Page state: " + state + "\n\nRequest: " + say}]
    body = {"model": tag, "stream": False, "think": think, "messages": msgs, "tools": tools(), "keep_alive": -1,
            "options": {"num_ctx": 8192, "temperature": 0.2, "num_predict": 400, **(extra or {})}}
    t0 = time.time()
    d = json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:11434/api/chat", json.dumps(body).encode(),
                                                                {"Content-Type": "application/json"}), timeout=900))
    calls = [c["function"]["name"] for c in d.get("message", {}).get("tool_calls") or []]
    return {"wall_ms": (time.time() - t0) * 1000, "prompt_ms": d.get("prompt_eval_duration", 0) / 1e6, "out_tokens": d.get("eval_count", 0),
            "out_ms": d.get("eval_duration", 0) / 1e6, "calls": calls}


def run(tag, **kw):
    turn(tag, "start the camera", 99, **kw)
    rows = [turn(tag, s, i, **kw) for i, s in enumerate(SAY)]
    m = lambda k: round(statistics.median(r[k] for r in rows), 1)
    toks, ms = sum(r["out_tokens"] for r in rows), sum(r["out_ms"] for r in rows)
    return {"median_wall_ms": m("wall_ms"), "median_prompt_ms": m("prompt_ms"), "median_out_tokens": m("out_tokens"),
            "tokens_per_s": round(toks / max(ms, 1) * 1000, 1), "acted": sum(1 for r in rows if r["calls"]), "of": len(rows)}


res = {}
for tag in TAGS:
    show = json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:11434/api/show", json.dumps({"model": tag}).encode(),
                                                                   {"Content-Type": "application/json"}), timeout=60))
    has_draft = "draft_num_predict" in (show.get("parameters") or "")
    r = {"baseline": run(tag), "thinking_on": run(tag, think=True), "state_in_system_text": run(tag, state_in_system=True)}
    if has_draft:
        r["drafter_off"] = run(tag, extra={"draft_num_predict": 0})
        r["drafter_3"] = run(tag, extra={"draft_num_predict": 3})
    res[tag] = r
    for k, v in r.items():
        print(f"{tag:26s} {k:22s} {v}", flush=True)
json.dump(res, open(OUT, "w"), indent=1)
