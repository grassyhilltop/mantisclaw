#!/usr/bin/env bash
# Keep a serving Colab VM alive and keep its logs here. Colab reclaims a VM about 20 minutes after the last contact
# through its own API, and traffic through the tunnel does not count (this is how the first 74B VM was lost on
# 16 Dec 2026, mid-task, with its logs). Every INTERVAL seconds this repacks /content/out on the VM, downloads it and
# unpacks it under <dir>; it exits when the session is gone three times in a row. It never stops the VM: the VM's own
# hard cap and idle release do that. Start it right after launch.sh, with setsid nohup (docs/COLAB.md).
# Usage: nemoclaw/colab/serve_sync.sh <state.json> <session> <dir> [interval=240]
set -uo pipefail
STATE=$1; NAME=$2; DIR=$3; INTERVAL=${4:-240}
export PATH=/root/.local/bin:$PATH
C="colab --config $STATE"; mkdir -p "$DIR"; gone=0
redact() { sed -E 's/(token)=[^& ]*/\1=REDACTED/g' | grep -v keyring; }
probe=$(mktemp --suffix=.py)
cat > "$probe" <<'PY'
import os, subprocess
subprocess.run("cd /content && tar czf out.tgz.new out && mv out.tgz.new out.tgz", shell=True)
print(open('/content/out/status.log').read()[-600:] if os.path.exists('/content/out/status.log') else 'no status yet')
print('ALIVE')
PY
while true; do
  out=$(timeout 120 $C exec -s "$NAME" -f "$probe" 2>&1 | redact)
  if echo "$out" | grep -q ALIVE; then
    gone=0
    timeout 180 $C download -s "$NAME" /content/out.tgz "$DIR/out.tgz" > /dev/null 2>&1 && tar xzf "$DIR/out.tgz" -C "$DIR" 2> /dev/null
    echo "$(date -u +%FT%TZ) alive, synced $(du -sh "$DIR/out" 2> /dev/null | cut -f1)" >> "$DIR/sync.log"
  else
    gone=$((gone + 1)); echo "$(date -u +%FT%TZ) no answer ($gone/3)" >> "$DIR/sync.log"
    [ $gone -ge 3 ] && { echo "$(date -u +%FT%TZ) session gone, syncer exits" >> "$DIR/sync.log"; exit 0; }
  fi
  sleep "$INTERVAL"
done
