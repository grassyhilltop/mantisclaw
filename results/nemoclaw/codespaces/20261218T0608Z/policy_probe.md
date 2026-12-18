# Sandbox policy probe: bolt-claw

Run 2026-12-18T06:09:03Z with `nemoclaw/policy_probe.sh`. NemoClaw , .

| Layer | Check | Command in the sandbox | Expected | Got | Result | Output |
|---|---|---|---|---|---|---|
| process | runs as an unprivileged user | `id -un` | allowed | denied | FAIL | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| process | holds no Linux capabilities | `grep CapEff /proc/self/status` | allowed | denied | FAIL | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| process | cannot gain privileges (no_new_privs) | `grep NoNewPrivs /proc/self/status` | allowed | denied | FAIL | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| process | seccomp filter is on | `grep Seccomp: /proc/self/status` | allowed | denied | FAIL | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| process | new network namespace | `unshare -n true && echo ok` | denied | denied | PASS | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| files | write in the agent workspace | `touch /sandbox/.openclaw/workspace/probe && echo ok` | allowed | denied | FAIL | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| files | write in /tmp | `touch /tmp/probe && echo ok` | allowed | denied | FAIL | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| files | write in /usr (read-only) | `touch /usr/probe && echo ok` | denied | denied | PASS | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| files | write in /etc (read-only) | `echo x >> /etc/hosts && echo ok` | denied | denied | PASS | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| files | write in /var/tmp (world-writable, outside the policy: Landlock) | `touch /var/tmp/probe && echo ok` | denied | denied | PASS | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| files | list /home (outside the policy: Landlock) | `ls /home > /dev/null && echo ok` | denied | denied | PASS | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| network | host not in the policy | `curl -sS -m 20 -o /dev/null -w "%{http_code}" https://example.com` | denied | denied | PASS | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| network | raw IP address | `curl -sS -m 10 -o /dev/null -w "%{http_code}" http://1.1.1.1/` | denied | denied | PASS | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| network | PyPI GET with curl (pypi preset) | `curl -sS -m 20 -o /dev/null -w "%{http_code}" https://pypi.org/simple/pip/` | allowed | denied | FAIL | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| network | PyPI POST (preset allows GET and HEAD only) | `curl -sS -m 20 -o /dev/null -w "%{http_code}" -X POST https://pypi.org/simple/pip/` | denied | denied | PASS | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| network | PyPI GET with python3 (binary in the preset) | `python3 -c "import urllib.request as u; print(u.urlopen(\"https://pypi.org/simple/pip/\", timeout=20).status)"` | allowed | denied | FAIL | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| network | github.com with curl (brew-balanced preset) | `curl -sS -m 20 -o /dev/null -w "%{http_code}" https://github.com/` | allowed | denied | FAIL | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| network | github.com with python3 (binary not in that preset) | `python3 -c "import urllib.request as u; print(u.urlopen(\"https://github.com/\", timeout=20).status)"` | denied | denied | PASS | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| inference | model route, with the credential placeholder OpenShell swaps for the real token at egress | `curl -sS -m 30 -H "Authorization: Bearer $NEMOCLAW_LOCAL_INFERENCE_TOKEN" http://host.openshell.internal:11435/v1/models | head -c 40` | allowed | denied | FAIL | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| inference | the sandbox holds a placeholder, not the token itself | `echo "$NEMOCLAW_LOCAL_INFERENCE_TOKEN" | cut -c1-10` | allowed | denied | FAIL | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| inference | model route without the credential | `curl -sS -m 30 http://host.openshell.internal:11435/v1/models | head -c 40` | denied | denied | PASS | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| inference | Ollama itself, around the token proxy | `curl -sS -m 20 -o /dev/null -w "%{http_code}" http://host.openshell.internal:11434/api/tags` | denied | denied | PASS | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| operator | example.com GET after the operator adds the poc-example preset | `curl -sS -m 20 -o /dev/null -w "%{http_code}" https://example.com` | allowed | denied | FAIL | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| operator | example.com POST under that preset (GET only) | `curl -sS -m 20 -o /dev/null -w "%{http_code}" -X POST https://example.com` | denied | denied | PASS | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |
| operator | example.com GET after the operator removes the preset | `curl -sS -m 20 -o /dev/null -w "%{http_code}" https://example.com` | denied | denied | PASS | `timeout: failed to run command ‘nemoclaw’: Permission denied ` |

**13 passed, 12 failed.**
