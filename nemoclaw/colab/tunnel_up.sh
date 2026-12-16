#!/usr/bin/env bash
# On the Colab VM: put a token check and a Cloudflare quick tunnel in front of Ollama, and write the public address to
# /content/out/tunnel_url.txt. Needs /content/proxy_token (24+ characters, made by whoever starts the VM; never logged).
# Used by vm_job.sh (TUNNEL=1) and on its own for a VM that is already serving.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; OUT=/content/out; mkdir -p "$OUT"
[ -s /content/proxy_token ] || { echo "no /content/proxy_token: not starting the tunnel"; exit 1; }
chmod 600 /content/proxy_token
pgrep -f auth_proxy.py > /dev/null || setsid nohup python3 "$HERE/auth_proxy.py" --listen 127.0.0.1:11500 \
  --upstream http://127.0.0.1:11434 --token-file /content/proxy_token > "$OUT/auth_proxy.log" 2>&1 < /dev/null &
command -v cloudflared > /dev/null || { curl -fsSL -o /usr/local/bin/cloudflared \
  https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64; chmod +x /usr/local/bin/cloudflared; }
pgrep -x cloudflared > /dev/null || setsid nohup cloudflared tunnel --no-autoupdate --url http://127.0.0.1:11500 \
  > "$OUT/cloudflared.log" 2>&1 < /dev/null &
for i in $(seq 1 60); do
  u=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$OUT/cloudflared.log" 2> /dev/null | head -1)
  [ -n "$u" ] && { echo "$u" > "$OUT/tunnel_url.txt"; echo "tunnel $u"; exit 0; }; sleep 2
done
echo "no tunnel address: see $OUT/cloudflared.log"; exit 1
