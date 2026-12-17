"""A stand-in for the MantisClaw page, for testing the server's MCP path without a browser.

It tells the server which actions "the page" offers (a manifest file), waits for actions an MCP agent asks for, applies
them to a small state dictionary, answers, and prints a ledger line for each. Standard library only.
Usage: python3 tools/fake_page.py <server url> <token file> <manifest.json> [seconds=600]
"""
import json, sys, time, urllib.request

url, tok, manifest = sys.argv[1].rstrip("/"), open(sys.argv[2]).read().strip(), json.load(open(sys.argv[3]))
secs = float(sys.argv[4]) if len(sys.argv) > 4 else 600
H = {"Authorization": "Bearer " + tok, "Content-Type": "application/json"}
state = {}


def call(path, body=None, timeout=40):
    req = urllib.request.Request(url + path, json.dumps(body).encode() if body is not None else None, H)
    return json.load(urllib.request.urlopen(req, timeout=timeout))


call("/mantis/page", {"manifest": manifest, "state": state})
print("page online with", len(manifest["actions"]), "actions", flush=True)
after, end = 0, time.time() + secs
while time.time() < end:
    try:
        call("/mantis/page", {"manifest": manifest, "state": state})        # also after a server restart
        evs = call("/mantis/events?after=%d" % after)["events"]
    except Exception as e:
        print("poll failed:", type(e).__name__, flush=True); time.sleep(3); after = 0; continue
    for e in evs:
        after = max(after, e["id"])
        if e["kind"] == "do":
            state[e["name"]] = e.get("args")
            print("DID     ", e["name"], json.dumps(e.get("args")), flush=True)
            call("/mantis/result", {"id": e["id"], "ok": True, "detail": "%s applied" % e["name"]})
            call("/mantis/page", {"manifest": manifest, "state": state})
        elif e["kind"] == "refused":
            print("REFUSED ", e["name"], json.dumps(e.get("args")), e.get("rule"), e.get("reason"), flush=True)
