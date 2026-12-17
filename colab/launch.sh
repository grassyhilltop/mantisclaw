#!/usr/bin/env bash
# Start a MantisClaw Colab VM from the command line and leave it running detached (docs/COLAB.md practices).
# Tries each GPU shape in turn ("503" means no capacity), records the VM in the run log, puts a fresh token on it and
# starts colab/vm_job.sh from the public repository. Never prints the token. Follow it with
# nemoclaw/colab/serve_sync.sh so the VM is not reclaimed for lack of contact and its logs come back.
# Usage: colab/launch.sh <state.json> <session> <run dir> ["T4"]    env passed on: CAP_MIN IDLE_MIN MODEL BENCH BENCH_MODELS DETECTOR CTX REF ROUNDS
set -uo pipefail
STATE=$1; NAME=$2; DIR=$3; SHAPES=${4:-"T4"}; ROUNDS=${ROUNDS:-3}
export PATH=/root/.local/bin:$PATH; C="colab --config $STATE"; mkdir -p "$DIR"; LOG=$DIR/colab_runlog.md
redact() { sed -E 's/(token)=[^& ]*/\1=REDACTED/g' | grep -v keyring; }
say() { echo "$(date -u +%FT%TZ) $*" | tee -a "$LOG"; }
say "balance before: $(timeout 60 colab usage 2>&1 | redact | head -1)"
got=""
for r in $(seq 1 "$ROUNDS"); do
  for g in $SHAPES; do
    if [ "$g" = CPU ]; then flag=""; else flag="--gpu ${g%%+*}"; fi
    [[ $g == *+hm ]] && flag="$flag --high-mem"
    out=$(timeout 400 $C new -s "$NAME" $flag 2>&1 | redact | tail -1)
    if echo "$out" | grep -q READY; then got=$g; break 2; fi
    say "round $r: $g not allocated ($(echo "$out" | grep -oE 'HTTP [0-9]+' | head -1))"
  done
  sleep 90
done
[ -n "$got" ] || { say "no VM allocated after $ROUNDS rounds"; exit 1; }
say "allocated $got: $(timeout 60 $C sessions 2>&1 | redact | grep -F "[$NAME]" | tail -1 | sed -E 's/(gpu-[a-z0-9]+-s-|m-s-)[a-z0-9-]+/<vm>/')"
echo "$got" > "$DIR/shape.txt"
[ -s "$DIR/mantis_token" ] || (umask 077; python3 -c "import secrets; print(secrets.token_urlsafe(36))" > "$DIR/mantis_token")
cat > "$DIR/start.py" <<PY
import os, subprocess
os.makedirs('/content/out', exist_ok=True)
if not os.path.isdir('/content/mantisclaw/.git'):
    subprocess.run(['git', 'clone', '-q', '--depth', '1', '--branch', '${REF:-main}', 'https://github.com/grassyhilltop/mantisclaw', '/content/mantisclaw'], check=True)
env = dict(os.environ, CAP_MIN='${CAP_MIN:-100}', IDLE_MIN='${IDLE_MIN:-20}', MODEL='${MODEL:-nemotron-3.5-bolt:e4b}', BENCH='${BENCH:-0}',
           BENCH_MODELS='${BENCH_MODELS:-nemotron-3.5-bolt:e2b nemotron-3.5-bolt:e4b}', DETECTOR='${DETECTOR:-yolo26n.pt}', CTX='${CTX:-8192}', REF='${REF:-main}')
p = subprocess.Popen(['bash', '/content/mantisclaw/colab/vm_job.sh'], env=env, stdout=open('/content/out/job.stdout.log', 'ab'),
                     stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
print('started vm_job.sh pid', p.pid)
PY
for i in 1 2 3; do timeout 120 $C upload -s "$NAME" "$DIR/mantis_token" /content/mantis_token 2>&1 | redact | grep -q Uploaded && break; sleep 8; done
for i in 1 2 3; do
  out=$(timeout 180 $C exec -s "$NAME" -f "$DIR/start.py" 2>&1 | redact | tail -1); say "start: $out"
  echo "$out" | grep -q started && break; sleep 10
done
