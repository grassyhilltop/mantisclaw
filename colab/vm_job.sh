#!/usr/bin/env bash
# MantisClaw on a Colab GPU, as a detached job (docs/COLAB.md practices: hard cap, idle release, small outputs).
# It does what the notebook colab/mantisclaw_colab.ipynb does, times each step ("time to agent"), and can then run the
# speed benchmarks. The VM serves the MantisClaw server behind a token and a Cloudflare quick tunnel.
#
# Stages, logged to /content/out/status.log as "<UTC> <stage> start|ok|fail <seconds>":
#   clone guard ollama pull load server tunnel      -> the agent is usable; /content/out/timeline.json has the times
#   evalcmd   spoken-style commands through the server (tests/eval_commands.py)
#   bench     BENCH=1: tokens per second by model and setting (Ollama and llama.cpp), YOLO on PyTorch and TensorRT
#   serve     idle release IDLE_MIN minutes after the last authorized request; the hard cap always applies
# Usage on the VM: CAP_MIN=100 IDLE_MIN=20 MODEL=nemotron-3.5-bolt:e4b BENCH=1 bash vm_job.sh   (needs /content/mantis_token)
set -uo pipefail
CAP_MIN="${CAP_MIN:-100}"; IDLE_MIN="${IDLE_MIN:-20}"; MODEL="${MODEL:-nemotron-3.5-bolt:e4b}"; BENCH="${BENCH:-0}"
BENCH_MODELS="${BENCH_MODELS:-nemotron-3.5-bolt:e2b nemotron-3.5-bolt:e4b}"; DETECTOR="${DETECTOR:-yolo26n.pt}"
CTX="${CTX:-8192}"; REF="${REF:-main}"
OUT=/content/out; R=/content/mantisclaw; mkdir -p "$OUT"; T0=$(date +%s)
log() { echo "$(date -u +%FT%TZ) $*" | tee -a "$OUT/status.log"; }
release() { log "release $1"; python3 -c "from google.colab import runtime; runtime.unassign()" >> "$OUT/release.log" 2>&1 || true; }
[[ $CAP_MIN =~ ^[0-9]+$ ]] || CAP_MIN=100; [[ $IDLE_MIN =~ ^[0-9]+$ ]] || IDLE_MIN=20
( sleep "${CAP_MIN}m"; release cap ) &
declare -A SECS
stage() { local n=$1; shift; local t=$(date +%s); log "$n start"; if ( set -e; "$@" ) >> "$OUT/$n.log" 2>&1; then SECS[$n]=$(( $(date +%s) - t )); log "$n ok ${SECS[$n]}s"; else SECS[$n]=$(( $(date +%s) - t )); log "$n fail ${SECS[$n]}s"; fi; }
pack() { tar czf /content/out.tgz.new -C /content out 2> /dev/null && mv /content/out.tgz.new /content/out.tgz; }
log "job start cap=${CAP_MIN}m idle=${IDLE_MIN}m model=$MODEL bench=$BENCH"
{ nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader; nproc; free -m | sed -n 2p; df -h /content | tail -1; python3 -V; } > "$OUT/machine.txt" 2>&1

# The settings that matter for speed on an NVIDIA GPU with Ollama (colab/README.md explains each).
ollama_up() {  # $1 = "tuned" or "default"
  pkill -x ollama 2> /dev/null; sleep 2
  if [ "$1" = tuned ]; then
    OLLAMA_HOST=127.0.0.1:11434 OLLAMA_KEEP_ALIVE=-1 OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 OLLAMA_FLASH_ATTENTION=1 \
      OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_CONTEXT_LENGTH="$CTX" GGML_CUDA_GRAPH_OPT=1 setsid nohup ollama serve > "$OUT/ollama_serve_$1.log" 2>&1 < /dev/null &
  else
    OLLAMA_HOST=127.0.0.1:11434 OLLAMA_KEEP_ALIVE=-1 setsid nohup ollama serve > "$OUT/ollama_serve_$1.log" 2>&1 < /dev/null &
  fi
  for i in $(seq 1 30); do curl -sf http://127.0.0.1:11434/api/version > /dev/null && return 0; sleep 1; done; return 1
}
clone_stage() { [ -d "$R/.git" ] || git clone -q --depth 1 --branch "$REF" https://github.com/grassyhilltop/mantisclaw "$R"; git -C "$R" log -1 --format=%h; }
guard_stage() { g++ -O2 -std=c++17 -o "$R/guard/mantis_guard" "$R/guard/mantis_guard.cpp" && python3 -m pytest -q "$R/tests/test_guard.py" 2>&1 | tail -1; }
ollama_stage() {
  command -v zstd > /dev/null || { apt-get update -qq > /dev/null 2>&1; apt-get install -y -qq zstd > /dev/null 2>&1; }
  command -v ollama > /dev/null || curl -fsSL https://ollama.com/install.sh | sh > "$OUT/ollama_install.log" 2>&1
  ollama_up tuned; ollama --version
}
pull_stage() { ollama pull "$MODEL" 2>&1 | tr '\r' '\n' | grep -oE 'success|[Ee]rror.*' | tail -1; ollama list; }
load_stage() { curl -sf http://127.0.0.1:11434/api/chat -d "{\"model\":\"$MODEL\",\"stream\":false,\"think\":false,\"keep_alive\":-1,\"options\":{\"num_ctx\":$CTX,\"num_predict\":8},\"messages\":[{\"role\":\"user\",\"content\":\"Say OK.\"}]}" | head -c 300; echo; ollama ps; nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader; }
server_up() {  # $1 = detector or none
  pkill -f mantis_server.py 2> /dev/null; sleep 1
  (cd "$R" && setsid nohup python3 server/mantis_server.py --token-file /content/mantis_token --listen 127.0.0.1:8765 --model "$MODEL" \
     --num-ctx "$CTX" --detector "$1" > "$OUT/mantis_server.log" 2>&1 < /dev/null &)
  for i in $(seq 1 40); do curl -sf http://127.0.0.1:8765/health > /dev/null && return 0; sleep 0.5; done; return 1
}
server_stage() { [ -s /content/mantis_token ] && chmod 600 /content/mantis_token && server_up none && curl -s http://127.0.0.1:8765/health; }
tunnel_stage() {
  command -v cloudflared > /dev/null || { curl -fsSL -o /usr/local/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64; chmod +x /usr/local/bin/cloudflared; }
  pgrep -x cloudflared > /dev/null || setsid nohup cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8765 > "$OUT/cloudflared.log" 2>&1 < /dev/null &
  for i in $(seq 1 60); do u=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$OUT/cloudflared.log" 2> /dev/null | head -1); [ -n "$u" ] && { echo "$u" > "$OUT/tunnel_url.txt"; echo "$u"; return 0; }; sleep 1; done; return 1
}
evalcmd_stage() { python3 "$R/tests/eval_commands.py" http://127.0.0.1:8765 /content/mantis_token "$R/tests/example_manifest.json" "$R/tests/example_cases.json" "$OUT/eval_commands.json"; }
detector_stage() {  # ultralytics, then the server again with the detector (TensorRT builds in the server's background thread)
  python3 -c "import ultralytics" 2> /dev/null || pip -q install ultralytics > "$OUT/pip_ultralytics.log" 2>&1
  server_up "$DETECTOR"
}
bench_stage() {
  local B="$R/colab/bench" M="$R/tests/example_manifest.json"; mkdir -p "$OUT/bench"
  for m in $BENCH_MODELS; do ollama pull "$m" 2>&1 | tr '\r' '\n' | grep -oE 'success|[Ee]rror.*' | tail -1; done
  for cfg in default tuned; do
    ollama_up $cfg
    for m in $BENCH_MODELS; do
      s=$(echo "$m" | tr ':/' '__')
      python3 "$B/bench_llm.py" "$m" "$M" "$OUT/bench/llm_ollama_${cfg}_${s}.json" --label "ollama $cfg" --num-ctx "$CTX" || true
      if ollama show "$m" 2> /dev/null | grep -qi draft && [ "$cfg" = tuned ]; then
        for d in 0 3 12; do python3 "$B/bench_llm.py" "$m" "$M" "$OUT/bench/llm_ollama_${cfg}_${s}_draft$d.json" --label "ollama $cfg, draft $d" --num-ctx "$CTX" --options "{\"draft_num_predict\": $d}" || true; done
      fi
      ollama stop "$m" 2> /dev/null
    done
  done
  ollama show nemotron-3.5-bolt:e4b > "$OUT/bench/ollama_show_e4b.txt" 2>&1; ollama show nemotron-3.5-bolt:e2b > "$OUT/bench/ollama_show_e2b.txt" 2>&1
  pack
  # llama.cpp's own server on the same model files (Ollama's blobs), with NVIDIA's DFlash drafter flags
  pkill -x ollama 2> /dev/null; sleep 2
  bash "$B/llamacpp_bench.sh" "$OUT/bench" "$M" "$CTX" > "$OUT/bench/llamacpp.log" 2>&1 || true
  pack
  python3 -c "import ultralytics" 2> /dev/null || pip -q install ultralytics > "$OUT/pip_ultralytics.log" 2>&1
  (cd /content && for y in yolo26n.pt yolo26n-pose.pt; do python3 "$B/bench_yolo.py" $y "$OUT/bench/yolo_${y%.pt}.json" 200 || true; done) > "$OUT/bench/yolo.log" 2>&1
  nvidia-smi > "$OUT/bench/nvidia_smi_after.txt" 2>&1
  ollama_up tuned; load_stage > /dev/null 2>&1
}

for s in clone guard ollama pull load server tunnel; do stage $s ${s}_stage; done
AGENT_S=$(( $(date +%s) - T0 ))
python3 - "$OUT/timeline.json" "$AGENT_S" "$MODEL" <<PY
import json, sys
steps = {$(for k in clone guard ollama pull load server tunnel; do printf '"%s": %s, ' "$k" "${SECS[$k]:-0}"; done)}
json.dump({"time_to_agent_s": int(sys.argv[2]), "model": sys.argv[3], "steps_s": steps, "machine": open("$OUT/machine.txt").read().split("\n")[:5]}, open(sys.argv[1], "w"), indent=1)
PY
log "agent usable after ${AGENT_S}s: $(cat "$OUT/tunnel_url.txt" 2> /dev/null)"
pack
stage evalcmd evalcmd_stage; pack
[ "$BENCH" = 1 ] && { stage bench bench_stage; pack; }
stage detector detector_stage
pack; touch /content/DONE
log "serve mode: idle release ${IDLE_MIN} min after the last authorized request"
while sleep 60; do
  last=$(cat /content/mantis_last_request 2> /dev/null || echo "$T0")
  [ $(( $(date +%s) - last )) -ge $(( IDLE_MIN * 60 )) ] && { pack; release idle; break; }
done
wait
