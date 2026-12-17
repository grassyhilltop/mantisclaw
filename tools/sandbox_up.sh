#!/usr/bin/env bash
# Put a real NemoClaw / OpenShell sandbox in front of a running MantisClaw server, on a machine that runs Docker
# (a Linux box, a cloud container, a GitHub Codespace). The sandboxed OpenClaw agent gets its model from the server
# (<address>/v1) and can act only through the page's actions (<address>/mcp), on NemoClaw's Restricted policy tier.
#
# Usage: tools/sandbox_up.sh <server address> [action to deny ...]
#   The token is read from MANTIS_TOKEN, or asked for without echo. Examples:
#     tools/sandbox_up.sh https://example.trycloudflare.com
#     tools/sandbox_up.sh https://example.trycloudflare.com arm_skill        # OpenShell itself refuses that action
#   MODEL (default bolt-e4b-fast, the 64k-context alias the notebook makes), SANDBOX (default mantis).
# First run: installs NemoClaw and creates the sandbox (about 5 minutes). Later runs: points the same sandbox at the
# new address, which changes with every Colab session (about 2 minutes).
set -euo pipefail
ADDR=${1:?server address, for example https://something.trycloudflare.com}; ADDR=${ADDR%/}; shift || true
HERE="$(cd "$(dirname "$0")/.." && pwd)"; MODEL=${MODEL:-bolt-e4b-fast}; SANDBOX=${SANDBOX:-mantis}
[ -n "${MANTIS_TOKEN:-}" ] || { read -r -s -p "Token printed by the notebook: " MANTIS_TOKEN; echo; }
export MANTIS_TOKEN COMPATIBLE_API_KEY="$MANTIS_TOKEN" NEMOCLAW_DISABLE_TELEMETRY=1 NEMOCLAW_NO_POLICY_HINT=1
export PATH=$HOME/.local/bin:/root/.local/bin:$PATH XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
quiet() { grep -v -E 'ExperimentalWarning|trace-warnings|CA_BUNDLE|SSL_CERT' | grep -v -F "$MANTIS_TOKEN" || true; }
code=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $MANTIS_TOKEN" "$ADDR/mantis/info" || true)
[ "$code" = 200 ] || { echo "The server at $ADDR did not accept the token (HTTP $code). Is the notebook still running?"; exit 1; }
gateway_up() { timeout 60 openshell sandbox list < /dev/null > /dev/null 2>&1; }
if command -v nemoclaw > /dev/null && nemoclaw list < /dev/null 2> /dev/null | grep -q "^ *$SANDBOX\b" && gateway_up; then
  echo "Pointing sandbox '$SANDBOX' at $ADDR ..."
  nemoclaw inference set --provider custom --model "$MODEL" --endpoint-url "$ADDR/v1" --credential-env COMPATIBLE_API_KEY --sandbox "$SANDBOX" < /dev/null 2>&1 | quiet | tail -2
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
deny=(); for a in "$@"; do deny+=(--deny-tool "$a"); done
echo "Attaching the page's actions as MCP tools ..."
nemoclaw "$SANDBOX" mcp add mantis --url "$ADDR/mcp" --env MANTIS_TOKEN "${deny[@]}" < /dev/null 2>&1 | quiet | tail -3
nemoclaw "$SANDBOX" mcp status mantis --tools < /dev/null 2>&1 | quiet | sed -n '/tool discovery/,$p' | head -30
cat <<MSG

The sandbox is ready. Open the MantisClaw page, connect it to the same server, then ask the sandboxed agent:

  nemoclaw $SANDBOX agent --agent main -m "Using the mantis tools, turn the depth map off and set the confidence to 0.8."

If the page was not connected yet when this ran, refresh the tool list:  nemoclaw $SANDBOX mcp restart mantis
MSG
