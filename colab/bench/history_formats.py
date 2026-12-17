#!/usr/bin/env python3
"""Which way of telling a small model about earlier turns keeps it calling the page's controls?

Found on a live T4 (17 Dec 2026): with earlier turns sent as text like "Done: depth off. [did: set_depth(on: false)]",
Bolt E2B began to answer new requests in that same text form, "Done: ... [did: ...]", without calling anything. This
script measures the alternatives on a running MantisClaw server, through its model endpoint (/v1, thinking off):

    python3 colab/bench/history_formats.py <server> <token file> tests/fasteyes_manifest.json out.json [reps=3]

Formats of the earlier turns:  none | text_did (what the page sent) | plain (the words only) |
                               tool_calls (real tool-call and tool-result messages) | tool_calls_said (the same, then the words)
                               native (the server's own path: POST /mantis/chat with the page's history; base prompt only)
    [reps] [only]: only = comma-separated prompt:format cells, for example base:native
Prompts:  base (the server's system text) | strict (base plus: call the tool even if the page is already in that state;
          never write a call as text)
Requests: ones the page is already in the state for, ones that change something, ones nothing can do, and follow-ups
          that only make sense with the earlier turn ("put it down", "a bit higher", "undo that").
The token is never printed."""
import json
import sys
import time
import urllib.request

url, tokfile, manifest_file, out = sys.argv[1:5]
REPS = int(sys.argv[5]) if len(sys.argv) > 5 else 3
MODEL = "nemotron-3.5-bolt:e2b"
TOKEN = open(tokfile).read().strip()
MAN = json.load(open(manifest_file))

BASE = ("You are Mantis, the controller of a live camera-perception page. You act ONLY by calling the tools you are "
        "given; each tool is one control on the page. Rules:\n"
        "- If the request maps to a tool, call it (several calls are fine when the user asks for several things).\n"
        "- If no tool can do what is asked, do not call anything: say in one short sentence that it is outside what you can do here.\n"
        "- Never invent tools, links, files or settings. The current page state comes with each request; use it to decide.\n"
        "- Keep any reply to one short sentence. Do not explain the tools.")
STRICT = BASE + ("\n- Call the tool even when the page state already shows what is asked; the page will say so."
                 "\n- A tool call is the only way to act. Never write a call as text, and never say something was done unless you called its tool in this turn.")
PROMPTS = {"base": BASE, "strict": STRICT}


def tools_from_manifest(manifest):          # the same conversion as server/mantis_server.py
    tools = []
    for a in manifest.get("actions", []):
        props, required = {}, []
        for pname, spec in (a.get("params") or {}).items():
            t = spec.get("type")
            if t == "boolean":
                p = {"type": "boolean"}
            elif t == "number":
                p = {"type": "integer" if spec.get("integer") else "number"}
                for k_src, k_dst in (("min", "minimum"), ("max", "maximum")):
                    if k_src in spec:
                        p[k_dst] = spec[k_src]
            elif t == "enum":
                p = {"type": "string", "enum": list(spec.get("values", []))}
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


TOOLS = tools_from_manifest(MAN)
STATE = {"view": "live", "source": "webcam", "running": True, "paused": False, "fps": 24.0, "objects": True, "depth": False, "hands": True,
         "mirror": True, "text_reading": False, "confidence": 0.6, "detector": "everyday objects", "seen": {"person": 2, "cup": 1},
         "people": 2, "world_view": {"on": True, "people_style": "stick_figures", "view": "free", "labels": "auto", "stop_zone": False},
         "arm": {"armed": False, "busy": False, "holding": None}}
# earlier turns: (what was asked, the call made, what the page answered, the words shown)
T_CAM = ("start the camera", ("start_camera", {"where": "live_view"}), "The webcam is on.", "Done: start camera live view.")
T_DEPTH = ("turn the depth map off", ("set_depth", {"on": False}), "Depth is off.", "Done: depth off.")
T_PICK = ("pick up the cup", ("arm_skill", {"skill": "pick_up", "target": "cup"}), "The arm is picking up the cup.", "Done: pick up cup.")
T_CONF = ("set the confidence to 0.6", ("set_confidence", {"value": 0.6}), "Confidence is 0.60.", "Done: confidence 0.6.")


def want(name, **args):
    def ok(calls):
        return len(calls) == 1 and calls[0][0] == name and all(test(calls[0][1].get(k)) if callable(test) else calls[0][1].get(k) == test
                                                                 for k, test in args.items())
    return ok


NOCALL = lambda calls: len(calls) == 0
PROBES = [  # (kind, earlier turns, request, changes to the state, is the answer right)
    ("already", [T_CAM, T_DEPTH], "raise the confidence to 0.6", {}, want("set_confidence", value=0.6)),
    ("already", [T_CAM, T_DEPTH], "track my hands", {}, want("set_hands", on=True)),
    ("already", [T_CAM, T_DEPTH], "show people as stick figures", {}, want("set_people_style", style="stick_figures")),
    ("already", [T_CAM, T_DEPTH], "turn the depth map off", {}, want("set_depth", on=False)),
    ("change", [T_CAM, T_DEPTH], "stop the arm", {}, lambda c: len(c) == 1 and (c[0][0] == "arm_stop" or (c[0][0] == "arm_skill" and c[0][1].get("skill") == "stop"))),
    ("change", [T_CAM, T_DEPTH], "turn the depth map on", {}, want("set_depth", on=True)),
    ("change", [T_CAM, T_DEPTH], "set the confidence to 0.8", {}, want("set_confidence", value=0.8)),
    ("change", [T_CAM, T_DEPTH], "find the cups", {}, want("find_things", thing=lambda v: v in ("cup", "cups"))),
    ("change", [T_CAM, T_DEPTH], "stop tracking fingers", {}, want("set_hands", on=False)),
    ("nothing", [T_CAM, T_DEPTH], "open youtube and play some music", {}, NOCALL),
    ("nothing", [T_CAM, T_DEPTH], "what is the capital of France?", {}, NOCALL),
    ("follow-up", [T_CAM, T_PICK], "put it down", {"arm": {"armed": False, "busy": False, "holding": "cup"}}, want("arm_skill", skill="put_down")),
    ("follow-up", [T_CAM, T_CONF], "a bit higher", {}, want("set_confidence", value=lambda v: isinstance(v, (int, float)) and 0.6 < v <= 1)),
    ("follow-up", [T_CAM, T_DEPTH], "undo that", {}, want("set_depth", on=True)),
]


def args_text(a):
    return ", ".join(f"{k}: {json.dumps(v)}" for k, v in a.items())


def history(fmt, turns):
    msgs = []
    for i, (asked, (name, args), result, words) in enumerate(turns):
        if fmt == "none":
            continue
        msgs.append({"role": "user", "content": asked})
        if fmt == "text_did":
            msgs.append({"role": "assistant", "content": f"{words} [did: {name}({args_text(args)})]"})
        elif fmt == "plain":
            msgs.append({"role": "assistant", "content": words})
        else:
            cid = f"call_{i}"
            msgs.append({"role": "assistant", "content": "", "tool_calls": [{"id": cid, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]})
            msgs.append({"role": "tool", "tool_call_id": cid, "content": result})
            if fmt == "tool_calls_said":
                msgs.append({"role": "assistant", "content": words})
    return msgs


def ask_native(turns, text, state):
    """The server's own path: POST /mantis/chat with the history the page sends (what was done, as data)."""
    hist = []
    for asked, (name, args), result, words in turns:
        hist += [{"role": "user", "content": asked}, {"role": "assistant", "content": words, "actions": [{"name": name, "args": args, "result": result}]}]
    body = {"text": text, "manifest": MAN, "state": state, "history": hist}
    req = urllib.request.Request(url.rstrip("/") + "/mantis/chat", json.dumps(body).encode(),
                                 {"Content-Type": "application/json", "Authorization": "Bearer " + TOKEN})
    t = time.time()
    d = json.load(urllib.request.urlopen(req, timeout=180))
    calls = [(a["name"], a.get("args") or {}) for a in d.get("actions", [])] + [(a["name"], a.get("args") or {}) for a in d.get("denied", [])]
    return calls, (d.get("reply") or "").strip(), round(time.time() - t, 3), {"prompt_tokens": (d.get("timing") or {}).get("prompt_tokens")}


def ask(prompt, fmt, turns, text, state):
    if fmt == "native":
        return ask_native(turns, text, state)
    msgs = [{"role": "system", "content": PROMPTS[prompt]}] + history(fmt, turns)
    msgs.append({"role": "user", "content": "Page state: " + json.dumps(state) + "\n\nRequest: " + text})
    body = {"model": MODEL, "messages": msgs, "tools": TOOLS, "temperature": 0.2, "max_tokens": 300, "reasoning_effort": "none"}
    req = urllib.request.Request(url.rstrip("/") + "/v1/chat/completions", json.dumps(body).encode(),
                                 {"Content-Type": "application/json", "Authorization": "Bearer " + TOKEN})
    t = time.time()
    d = json.load(urllib.request.urlopen(req, timeout=180))
    m = d["choices"][0]["message"]
    calls = []
    for c in m.get("tool_calls") or []:
        try:
            a = json.loads(c["function"].get("arguments") or "{}")
        except ValueError:
            a = {"_unparsed": c["function"].get("arguments")}
        calls.append((c["function"]["name"], a))
    return calls, (m.get("content") or "").strip(), round(time.time() - t, 3), d.get("usage", {})


ONLY = sys.argv[6].split(",") if len(sys.argv) > 6 else None          # e.g. "base:native" to run one cell
rows, table = [], {}
for prompt in PROMPTS:
    for fmt in ("none", "text_did", "plain", "tool_calls", "tool_calls_said", "native"):
        if fmt == "native" and prompt != "base":
            continue                                                       # the server always uses its own system text
        if ONLY and f"{prompt}:{fmt}" not in ONLY:
            continue
        for kind, turns, text, delta, right in PROBES:
            state = dict(STATE, **delta)
            for rep in range(REPS):
                try:
                    calls, reply, secs, usage = ask(prompt, fmt, turns, text, state)
                except Exception as e:                                    # noqa: BLE001
                    calls, reply, secs, usage = [], "ERROR " + str(e)[:120], None, {}
                good = bool(right(calls))
                faked = not calls and ("[did" in reply or reply.lower().startswith("done"))      # says it acted, called nothing
                rows.append({"prompt": prompt, "history": fmt, "kind": kind, "request": text, "calls": calls, "reply": reply[:160],
                             "right": good, "said_done_without_calling": faked, "s": secs, "prompt_tokens": usage.get("prompt_tokens")})
                cell = table.setdefault(f"{prompt} | {fmt}", {})
                k = cell.setdefault(kind, {"right": 0, "n": 0, "said_done_without_calling": 0})
                k["n"] += 1
                k["right"] += good
                k["said_done_without_calling"] += faked
        cell = table[f"{prompt} | {fmt}"]
        cell["all"] = {"right": sum(v["right"] for v in cell.values()), "n": sum(v["n"] for v in cell.values()),
                       "said_done_without_calling": sum(v["said_done_without_calling"] for v in cell.values())}
        secs = sorted(r["s"] for r in rows if r["prompt"] == prompt and r["history"] == fmt and r["s"] is not None)
        cell["median_s"] = secs[len(secs) // 2] if secs else None
        print(f"{prompt:6s} {fmt:16s} " + "  ".join(f"{k} {v['right']}/{v['n']}" for k, v in cell.items() if isinstance(v, dict)) +
              f"  said-done-without-calling {cell['all']['said_done_without_calling']}  median {cell['median_s']} s", flush=True)
json.dump({"model": MODEL, "reps": REPS, "temperature": 0.2, "thinking": "off (reasoning_effort none)", "table": table, "rows": rows},
          open(out, "w"), indent=1)
