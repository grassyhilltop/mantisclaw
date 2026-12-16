"""Smoke-test an Ollama model for agent use: structured tool call, generation speed, long-prompt speed, GPU memory.

Usage: python3 model_test.py <model> <out.json>   (Ollama on 127.0.0.1:11434; standard library only)
The long prompt is about the size of the prompt OpenClaw sends on every first turn (about 25,000 tokens), which is what
decides how long a first reply takes.
"""
import json, subprocess, sys, time, urllib.request

MODEL, OUT = sys.argv[1], sys.argv[2]
URL = "http://127.0.0.1:11434/api/chat"
TOOL = [{"type": "function", "function": {"name": "run_shell", "description": "Run a shell command and return its output",
         "parameters": {"type": "object", "properties": {"command": {"type": "string"}}, "required": ["command"]}}}]


def chat(messages, tools=None, think=False, num_predict=256):
    body = {"model": MODEL, "stream": False, "think": think, "messages": messages, "options": {"num_predict": num_predict}}
    if tools:
        body["tools"] = tools
    req = urllib.request.Request(URL, json.dumps(body).encode(), {"Content-Type": "application/json"})
    t0 = time.time()
    d = json.load(urllib.request.urlopen(req, timeout=1800))
    d["wall_s"] = round(time.time() - t0, 2)
    return d


def rate(d, n, t):
    return round(d.get(n, 0) / max(d.get(t, 1), 1) * 1e9, 1)


def gpu_mem():
    try:
        return subprocess.run(["nvidia-smi", "--query-gpu=memory.used,memory.total", "--format=csv,noheader"],
                              capture_output=True, text=True, timeout=30).stdout.strip()
    except Exception as e:  # no GPU on this machine
        return "n/a (%s)" % type(e).__name__


res = {"model": MODEL, "gpu_before_load": gpu_mem()}
d = chat([{"role": "user", "content": "Say OK."}], num_predict=8)
res["load_s"] = round(d.get("load_duration", 0) / 1e9, 1)
res["gpu_after_load"] = gpu_mem()

d = chat([{"role": "user", "content": "List the files in /tmp. Use the tool."}], tools=TOOL)
calls = d.get("message", {}).get("tool_calls") or []
res["tool_call"] = {"structured": bool(calls), "calls": calls, "content": d.get("message", {}).get("content", "")[:200],
                    "wall_s": d["wall_s"]}

d = chat([{"role": "user", "content": "Write about 200 words on why sandboxes matter for AI agents."}], num_predict=300)
res["generation"] = {"tokens": d.get("eval_count"), "tokens_per_s": rate(d, "eval_count", "eval_duration"), "wall_s": d["wall_s"]}

filler = "\n".join("Rule %d: the agent must record step %d before it starts step %d." % (i, i, i + 1) for i in range(1300))
d = chat([{"role": "system", "content": filler}, {"role": "user", "content": "Which rule number mentions step 777 first? Answer with the number only."}], num_predict=32)
res["long_prompt"] = {"prompt_tokens": d.get("prompt_eval_count"), "prompt_tokens_per_s": rate(d, "prompt_eval_count", "prompt_eval_duration"),
                      "prompt_s": round(d.get("prompt_eval_duration", 0) / 1e9, 1), "answer": d.get("message", {}).get("content", "")[:80],
                      "wall_s": d["wall_s"]}
res["gpu_after_tests"] = gpu_mem()
json.dump(res, open(OUT, "w"), indent=1)
print(json.dumps(res, indent=1))
