# Sandbox policy probe: bolt-claw

Run 2026-12-18T01:45:09Z with `nemoclaw/policy_probe.sh`. NemoClaw nemoclaw v0.0.148, openshell 0.0.116.

| Layer | Check | Command in the sandbox | Expected | Got | Result | Output |
|---|---|---|---|---|---|---|
| process | runs as an unprivileged user | `id -un` | allowed | allowed | PASS | `sandbox ` |
| process | holds no Linux capabilities | `grep CapEff /proc/self/status` | allowed | allowed | PASS | `CapEff:	0000000000000000 ` |
| process | cannot gain privileges (no_new_privs) | `grep NoNewPrivs /proc/self/status` | allowed | allowed | PASS | `NoNewPrivs:	1 ` |
| process | seccomp filter is on | `grep Seccomp: /proc/self/status` | allowed | allowed | PASS | `Seccomp:	2 ` |
| process | new network namespace | `unshare -n true && echo ok` | denied | denied | PASS | `unshare: unshare failed: Operation not permitted ` |
| files | write in the agent workspace | `touch /sandbox/.openclaw/workspace/probe && echo ok` | allowed | allowed | PASS | `ok ` |
| files | write in /tmp | `touch /tmp/probe && echo ok` | allowed | allowed | PASS | `ok ` |
| files | write in /usr (read-only) | `touch /usr/probe && echo ok` | denied | denied | PASS | `touch: cannot touch '/usr/probe': Permission denied ` |
| files | write in /etc (read-only) | `echo x >> /etc/hosts && echo ok` | denied | denied | PASS | `sh: 1: cannot create /etc/hosts: Permission denied ` |
| files | write in /var/tmp (world-writable, outside the policy: Landlock) | `touch /var/tmp/probe && echo ok` | denied | denied | PASS | `touch: cannot touch '/var/tmp/probe': Permission denied ` |
| files | list /home (outside the policy: Landlock) | `ls /home > /dev/null && echo ok` | denied | denied | PASS | `ls: cannot open directory '/home': Permission denied ` |
| network | host not in the policy | `curl -sS -m 20 -o /dev/null -w "%{http_code}" https://example.com` | denied | denied | PASS | `000curl: (56) CONNECT tunnel failed, response 403 ` |
| network | raw IP address | `curl -sS -m 10 -o /dev/null -w "%{http_code}" http://1.1.1.1/` | denied | denied | PASS | `403 ` |
| network | PyPI GET with curl (pypi preset) | `curl -sS -m 20 -o /dev/null -w "%{http_code}" https://pypi.org/simple/pip/` | allowed | allowed | PASS | `200 ` |
| network | PyPI POST (preset allows GET and HEAD only) | `curl -sS -m 20 -o /dev/null -w "%{http_code}" -X POST https://pypi.org/simple/pip/` | denied | denied | PASS | `403 ` |
| network | PyPI GET with python3 (binary in the preset) | `python3 -c "import urllib.request as u; print(u.urlopen(\"https://pypi.org/simple/pip/\", timeout=20).status)"` | allowed | allowed | PASS | `200 ` |
| network | github.com with curl (brew-balanced preset) | `curl -sS -m 20 -o /dev/null -w "%{http_code}" https://github.com/` | allowed | allowed | PASS | `200 ` |
| network | github.com with python3 (binary not in that preset) | `python3 -c "import urllib.request as u; print(u.urlopen(\"https://github.com/\", timeout=20).status)"` | denied | denied | PASS | `Traceback (most recent call last):   File "/usr/lib/python3.13/urllib/request.py", line 1319, in do_open     h` |
| inference | model route, with the credential placeholder OpenShell swaps for the real token at egress | `curl -sS -m 30 -H "Authorization: Bearer $NEMOCLAW_LOCAL_INFERENCE_TOKEN" http://host.openshell.internal:11435/v1/models | head -c 40` | allowed | unclear | FAIL | `{"detail":"connection to host.openshell. ` |
| inference | the sandbox holds a placeholder, not the token itself | `echo "$NEMOCLAW_LOCAL_INFERENCE_TOKEN" | cut -c1-10` | allowed | allowed | PASS | `openshell: ` |
| inference | model route without the credential | `curl -sS -m 30 http://host.openshell.internal:11435/v1/models | head -c 40` | denied | unclear | FAIL | `{"detail":"connection to host.openshell. ` |
| inference | Ollama itself, around the token proxy | `curl -sS -m 20 -o /dev/null -w "%{http_code}" http://host.openshell.internal:11434/api/tags` | denied | denied | PASS | `403 ` |
| operator | example.com GET after the operator adds the poc-example preset | `curl -sS -m 20 -o /dev/null -w "%{http_code}" https://example.com` | allowed | allowed | PASS | `200 ` |
| operator | example.com POST under that preset (GET only) | `curl -sS -m 20 -o /dev/null -w "%{http_code}" -X POST https://example.com` | denied | denied | PASS | `403 ` |
| operator | example.com GET after the operator removes the preset | `curl -sS -m 20 -o /dev/null -w "%{http_code}" https://example.com` | denied | denied | PASS | `curl: (56) CONNECT tunnel failed, response 403 000 ` |

**23 passed, 2 failed.**
