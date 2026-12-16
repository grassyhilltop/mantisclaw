#!/usr/bin/env bash
# Probe what a Colab VM allows that NVIDIA OpenShell / NemoClaw need: Docker, namespaces, Landlock, seccomp, cgroups.
# Read-only except for installing Docker and trying to start it. Writes /content/out/probe.log and /content/DONE.
# Usage (on the VM): CAP_MIN=20 bash probe_vm.sh
set -uo pipefail
OUT=/content/out; mkdir -p "$OUT"; LOG=$OUT/probe.log; ST=$OUT/status.log
say() { echo "$(date -u +%FT%TZ) $*" >> "$ST"; }
# Hard cap: release the VM after CAP_MIN minutes whatever happens (docs/COLAB.md rule 1).
CAP_MIN=${CAP_MIN:-20}
[ "${NO_CAP:-0}" = 1 ] || ( sleep $((CAP_MIN * 60)); python3 -c "from google.colab import runtime; runtime.unassign()" ) > /dev/null 2>&1 &
say "probe start cap=${CAP_MIN}min"
{
  echo "## kernel";        uname -a; cat /etc/os-release | head -3
  echo "## cpu/mem/disk";  nproc; free -g | sed -n 2p; df -h /content | tail -1
  echo "## gpu";           nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader 2>&1 | head -2
  echo "## init";          ps -p 1 -o comm=; systemctl is-system-running 2>&1 | head -1
  echo "## dmesg sandbox hint"; dmesg 2>&1 | head -3
  echo "## capabilities";  grep -E 'Cap(Eff|Bnd|Prm)|Seccomp|NoNewPrivs' /proc/self/status; (capsh --decode="$(awk '/CapEff/{print $2}' /proc/self/status)" 2>&1 || true)
  echo "## lsm";           cat /sys/kernel/security/lsm 2>&1
  echo "## cgroups";       stat -fc %T /sys/fs/cgroup 2>&1; mount | grep -c cgroup
  echo "## userns";        cat /proc/sys/user/max_user_namespaces 2>&1; (unshare --user --map-root-user true 2>&1 && echo "unshare --user: ok")
  echo "## netns";         (unshare --net true 2>&1 && echo "unshare --net: ok")
  echo "## mountns";       (unshare --mount true 2>&1 && echo "unshare --mount: ok")
  echo "## devices";       ls -la /dev/fuse /dev/kvm /dev/net/tun 2>&1
  echo "## iptables";      (iptables -L -n 2>&1 | head -3); (nft list tables 2>&1 | head -3)
  echo "## overlay mount"; mkdir -p /tmp/ov/{l,u,w,m}; (mount -t overlay overlay -o lowerdir=/tmp/ov/l,upperdir=/tmp/ov/u,workdir=/tmp/ov/w /tmp/ov/m 2>&1 && echo "overlay: ok" && umount /tmp/ov/m)
  echo "## docker present?"; which docker dockerd podman 2>&1
} >> "$LOG" 2>&1
say "basics done"
{
  echo "## docker install"
  if ! command -v dockerd > /dev/null; then curl -fsSL https://get.docker.com -o /tmp/get-docker.sh && sh /tmp/get-docker.sh > $OUT/docker-install.log 2>&1; echo "get-docker rc=$?"; fi
  docker --version 2>&1
  echo "## dockerd start"
  (setsid nohup dockerd > $OUT/dockerd.log 2>&1 < /dev/null &); sleep 15
  docker info 2>&1 | grep -E 'Server Version|Storage Driver|Cgroup|Runtimes|Security|seccomp|ERROR|Cannot|failed' | head -12
  tail -5 $OUT/dockerd.log
  echo "## docker run"
  timeout 120 docker run --rm hello-world 2>&1 | head -8
  echo "## docker run --privileged"
  timeout 120 docker run --rm --privileged busybox sh -c 'echo privileged ok; grep CapEff /proc/self/status' 2>&1 | head -5
} >> "$LOG" 2>&1
say "docker done"
[ "${NO_CAP:-0}" = 1 ] || { tar czf /content/out.tgz -C /content out && touch /content/DONE; }
say "probe done"
