#!/usr/bin/env bash
# Runs when the Codespace is created: says whether this machine can host a real OpenShell sandbox, and what to do next.
# OpenShell needs Docker, Linux namespaces and the Landlock security module (ABI 3 or newer).
{
  echo "kernel   $(uname -r)"; echo "cpus     $(nproc)"; echo "memory   $(free -g | awk 'NR==2{print $2}') GB"
  echo "docker   $(docker --version 2> /dev/null || echo missing)"
  echo "lsm      $(cat /sys/kernel/security/lsm 2> /dev/null || echo unreadable)"
  echo "landlock ABI $(python3 -c 'import ctypes; print(ctypes.CDLL(None).syscall(444, None, 0, 1))' 2> /dev/null || echo unknown)  (3 or more is needed; -1 means not available)"
  echo "unshare  $(unshare --user --map-root-user true 2>&1 && echo ok)"
} | tee /tmp/mantis_machine.txt
cat <<'MSG'

To put a NemoClaw sandbox in front of your MantisClaw server:
  1. run the Colab notebook (colab/mantisclaw_colab.ipynb) and copy the address and token it prints;
  2. here, run:   tools/sandbox_up.sh https://<address>.trycloudflare.com
The first run installs NemoClaw and takes about five minutes.
MSG
