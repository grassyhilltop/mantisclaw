#!/usr/bin/env bash
# Save every agent transcript from a NemoClaw sandbox as one gzipped JSONL file (one event per line: session, seq,
# event). `nemoclaw <sandbox> sessions export` fails on NemoClaw v0.0.148 with OpenClaw 2026.10.5, which keeps
# transcripts in SQLite instead of JSONL files, so this reads the database from inside the sandbox instead.
# OpenClaw stores large events (long tool results) zstd-compressed; those are decompressed here on the host with the
# zstd command, because the sandbox's Python has no zstd module. Uses OpenShell's exec, so it also works while an
# agent turn is running.
# Usage: nemoclaw/export_transcripts.sh <sandbox> <out.jsonl.gz>
set -euo pipefail
SB=${1:?sandbox name}; OUT=${2:?output file}
export PATH=$HOME/.local/bin:/root/.local/bin:$PATH
command -v zstd > /dev/null || { echo "zstd is needed on the host"; exit 1; }
IN_BOX='
import base64, json, sqlite3
c = sqlite3.connect("file:/sandbox/.openclaw/agents/main/agent/openclaw-agent.sqlite?mode=ro", uri=True)
keys = {sid: key for key, sid in c.execute("select session_key, session_id from session_windows")}
for sid, seq, ev, z in c.execute("select session_id, seq, event_json, event_zstd from transcript_events order by session_id, seq"):
    print("TRANSCRIPT " + json.dumps({"session_key": keys.get(sid), "session_id": sid, "seq": seq, "event": json.loads(ev) if ev else None,
                                      "zstd_b64": base64.b64encode(z).decode() if (z and not ev) else None}))
'
ON_HOST='
import base64, json, subprocess, sys
for line in sys.stdin:
    if not line.startswith("TRANSCRIPT "):
        continue
    d = json.loads(line[11:]); z = d.pop("zstd_b64")
    if z:
        raw = subprocess.run(["zstd", "-dc"], input=base64.b64decode(z), capture_output=True, check=True).stdout
        d["event"] = json.loads(raw)
    print(json.dumps(d))
'
mkdir -p "$(dirname "$OUT")"
timeout 300 openshell sandbox exec -n "$SB" -- python3 -c "$IN_BOX" < /dev/null 2> /dev/null | python3 -I -c "$ON_HOST" | gzip -9 > "$OUT"
echo "$(zcat "$OUT" | wc -l) events ($(zcat "$OUT" | grep -c '"event": null' || true) empty) -> $OUT"
