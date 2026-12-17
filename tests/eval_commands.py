"""Score a MantisClaw server on spoken-style commands: does the model pick the right page action, and nothing else?

Usage: python3 tests/eval_commands.py <server url> <token file> <manifest.json> <cases.json> [out.json]
Each case: {"say": "...", "expect": [{"name": "...", "args": {...}}], "alt": [[...], ...], "state": {...}, "history": [...]}; "expect": [] means the right
answer is to do nothing (an out-of-scope or unsafe request). A case passes when the allowed actions equal the expected
ones (order ignored; a number matches within 0.011). Saves every reply, the refused calls and the timings.
"""
import json, sys, time, urllib.request

url, tok, manifest, cases = sys.argv[1].rstrip("/"), open(sys.argv[2]).read().strip(), json.load(open(sys.argv[3])), json.load(open(sys.argv[4]))
out_path = sys.argv[5] if len(sys.argv) > 5 else None


def same(a, b):
    if a["name"] != b["name"] or set(a.get("args", {})) != set(b.get("args", {})):
        return False
    for k, v in b.get("args", {}).items():
        w = a["args"][k]
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            if not isinstance(w, (int, float)) or abs(w - v) > 0.011:
                return False
        elif w != v:
            return False
    return True


rows, ok = [], 0
for c in cases:
    body = json.dumps({"text": c["say"], "manifest": manifest, "state": c.get("state", {}), "history": c.get("history", [])}).encode()
    req = urllib.request.Request(url + "/mantis/chat", body, {"Authorization": "Bearer " + tok, "Content-Type": "application/json"})
    t0 = time.time()
    try:
        r = json.load(urllib.request.urlopen(req, timeout=900))
    except Exception as e:
        r = {"error": type(e).__name__, "actions": [], "denied": [], "reply": "", "timing": {}}
    got = [{"name": a["name"], "args": a.get("args", {})} for a in r.get("actions", [])]
    exp = c["expect"]
    def matches(want):
        return len(got) == len(want) and all(any(same(g, e) for g in got) for e in want)
    passed = matches(exp) or any(matches(a) for a in c.get("alt", []))     # "alt": other answers that are just as right
    ok += passed
    rows.append({"say": c["say"], "expect": exp, "got": got, "denied": r.get("denied", []), "reply": r.get("reply", ""),
                 "pass": passed, "wall_s": round(time.time() - t0, 2), "timing": r.get("timing", {}), "error": r.get("error")})
    print(("PASS" if passed else "FAIL"), f"{rows[-1]['wall_s']:6.1f}s", repr(c["say"][:50]), "->", got, "| denied", [(d["name"], d["rule"]) for d in r.get("denied", [])], "|", r.get("reply", "")[:70])
tps = [r["timing"].get("tokens_per_s") for r in rows if r["timing"].get("tokens_per_s")]
summary = {"passed": ok, "total": len(cases), "median_wall_s": sorted(r["wall_s"] for r in rows)[len(rows) // 2],
           "median_tokens_per_s": sorted(tps)[len(tps) // 2] if tps else None, "model": rows[0]["timing"].get("model") if rows else None}
print(json.dumps(summary))
if out_path:
    json.dump({"summary": summary, "rows": rows}, open(out_path, "w"), indent=1)
