#!/usr/bin/env bash
# Put a real NemoClaw / OpenShell sandbox in front of a running MantisClaw server, on a machine that runs Docker
# (a Linux box, a cloud container, a GitHub Codespace), on NemoClaw's Restricted policy tier. The sandboxed OpenClaw
# agent gets its model from the server (<address>/v1) and the page's actions as MCP tools (<address>/mcp). It keeps its
# own tools (a shell and files in its workspace), which OpenShell confines; its network reaches NemoClaw's baseline
# hosts, the model route and /mcp. The page's actions are its only tools that reach the page.
#
# Usage: tools/sandbox_up.sh <server address> [action to deny ...]
#   The token is read from MANTIS_TOKEN, or asked for without echo. Examples:
#     tools/sandbox_up.sh https://example.trycloudflare.com
#     tools/sandbox_up.sh https://example.trycloudflare.com arm_skill        # OpenShell itself refuses that action
#   Denying any action also denies the general mantis_do tool, which can name any action inside its arguments.
#   MODEL (default bolt-e4b-fast, the 64k-context alias the notebook makes), SANDBOX (default mantis).
#   MANTIS_LATEST=1: install the current NemoClaw instead of the tested v0.0.148, whose installer is checked by SHA-256
#   (nemoclaw/setup_container.sh does the install and reads it).
# First run: installs NemoClaw and creates the sandbox (about 5 minutes). Later runs: points the same sandbox at the
# new address, which changes with every Colab session (about 2 minutes).
set -euo pipefail
ADDR=${1:?server address, for example https://something.trycloudflare.com}; ADDR=${ADDR%/}; shift || true
HERE="$(cd "$(dirname "$0")/.." && pwd)"; MODEL=${MODEL:-bolt-e4b-fast}; SANDBOX=${SANDBOX:-mantis}
[ -n "${MANTIS_TOKEN:-}" ] || { read -r -s -p "Token printed by the notebook: " MANTIS_TOKEN; echo; }
export MANTIS_TOKEN COMPATIBLE_API_KEY="$MANTIS_TOKEN" NEMOCLAW_DISABLE_TELEMETRY=1 NEMOCLAW_NO_POLICY_HINT=1
export PATH=$HOME/.local/bin:/root/.local/bin:$PATH XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
. "$HERE/nemoclaw/no_systemd.sh"
quiet() { grep -v -E 'ExperimentalWarning|trace-warnings|CA_BUNDLE|SSL_CERT' | grep -v -F "$MANTIS_TOKEN" || true; }
# the header goes to curl on stdin (printf is a shell builtin), never in a command line that ps can show
code=$(printf 'Authorization: Bearer %s\n' "$MANTIS_TOKEN" | curl -s -m 30 -o /dev/null -w '%{http_code}' -H @- "$ADDR/mantis/info" || true)
[ "$code" = 200 ] || { echo "The server at $ADDR did not accept the token (HTTP $code). Is the notebook still running?"; exit 1; }
models=$(printf 'Authorization: Bearer %s\n' "$MANTIS_TOKEN" | curl -s -m 30 -H @- "$ADDR/v1/models" || true)
echo "$models" | grep -qE "\"id\": *\"$MODEL(:latest)?\"" || {
  echo "The server does not offer the model '$MODEL' yet. In the notebook, run step 5 (it makes bolt-e4b-fast), or set MODEL=..."; exit 1; }
gateway_up() { timeout 60 openshell sandbox list < /dev/null > /dev/null 2>&1; }
if command -v nemoclaw > /dev/null && nemoclaw list < /dev/null 2> /dev/null | grep -q "^ *$SANDBOX\b" && gateway_up; then
  # Reuse it only if it is no wider than the Restricted tier: these hosts come with the Balanced tier's presets
  wider=$(timeout 60 openshell policy get "$SANDBOX" --full < /dev/null 2> /dev/null |
          grep -oE 'host: (pypi\.org|files\.pythonhosted\.org|huggingface\.co|github\.com|registry\.yarnpkg\.com|formulae\.brew\.sh)$' |
          sed 's/host: //' | sort -u | tr '\n' ' ' || true)
  if [ -n "$wider" ]; then
    echo "Sandbox '$SANDBOX' exists but allows more than the Restricted tier (${wider% }), so it was not made by this script."
    echo "Remove it with 'nemoclaw $SANDBOX destroy', or choose another name with SANDBOX=..., then run this again."
    exit 1
  fi
  echo "Pointing sandbox '$SANDBOX' at $ADDR ..."
  point() { nemoclaw inference set --provider custom --model "$MODEL" --endpoint-url "$ADDR/v1" --credential-env COMPATIBLE_API_KEY --sandbox "$SANDBOX" < /dev/null 2>&1 | quiet | tail -2; }
  # the first try after a new address can be refused while OpenShell's route settles (seen once as CONNECT 403)
  point || { echo "Trying once more in 15 s ..."; sleep 15; point; }
else
  if command -v nemoclaw > /dev/null && ! gateway_up; then
    # After a restart the OpenShell gateway is not running (it is a user service; a container has no systemd to bring
    # it back). Onboarding starts it again; the old sandbox cannot be reached, so it is recreated.
    echo "The OpenShell gateway is not running: onboarding again, which starts it and recreates '$SANDBOX' ..."
    export NEMOCLAW_RECREATE_SANDBOX=1 NEMOCLAW_RECREATE_WITHOUT_BACKUP=1
  fi
  echo "Installing NemoClaw and creating sandbox '$SANDBOX' (Restricted tier) ..."
  ENDPOINT_URL="$ADDR/v1" MODEL="$MODEL" SANDBOX="$SANDBOX" TIER=restricted bash "$HERE/nemoclaw/setup_container.sh" "${LOGS:-/tmp/mantis-sandbox-logs}" | quiet | sed -n '1,8p'
fi
nemoclaw "$SANDBOX" mcp remove mantis --force < /dev/null > /dev/null 2>&1 || true
openshell provider delete "mantis-mcp-$SANDBOX" > /dev/null 2>&1 || true   # v0.0.148 leaves this behind (also after destroy), and the next add then refuses
# OpenShell's tool rule reads the tool's name, not its arguments, and mantis_do carries an action's name in its
# arguments: so when any action is denied, mantis_do is denied too (each action keeps its own tool).
names=("$@"); if [ $# -gt 0 ] && [[ " $* " != *" mantis_do "* ]]; then names+=(mantis_do); fi
deny=(); for a in "${names[@]}"; do deny+=(--deny-tool "$a"); done
[ $# -eq 0 ] || echo "Denied by OpenShell: ${names[*]}"
echo "Attaching the page's actions as MCP tools ..."
nemoclaw "$SANDBOX" mcp add mantis --url "$ADDR/mcp" --env MANTIS_TOKEN "${deny[@]}" < /dev/null 2>&1 | quiet | tail -3
nemoclaw "$SANDBOX" mcp status mantis --tools < /dev/null 2>&1 | quiet | sed -n '/tool discovery/,$p' | head -30
cat <<MSG

The sandbox is ready. Open the MantisClaw page, connect it to the same server, then ask the sandboxed agent:

  nemoclaw $SANDBOX agent --agent main --session-id "demo-\$(date +%s)" -m "Using the mantis tools, turn the depth map off and set the confidence to 0.8."

(--session-id starts a fresh conversation each time: OpenClaw remembers the old one, and repeats what it said there.)

If the page was not connected yet when this ran, refresh the tool list:  nemoclaw $SANDBOX mcp restart mantis
MSG
