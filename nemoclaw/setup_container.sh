#!/usr/bin/env bash
# Install NVIDIA NemoClaw (OpenShell sandbox + OpenClaw agent) with a local Nemotron 3.5 Bolt model on Ollama, without
# any prompt, on a Linux machine or cloud container that can run Docker. Tested 16 December 2026 in a 4-vCPU, 16 GB,
# no-GPU cloud container (Ubuntu 24.04, Docker 29.9.3, no systemd): NemoClaw v0.0.148, OpenShell 0.0.116,
# OpenClaw 2026.10.5, Ollama 0.40.22; the NemoClaw install and onboarding took 469 s.
#
# Usage: nemoclaw/setup_container.sh [log dir]
#   MODEL    Ollama tag (default nemotron-3.5-bolt:e2b, 4.1 GB, runs on CPU; nemotron-3.5-bolt is the 74B, 25 GB,
#            and needs a GPU with more than 24 GB)
#   SANDBOX  sandbox name (default bolt-claw)        TIER  restricted | balanced | open (default balanced)
#   ENDPOINT_URL  use a model served somewhere else instead of a local Ollama: the OpenAI-compatible base URL ending
#            in /v1 (for example the tunnel address printed by colab/nemoclaw_bolt_colab.ipynb). Its token must be in
#            the environment as COMPATIBLE_API_KEY; it is handed to OpenShell and never written to a log.
#   NEMOCLAW_INSTALL_TAG  pin a NemoClaw release, for example v0.0.148 (default: the installer's maintained release)
# It needs no NVIDIA API key or other credential. NemoClaw's telemetry is switched off.
set -euo pipefail
LOGS=${1:-/tmp/nemoclaw-setup-logs}; MODEL=${MODEL:-nemotron-3.5-bolt:e2b}; SANDBOX=${SANDBOX:-bolt-claw}; TIER=${TIER:-balanced}
mkdir -p "$LOGS"; export PATH=$HOME/.local/bin:/root/.local/bin:$PATH
. "$(dirname "$0")/no_systemd.sh"
SUDO=""; [ "$(id -u)" = 0 ] || SUDO=sudo            # as an ordinary user, only the package installs need root
say() { echo "$(date -u +%FT%TZ) $*" | tee -a "$LOGS/setup.log"; }

# 1. Docker: OpenShell's default driver needs a daemon that can start containers (namespaces, overlayfs, iptables).
command -v docker > /dev/null || { say "Docker is not installed: install Docker Engine first"; exit 1; }
if ! docker info > /dev/null 2>&1; then
  say "starting dockerd"; ($SUDO setsid nohup dockerd > "$LOGS/dockerd.log" 2>&1 < /dev/null &)
  for i in $(seq 1 30); do docker info > /dev/null 2>&1 && break; sleep 1; done
fi
docker info > /dev/null 2>&1 || { say "the Docker daemon does not start here: see $LOGS/dockerd.log"; exit 1; }

# NemoClaw reaches into the sandbox over SSH (connect, launch, download): without an ssh client those fail quietly.
command -v ssh > /dev/null || { $SUDO apt-get update -qq; $SUDO apt-get install -y -qq openssh-client; }
# `nemoclaw launch` and `connect` need a private per-user runtime directory; a container without a login session has none.
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
[ -d "$XDG_RUNTIME_DIR" ] || { $SUDO mkdir -p "$XDG_RUNTIME_DIR"; $SUDO chown "$(id -u):$(id -g)" "$XDG_RUNTIME_DIR"; }; chmod 700 "$XDG_RUNTIME_DIR"

# 2. The model: a local Ollama on loopback only (NemoClaw puts its own token-gated proxy in front of it for the
#    sandbox), or an endpoint served elsewhere.
if [ -n "${ENDPOINT_URL:-}" ]; then
  [ -n "${COMPATIBLE_API_KEY:-}" ] || { say "ENDPOINT_URL is set but COMPATIBLE_API_KEY is not"; exit 1; }
  export NEMOCLAW_PROVIDER=custom NEMOCLAW_ENDPOINT_URL="$ENDPOINT_URL" NEMOCLAW_CONTEXT_WINDOW="${CTX:-65536}"
  say "using the remote endpoint for $MODEL"
else
  export NEMOCLAW_PROVIDER=ollama
  command -v zstd > /dev/null || { $SUDO apt-get update -qq; $SUDO apt-get install -y -qq zstd; }
  command -v ollama > /dev/null || { say "installing Ollama"; curl -fsSL https://ollama.com/install.sh | sh > "$LOGS/ollama-install.log" 2>&1; }
  if ! curl -sf http://127.0.0.1:11434/api/version > /dev/null; then
    say "starting ollama serve"; (OLLAMA_HOST=127.0.0.1:11434 setsid nohup ollama serve > "$LOGS/ollama-serve.log" 2>&1 < /dev/null &)
    for i in $(seq 1 30); do curl -sf http://127.0.0.1:11434/api/version > /dev/null && break; sleep 1; done
  fi
  say "pulling $MODEL"; ollama pull "$MODEL" > "$LOGS/ollama-pull.log" 2>&1
fi

# 3. NemoClaw: the hosted installer installs the CLI and OpenShell, then onboards without prompts. When NemoClaw is
#    already here, `nemoclaw onboard` adds the sandbox instead (the installer would only upgrade the existing ones).
#    NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE=1 accepts NVIDIA's third-party software notice (read it in the log).
# An OpenShell gateway left by an earlier, unfinished run can refuse native local inference until its providers_v2
# setting is on; NemoClaw then stops and names the command (seen in a Codespace on 17 Dec 2026, after a first failed
# run). Turn it on, as NemoClaw asks, and onboard once more.
retry_v2() {
  grep -q providers_v2_enabled "$LOGS/nemoclaw-install.log" 2> /dev/null || return 1
  say "the OpenShell gateway left by an earlier run needs providers_v2_enabled: turning it on and onboarding again"
  openshell settings set -g nemoclaw --global --key providers_v2_enabled --value true --yes < /dev/null >> "$LOGS/nemoclaw-install.log" 2>&1 &&
    nemoclaw onboard --non-interactive --yes-i-accept-third-party-software < /dev/null >> "$LOGS/nemoclaw-install.log" 2>&1
}
export NEMOCLAW_DISABLE_TELEMETRY=1 NEMOCLAW_NON_INTERACTIVE=1 NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE=1 NEMOCLAW_YES=1 \
  NEMOCLAW_AGENT=openclaw NEMOCLAW_MODEL="$MODEL" NEMOCLAW_SANDBOX_NAME="$SANDBOX" NEMOCLAW_POLICY_TIER="$TIER"
if command -v nemoclaw > /dev/null; then
  say "NemoClaw is installed: onboarding sandbox $SANDBOX"
  nemoclaw onboard --non-interactive --yes-i-accept-third-party-software < /dev/null > "$LOGS/nemoclaw-install.log" 2>&1 \
    || retry_v2 || { say "onboarding failed: see $LOGS/nemoclaw-install.log"; exit 1; }
else
  D=$(mktemp -d); curl -fsSL https://www.nvidia.com/nemoclaw.sh -o "$D/nemoclaw.sh"
  say "installer sha256 $(sha256sum "$D/nemoclaw.sh" | cut -d' ' -f1)"
  say "running the NemoClaw installer (about 8 minutes the first time)"
  bash "$D/nemoclaw.sh" > "$LOGS/nemoclaw-install.log" 2>&1 || retry_v2 || { say "installer failed: see $LOGS/nemoclaw-install.log"; exit 1; }
  rm -rf "$D"
fi
say "installed: $(nemoclaw --version 2> /dev/null | tail -1), $(openshell --version)"
nemoclaw "$SANDBOX" status < /dev/null 2> /dev/null | sed -n '1,16p'
cat <<MSG

Talk to the agent:   nemoclaw $SANDBOX agent --agent main -m "your message"      (one turn, prints the reply)
                     nemoclaw launch $SANDBOX                                     (terminal chat)
Check the policy:    nemoclaw/policy_probe.sh $SANDBOX /tmp/policy_probe.md
Shell in the box:    nemoclaw $SANDBOX connect
Before each command: export NEMOCLAW_DISABLE_TELEMETRY=1 XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR
MSG
