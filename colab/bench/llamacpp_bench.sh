#!/usr/bin/env bash
# Benchmark llama.cpp's own llama-server on the model files Ollama already downloaded (same weights, same GPU), with
# and without NVIDIA's DFlash speculative-decoding drafter. Usage: llamacpp_bench.sh <out dir> <manifest.json> <ctx>
set -uo pipefail
O=$1; MAN=$2; CTX=${3:-8192}; HERE="$(cd "$(dirname "$0")" && pwd)"
L=/content/llama; REL=${LLAMA_REL:-b12110}; mkdir -p $L && cd $L
if [ -z "$(find $L -name llama-server -type f 2> /dev/null | head -1)" ]; then
  for f in llama-$REL-bin-ubuntu-cuda-12.8-x64.tar.gz cudart-llama-$REL-bin-ubuntu-cuda-12.8-x64.tar.gz; do
    curl -fsSL -o $f https://github.com/ggml-org/llama.cpp/releases/download/$REL/$f && tar -xzf $f && rm -f $f
  done
fi
S=$(find $L -name llama-server -type f | head -1); [ -n "$S" ] || { echo "no llama-server for release $REL"; exit 1; }
export LD_LIBRARY_PATH="$(find $L -name '*.so*' -printf '%h\n' | sort -u | tr '\n' ':')${LD_LIBRARY_PATH:-}"
"$S" --version 2>&1 | head -3
blob() {  # $1 tag  $2 media type suffix (model|projector|draft) -> path of Ollama's blob
  python3 - "$1" "$2" <<'PY'
import glob, json, os, sys
tag, kind = sys.argv[1], sys.argv[2]
for root in ("/usr/share/ollama/.ollama/models", os.path.expanduser("~/.ollama/models")):
    p = f"{root}/manifests/registry.ollama.ai/library/nemotron-3.5-bolt/{tag}"
    if os.path.exists(p):
        for l in json.load(open(p))["layers"]:
            if l["mediaType"].endswith("image." + kind):
                print(f"{root}/blobs/{l['digest'].replace(':', '-')}"); sys.exit(0)
PY
}
run() {  # $1 label  $2 tag  $3.. extra server flags
  local label=$1 tag=$2; shift 2
  local model=$(blob $tag model) proj=$(blob $tag projector)
  [ -n "$model" ] || { echo "$label: no model blob for $tag"; return; }
  local pj=(); [ -n "$proj" ] && pj=(--mmproj "$proj")
  GGML_CUDA_GRAPH_OPT=1 nohup "$S" -m "$model" "${pj[@]}" --host 127.0.0.1 --port 8090 -c "$CTX" -np 1 -ngl 999 -fa on --jinja "$@" > "$O/llamacpp_$label.server.log" 2>&1 &
  local pid=$!
  for i in $(seq 1 120); do curl -sf http://127.0.0.1:8090/health | grep -q ok && break; sleep 2; done
  if curl -sf http://127.0.0.1:8090/health | grep -q ok; then
    python3 "$HERE/bench_llm.py" "$tag" "$MAN" "$O/llm_llamacpp_$label.json" --openai http://127.0.0.1:8090 --label "llama.cpp $REL $label$([ -n "$proj" ] && echo ' vision')" --num-ctx "$CTX"
  else echo "$label: llama-server did not start"; tail -5 "$O/llamacpp_$label.server.log"; fi
  kill $pid 2> /dev/null; sleep 3
}
run e2b e2b
run e4b_nodraft e4b
D=$(blob e4b draft)
[ -n "$D" ] && run e4b_dflash7 e4b --spec-type draft-dflash --spec-draft-model "$D" --spec-draft-n-max 7 --spec-draft-ngl 999
