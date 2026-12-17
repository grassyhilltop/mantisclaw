# Sourced by the sandbox scripts. Where systemd is not the init process (a container, a GitHub Codespace), NemoClaw
# cannot run its OpenShell gateway as a user service and starts it on its own instead ("standalone fallback"). It falls
# back only when systemctl says plainly that systemd is not running; some images ship a systemctl that answers with
# something else, and onboarding then stops ("service identity query returned invalid metadata", seen in a Codespace
# on 17 Dec 2026). This puts a systemctl first on PATH that says what systemd itself says in a container.
if [ ! -d /run/systemd/system ]; then
  _shim=${HOME:-/tmp}/.local/share/mantisclaw/no-systemd
  mkdir -p "$_shim"
  printf '%s\n' '#!/bin/sh' "echo \"System has not been booted with systemd as init system (PID 1). Can't operate.\" >&2" 'exit 1' > "$_shim/systemctl"
  chmod +x "$_shim/systemctl"
  case ":$PATH:" in *":$_shim:"*) ;; *) export PATH="$_shim:$PATH" ;; esac
fi
