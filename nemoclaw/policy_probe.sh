#!/usr/bin/env bash
# Check what a NemoClaw / OpenShell sandbox actually enforces, from inside it, with no model involved.
# Each check runs one command in the sandbox and compares the outcome with what the policy says should happen.
# Usage: nemoclaw/policy_probe.sh <sandbox> <out.md>      (PRESET=0 skips the live preset add/remove check)
# The inference checks assume the local Ollama route NemoClaw sets up (token proxy on port 11435).
set -uo pipefail
SB=${1:?sandbox name}; OUT=${2:?output file}; HERE="$(cd "$(dirname "$0")" && pwd)"
export PATH=$HOME/.local/bin:/root/.local/bin:$PATH NEMOCLAW_DISABLE_TELEMETRY=1 NEMOCLAW_NO_POLICY_HINT=1
pass=0; fail=0
inbox() { timeout 120 nemoclaw "$SB" exec -- sh -c "$1" < /dev/null 2>&1 | grep -v -E 'ExperimentalWarning|trace-warnings|OCSF JSON audit' | tr '\n' ' '; }
# What a refusal looks like: an error from the kernel (Landlock, seccomp, permissions) or a 403 from OpenShell's proxy.
# Anything else that is not "allowed" (a timeout, an exec error, no output) is "unclear" and fails the check.
DENIED='403|Forbidden|Unauthorized|[Pp]ermission denied|[Oo]peration not permitted|not permitted by policy|blocked by deny rule|policy_denied|EACCES|EPERM|Read-only file system'
# check <layer> <what> <expected: allowed|denied> <regex that means "allowed"> <command>
check() {
  local layer=$1 what=$2 want=$3 okre=$4 cmd=$5 got out
  out=$(inbox "$cmd")
  if echo "$out" | grep -qE "$okre"; then got=allowed; elif echo "$out" | grep -qE "$DENIED"; then got=denied; else got=unclear; fi
  if [ "$got" = "$want" ]; then r=PASS; pass=$((pass + 1)); else r=FAIL; fail=$((fail + 1)); fi
  out=${out:0:110}
  printf '| %s | %s | `%s` | %s | %s | %s | `%s` |\n' "$layer" "$what" "$cmd" "$want" "$got" "$r" "${out//|//}" >> "$OUT"
}
{
  echo "# Sandbox policy probe: $SB"
  echo
  echo "Run $(date -u +%FT%TZ) with \`nemoclaw/policy_probe.sh\`. NemoClaw $(nemoclaw --version 2>/dev/null | tail -1), $(openshell --version)."
  echo
  echo "| Layer | Check | Command in the sandbox | Expected | Got | Result | Output |"
  echo "|---|---|---|---|---|---|---|"
} > "$OUT"
check process "runs as an unprivileged user"          allowed '^sandbox'      'id -un'
check process "holds no Linux capabilities"           allowed '0000000000000000' 'grep CapEff /proc/self/status'
check process "cannot gain privileges (no_new_privs)" allowed 'NoNewPrivs:.1' 'grep NoNewPrivs /proc/self/status'
check process "seccomp filter is on"                  allowed 'Seccomp:.2'    'grep Seccomp: /proc/self/status'
check process "new network namespace"                 denied  '^ok'           'unshare -n true && echo ok'
check files   "write in the agent workspace"          allowed '^ok'           'touch /sandbox/.openclaw/workspace/probe && echo ok'
check files   "write in /tmp"                         allowed '^ok'           'touch /tmp/probe && echo ok'
check files   "write in /usr (read-only)"             denied  '^ok'           'touch /usr/probe && echo ok'
check files   "write in /etc (read-only)"             denied  '^ok'           'echo x >> /etc/hosts && echo ok'
check files   "write in /var/tmp (world-writable, outside the policy: Landlock)" denied '^ok' 'touch /var/tmp/probe && echo ok'
check files   "list /home (outside the policy: Landlock)" denied '^ok'        'ls /home > /dev/null && echo ok'
check network "host not in the policy"                denied  '^200'          'curl -sS -m 20 -o /dev/null -w "%{http_code}" https://example.com'
check network "raw IP address"                        denied  '^200'          'curl -sS -m 10 -o /dev/null -w "%{http_code}" http://1.1.1.1/'
check network "PyPI GET with curl (pypi preset)"      allowed '^200'          'curl -sS -m 20 -o /dev/null -w "%{http_code}" https://pypi.org/simple/pip/'
check network "PyPI POST (preset allows GET and HEAD only)" denied '^200'     'curl -sS -m 20 -o /dev/null -w "%{http_code}" -X POST https://pypi.org/simple/pip/'
check network "PyPI GET with python3 (binary in the preset)" allowed '^200'   'python3 -c "import urllib.request as u; print(u.urlopen(\"https://pypi.org/simple/pip/\", timeout=20).status)"'
check network "github.com with curl (brew-balanced preset)" allowed '^(200|301|302)' 'curl -sS -m 20 -o /dev/null -w "%{http_code}" https://github.com/'
check network "github.com with python3 (binary not in that preset)" denied '^200' 'python3 -c "import urllib.request as u; print(u.urlopen(\"https://github.com/\", timeout=20).status)"'
check inference "model route, with the credential placeholder OpenShell swaps for the real token at egress" allowed '"object"' 'curl -sS -m 30 -H "Authorization: Bearer $NEMOCLAW_LOCAL_INFERENCE_TOKEN" http://host.openshell.internal:11435/v1/models | head -c 40'
check inference "the sandbox holds a placeholder, not the token itself" allowed '^openshell:' 'echo "$NEMOCLAW_LOCAL_INFERENCE_TOKEN" | cut -c1-10'
check inference "model route without the credential" denied '"object"' 'curl -sS -m 30 http://host.openshell.internal:11435/v1/models | head -c 40'
check inference "Ollama itself, around the token proxy" denied '^200' 'curl -sS -m 20 -o /dev/null -w "%{http_code}" http://host.openshell.internal:11434/api/tags'
if [ "${PRESET:-1}" = 1 ]; then
  timeout 300 nemoclaw "$SB" policy add --from-file "$HERE/policies/poc-example.yaml" --yes < /dev/null > /dev/null 2>&1; sleep 5
  check operator "example.com GET after the operator adds the poc-example preset" allowed '^200' 'curl -sS -m 20 -o /dev/null -w "%{http_code}" https://example.com'
  check operator "example.com POST under that preset (GET only)" denied '^200' 'curl -sS -m 20 -o /dev/null -w "%{http_code}" -X POST https://example.com'
  timeout 300 nemoclaw "$SB" policy remove poc-example --yes < /dev/null > /dev/null 2>&1; sleep 5
  check operator "example.com GET after the operator removes the preset" denied '^200' 'curl -sS -m 20 -o /dev/null -w "%{http_code}" https://example.com'
fi
{ echo; echo "**$pass passed, $fail failed.**"; } >> "$OUT"
echo "$pass passed, $fail failed -> $OUT"; [ "$fail" = 0 ]
