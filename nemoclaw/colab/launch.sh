#!/usr/bin/env bash
# Start the Colab model server for the NemoClaw proof of concept and leave it running detached (docs/COLAB.md).
# Tries each GPU shape in turn until one is allocated ("503" means no capacity), records the endpoint in the run log,
# uploads the job files, and starts vm_job.sh detached with a hard cap and an idle release. Never prints a token.
# Usage: nemoclaw/colab/launch.sh <state.json> <session> <run dir> ["A100 L4 G4"]     (CPU is also a shape)
#   TUNNEL=1 needs a token for the proxy: put one (24+ characters) in <run dir>/proxy_token, mode 600, first.
#   env passed to the VM job: CAP_MIN IDLE_MIN SERVE TUNNEL PROBE MODEL CTX;  ROUNDS = allocation rounds (default 6)
set -uo pipefail
STATE=$1; NAME=$2; DIR=$3; SHAPES=${4:-"A100 L4 G4"}; ROUNDS=${ROUNDS:-6}
HERE="$(cd "$(dirname "$0")" && pwd)"; export PATH=/root/.local/bin:$PATH
C="colab --config $STATE"; mkdir -p "$DIR"; LOG=$DIR/colab_runlog.md
redact() { sed -E 's/(token)=[^& ]*/\1=REDACTED/g' | grep -v keyring; }
say() { echo "$(date -u +%FT%TZ) $*" | tee -a "$LOG"; }
say "balance before: $(timeout 60 colab usage 2>&1 | redact | head -1)"
got=""
for r in $(seq 1 "$ROUNDS"); do
  for g in $SHAPES; do
    if [ "$g" = CPU ]; then flag=""; else flag="--gpu $g"; fi
    out=$(timeout 400 $C new -s "$NAME" $flag 2>&1 | redact | tail -1)
    if echo "$out" | grep -q READY; then got=$g; break 2; fi
    say "round $r: $g not allocated ($(echo "$out" | grep -oE 'HTTP [0-9]+' | head -1))"
  done
  sleep 120
done
[ -n "$got" ] || { say "no GPU allocated after $ROUNDS rounds"; exit 1; }
say "allocated $got: $(timeout 60 $C sessions 2>&1 | redact | grep -F "[$NAME]" | tail -1)"
echo "$got" > "$DIR/shape.txt"
cat > "$DIR/job.env" <<ENV
JOB=/content/nc/vm_job.sh
CAP_MIN=${CAP_MIN:-90}
IDLE_MIN=${IDLE_MIN:-20}
SERVE=${SERVE:-1}
TUNNEL=${TUNNEL:-0}
PROBE=${PROBE:-0}
MODEL=${MODEL:-nemotron-3.5-bolt}
CTX=${CTX:-65536}
ENV
echo "import os; os.makedirs('/content/nc', exist_ok=True); print('dir ok')" > "$DIR/mkdir.py"
timeout 120 $C exec -s "$NAME" -f "$DIR/mkdir.py" 2>&1 | redact | tail -1
for f in vm_job.sh model_test.py auth_proxy.py tunnel_up.sh probe_vm.sh probe_vm2.sh; do
  timeout 120 $C upload -s "$NAME" "$HERE/$f" "/content/nc/$f" 2>&1 | redact | tail -1
done
timeout 120 $C upload -s "$NAME" "$DIR/job.env" /content/job.env 2>&1 | redact | tail -1
[ -s "$DIR/proxy_token" ] && timeout 120 $C upload -s "$NAME" "$DIR/proxy_token" /content/proxy_token 2>&1 | redact | tail -1
for i in 1 2 3; do                              # a start call can fail with "Connection was lost": check and retry
  out=$(timeout 120 $C exec -s "$NAME" -f "$HERE/start_detached.py" 2>&1 | redact | tail -1); say "start: $out"
  echo "$out" | grep -q started && break; sleep 10
done
