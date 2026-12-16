#!/usr/bin/env bash
# Colab GPU job for the NemoClaw proof of concept: serve NVIDIA Nemotron 3.5 Bolt 74B-A9B (Ollama's 25 GB build) for a
# NemoClaw / OpenShell sandbox that runs on another machine. A Colab VM cannot run the sandbox itself (probe_vm.sh
# shows why), so the VM is only the model server. Follows docs/COLAB.md: detached, hard cap, idle release, small outputs.
#
# Stages (logged to /content/out/status.log as "<UTC> <stage> start|ok|fail"; a failed stage does not stop the rest):
#   ollama   install Ollama, start it on 127.0.0.1:11434, pull $MODEL
#   model    load the model, check structured tool calls, measure speed and GPU memory (model_test.py)
#   probe    PROBE=1: record what the VM allows of what OpenShell needs (probe_vm.sh, then probe_vm2.sh)
#   serve    SERVE=1: keep Ollama up; TUNNEL=1 also starts a token-gated proxy and a Cloudflare quick tunnel.
#            The VM releases itself IDLE_MIN minutes after the last request Ollama logged; the hard cap still applies.
# Usage on the VM: CAP_MIN=90 IDLE_MIN=20 SERVE=1 bash /content/nc/vm_job.sh
set -uo pipefail
CAP_MIN="${CAP_MIN:-90}"; IDLE_MIN="${IDLE_MIN:-20}"; MODEL="${MODEL:-nemotron-3.5-bolt}"
SERVE="${SERVE:-0}"; TUNNEL="${TUNNEL:-0}"; PROBE="${PROBE:-0}"; CTX="${CTX:-65536}"
HERE="$(cd "$(dirname "$0")" && pwd)"; OUT=/content/out; mkdir -p "$OUT"
log() { echo "$(date -u +%FT%TZ) $*" | tee -a "$OUT/status.log"; }
release() { log "release $1"; python3 -c "from google.colab import runtime; runtime.unassign()" >> "$OUT/release.log" 2>&1 || true; }
num() { [[ $1 =~ ^[0-9]+$ ]]; }
num "$CAP_MIN" || { log "bad CAP_MIN=$CAP_MIN, using 90"; CAP_MIN=90; }
num "$IDLE_MIN" || { log "bad IDLE_MIN=$IDLE_MIN, using 20"; IDLE_MIN=20; }
( sleep "${CAP_MIN}m"; release cap ) &                            # hard cap, from the very start
stage() { local n=$1; shift; log "$n start"; if ( set -e; "$@" ) >> "$OUT/$n.log" 2>&1; then log "$n ok"; else log "$n fail"; fi; }
pack() { tar czf /content/out.tgz -C /content out; }
log "job start cap=${CAP_MIN}m idle=${IDLE_MIN}m model=$MODEL serve=$SERVE tunnel=$TUNNEL"
nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv > "$OUT/gpu.txt" 2>&1

ollama_stage() {
  command -v zstd > /dev/null || { apt-get update -qq; apt-get install -y -qq zstd; }
  command -v ollama > /dev/null || curl -fsSL https://ollama.com/install.sh | sh
  ollama --version
  # Loopback only: nothing on the VM's network can reach the model without the SSH forward or the token proxy.
  OLLAMA_HOST=127.0.0.1:11434 OLLAMA_KEEP_ALIVE=-1 OLLAMA_NUM_PARALLEL=1 OLLAMA_CONTEXT_LENGTH="$CTX" \
    setsid nohup ollama serve > "$OUT/ollama_serve.log" 2>&1 < /dev/null &
  for i in $(seq 1 30); do curl -sf http://127.0.0.1:11434/api/version && break; sleep 1; done
  local t0=$(date +%s)
  ollama pull "$MODEL" 2>&1 | tr '\r' '\n' | grep -E 'success|error|manifest$' | tail -3
  echo "pull_seconds $(( $(date +%s) - t0 ))"
  ollama list
}
model_stage() {
  python3 "$HERE/model_test.py" "$MODEL" "$OUT/model_test.json"
  ollama ps; ollama show "$MODEL" | head -40
  nvidia-smi --query-gpu=memory.used,memory.total --format=csv
}
probe_stage() { CAP_MIN=0 NO_CAP=1 bash "$HERE/probe_vm.sh"; bash "$HERE/probe_vm2.sh"; }
tunnel_stage() { bash "$HERE/tunnel_up.sh"; }

stage ollama ollama_stage
stage model model_stage
[ "$PROBE" = 1 ] && stage probe probe_stage
[ "$TUNNEL" = 1 ] && stage tunnel tunnel_stage
pack; touch /content/DONE
if [ "$SERVE" = 1 ]; then
  log "serve mode: idle release ${IDLE_MIN} min after the last request in ollama_serve.log"
  while sleep 60; do
    idle=$(( $(date +%s) - $(stat -c %Y "$OUT/ollama_serve.log") ))
    [ "$idle" -ge $(( IDLE_MIN * 60 )) ] && { pack; release idle-serve; break; }
  done
else
  ( sleep "${IDLE_MIN}m"; release idle ) &
fi
wait
