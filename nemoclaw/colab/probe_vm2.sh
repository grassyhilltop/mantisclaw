#!/usr/bin/env bash
# Second Colab probe: can Docker run at all without a bridge or firewall rules, and is Landlock there?
# Appends to /content/out/probe2.log. Run after probe_vm.sh (Docker already installed).
set -uo pipefail
OUT=/content/out; LOG=$OUT/probe2.log
{
  echo "## dockerd --iptables=false --bridge=none"
  pkill dockerd 2>/dev/null; sleep 2
  (setsid nohup dockerd --iptables=false --ip6tables=false --bridge=none > $OUT/dockerd2.log 2>&1 < /dev/null &); sleep 15
  docker info 2>&1 | grep -E 'Server Version|Storage Driver|Cgroup|ERROR|Cannot|failed' | head -6
  grep -E 'level=(error|fatal)|failed to start' $OUT/dockerd2.log | tail -4 | cut -c1-400
  echo "## docker run --network=host"
  timeout 180 docker run --rm --network=host hello-world 2>&1 | head -6 | cut -c1-400
  echo "## dockerd vfs storage"
  pkill dockerd 2>/dev/null; sleep 3
  (setsid nohup dockerd --iptables=false --ip6tables=false --bridge=none --storage-driver=vfs --data-root=/content/docker-vfs > $OUT/dockerd3.log 2>&1 < /dev/null &); sleep 15
  docker info 2>&1 | grep -E 'Server Version|Storage Driver|ERROR|Cannot' | head -4
  timeout 180 docker run --rm --network=host hello-world 2>&1 | head -6 | cut -c1-400
  echo "## landlock ABI (syscall 444, flag LANDLOCK_CREATE_RULESET_VERSION)"
  python3 -c "
import ctypes, os
libc = ctypes.CDLL(None, use_errno=True)
r = libc.syscall(444, None, 0, 1)
print('landlock abi', r, '' if r >= 0 else os.strerror(ctypes.get_errno()))"
  echo "## seccomp filter install (prctl) allowed?"
  python3 -c "
import ctypes, os
libc = ctypes.CDLL(None, use_errno=True)
print('no_new_privs', libc.prctl(38, 1, 0, 0, 0))"
  echo "## clone newuser/newnet via unshare(2)"
  python3 -c "
import ctypes, os
libc = ctypes.CDLL(None, use_errno=True)
for name, flag in [('CLONE_NEWUSER', 0x10000000), ('CLONE_NEWNET', 0x40000000), ('CLONE_NEWNS', 0x20000), ('CLONE_NEWPID', 0x20000000), ('CLONE_NEWUTS', 0x4000000)]:
    pid = os.fork()
    if pid == 0:
        r = libc.unshare(flag); os._exit(0 if r == 0 else ctypes.get_errno())
    _, st = os.waitpid(pid, 0); e = os.WEXITSTATUS(st)
    print(name, 'ok' if e == 0 else os.strerror(e))"
  pkill dockerd 2>/dev/null
} > "$LOG" 2>&1
touch /content/DONE2
