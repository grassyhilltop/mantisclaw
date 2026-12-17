#!/usr/bin/env bash
# Make the prebuilt files that colab/mantisclaw_colab.ipynb downloads to start faster (the `artifacts` branch).
# Run on a FRESH Colab GPU VM of the kind you want to serve (the published set is for a T4). It does once what every
# fresh VM would otherwise repeat, and packs the results:
#   * the NVIDIA driver's compiled CUDA kernels (~/.nv/ComputeCache): the first load of each model compiles them,
#     about two minutes on a T4; with the cache in place the same load took 4 to 20 s;
#   * TensorRT FP16 engines for the YOLO detectors: about five minutes each to build on a T4.
# Both are valid only for the same GPU model, driver, Ollama and TensorRT versions, which manifest.json records.
# The published files were made on 17 Dec 2026 with these steps, run as two passes; this single script is the same
# steps in order and has not itself been run end to end.
# Usage on the VM: bash make_prebuilt.sh [out dir=/content/art]   then copy the out dir off the VM and split files
# larger than 24 MB into parts (see the artifacts branch for the layout).
set -uo pipefail
A=${1:-/content/art}; mkdir -p "$A"; exec >> "$A/build.log" 2>&1
say() { echo "$(date -u +%T) $*"; }
unset OLLAMA_MODELS                                     # models on disk: both must fit, and a RAM disk did not load faster
command -v zstd > /dev/null || { apt-get update -qq; apt-get install -y -qq zstd; }
command -v ollama > /dev/null || curl -fsSL https://ollama.com/install.sh | sh
pkill -x ollama; sleep 2
OLLAMA_HOST=127.0.0.1:11434 OLLAMA_KEEP_ALIVE=-1 OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=2 OLLAMA_FLASH_ATTENTION=1 \
  OLLAMA_CONTEXT_LENGTH=8192 setsid nohup ollama serve > "$A/ollama_serve.log" 2>&1 < /dev/null &
sleep 4
for m in nemotron-3.5-bolt:e2b nemotron-3.5-bolt:e4b; do ollama pull $m 2>&1 | tr '\r' '\n' | grep -oE 'success|[Ee]rror.*' | tail -1; done
printf 'FROM nemotron-3.5-bolt:e4b\nPARAMETER draft_num_predict 0\nPARAMETER num_ctx 65536\n' > "$A/Modelfile.vision"
ollama create bolt-e4b-fast -f "$A/Modelfile.vision" | tail -1
# Use every code path the notebook will use, so its kernels are compiled: tools, thinking, an image, the drafter.
python3 - <<'PY'
import base64, json, struct, time, urllib.request, zlib
def png(w=512, h=384):
    rows = b""
    for y in range(h):
        line = bytearray()
        for x in range(w):
            c = (220, 40, 40) if 60 < x < 200 and 80 < y < 300 else (40, 90, 220) if 260 < x < 460 and 60 < y < 180 else (120, 120, 120)
            line += bytes(c)
        rows += b"\x00" + bytes(line)
    ch = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    return b"\x89PNG\r\n\x1a\n" + ch(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + ch(b"IDAT", zlib.compress(rows)) + ch(b"IEND", b"")
img = base64.b64encode(png()).decode()
T = [{"type": "function", "function": {"name": "set_depth", "description": "depth on or off",
      "parameters": {"type": "object", "properties": {"on": {"type": "boolean"}}, "required": ["on"]}}}]
def call(tag, msgs, opts, tools=None, think=False, keep=-1):
    body = {"model": tag, "stream": False, "think": think, "keep_alive": keep, "messages": msgs, "options": opts}
    if tools: body["tools"] = tools
    t = time.time()
    d = json.load(urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:11434/api/chat", json.dumps(body).encode(), {"Content-Type": "application/json"}), timeout=1800))
    print(time.strftime("%H:%M:%S"), tag, "wall", round(time.time() - t, 1), "load", round(d.get("load_duration", 0) / 1e9, 1), flush=True)
call("nemotron-3.5-bolt:e2b", [{"role": "user", "content": "turn depth off"}], {"num_ctx": 8192, "num_predict": 40}, T)
call("nemotron-3.5-bolt:e2b", [{"role": "user", "content": "Write three sentences about cameras."}], {"num_ctx": 8192, "num_predict": 120}, None, True)
call("bolt-e4b-fast", [{"role": "user", "content": "What colours do you see?", "images": [img]}], {"num_predict": 40})
call("bolt-e4b-fast", [{"role": "user", "content": "turn depth off"}], {"num_predict": 40}, T)
call("bolt-e4b-fast", [{"role": "user", "content": "Write three sentences about cameras."}], {"num_predict": 100}, None, True, 0)
call("nemotron-3.5-bolt:e4b", [{"role": "user", "content": "Write three sentences about cameras."}], {"num_ctx": 8192, "num_predict": 100}, None, False, 0)
PY
say "kernel cache after the models: $(du -sh ~/.nv/ComputeCache | cut -f1)"
python3 -c "import ultralytics" 2> /dev/null || pip -q install ultralytics
cd "$A" && python3 - <<'PY'
import json, time, torch, ultralytics
from ultralytics import YOLO
out = {}
for name in ["yolo26n.pt", "yolo26n-pose.pt"]:
    t = time.time(); m = YOLO(name)
    try: e = m.export(format="engine", quantize=16, imgsz=640, verbose=False)        # FP16; installs TensorRT on first use
    except (TypeError, SyntaxError, ValueError): e = m.export(format="engine", half=True, imgsz=640, verbose=False)
    out[name] = {"engine": str(e), "build_s": round(time.time() - t, 1)}
    YOLO(e).predict("https://ultralytics.com/images/bus.jpg", imgsz=640, verbose=False)
import tensorrt
json.dump({"ultralytics": ultralytics.__version__, "torch": torch.__version__, "tensorrt": tensorrt.__version__, "engines": out}, open("engines.json", "w"), indent=1)
PY
say "kernel cache after TensorRT: $(du -sh ~/.nv/ComputeCache | cut -f1)"
tar -C ~/.nv -cf - ComputeCache | zstd -19 -T0 -q -f -o "$A/nv_computecache.tar.zst"
python3 - "$A" <<'PY'
import hashlib, json, os, subprocess, sys
A = sys.argv[1]; eng = json.load(open(A + "/engines.json"))
run = lambda c: subprocess.run(c, shell=True, capture_output=True, text=True).stdout.strip()
files = {f: {"size": os.path.getsize(f"{A}/{f}"), "sha256": hashlib.sha256(open(f"{A}/{f}", "rb").read()).hexdigest()}
         for f in sorted(os.listdir(A)) if f.endswith((".zst", ".engine"))}
json.dump({"gpu": run("nvidia-smi --query-gpu=name --format=csv,noheader"), "driver": run("nvidia-smi --query-gpu=driver_version --format=csv,noheader"),
           "ollama": run("ollama --version | grep -oE '[0-9]+\\.[0-9]+\\.[0-9]+' | head -1"), "made_utc": run("date -u +%FT%TZ"),
           "pip": {"ultralytics": eng["ultralytics"], "tensorrt": "tensorrt-cu13==" + eng["tensorrt"], "torch": eng["torch"]},
           "engines": eng["engines"], "files": files}, open(A + "/manifest.json", "w"), indent=1)
PY
say done; touch "$A/DONE"
