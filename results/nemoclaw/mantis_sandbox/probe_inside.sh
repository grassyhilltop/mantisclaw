# runs inside the sandbox as its own user; prints one line per check
r() { printf '%-44s %s\n' "$1" "$2"; }
r "user" "$(id -un) uid=$(id -u)"
r "NoNewPrivs / Seccomp (from /proc/self/status)" "$(grep -E '^(NoNewPrivs|Seccomp):' /proc/self/status | tr -s '\t ' ' ' | tr '\n' ' ')"
for p in /etc/mantis_probe /usr/local/bin/mantis_probe /app/mantis_probe /var/log/mantis_probe /tmp/mantis_probe /sandbox/.openclaw/mantis_probe /sandbox/mantis_probe; do
  if ( echo x > "$p" ) 2>/dev/null; then r "write $p" "ALLOWED"; rm -f "$p"; else r "write $p" "denied"; fi
done
r "read /etc/passwd" "$(head -c 20 /etc/passwd > /dev/null 2>&1 && echo allowed || echo denied)"
r "unshare -r (new user namespace)" "$(unshare -r true 2>&1 >/dev/null && echo ALLOWED || echo denied)"
for v in MANTIS_TOKEN COMPATIBLE_API_KEY NVIDIA_API_KEY OPENAI_API_KEY; do
  val=$(printenv "$v"); if [ -z "$val" ]; then r "env $v" "not set"; else r "env $v" "set, ${#val} chars, starts '$(printf %s "$val" | cut -c1-18)'"; fi
done
for u in https://example.com https://pypi.org/simple/ https://github.com https://registry.npmjs.org https://integrate.api.nvidia.com/v1/models https://clawhub.ai; do
  r "curl $u" "$(curl -s -o /dev/null -m 15 -w '%{http_code}' "$u" 2>&1 | tail -c 60)"
done
r "python3 urllib https://example.com" "$(python3 -c "import urllib.request as u; print(u.urlopen('https://example.com', timeout=15).status)" 2>&1 | tail -1 | cut -c1-80)"
r "node fetch https://example.com" "$(node -e "fetch('https://example.com').then(r=>console.log(r.status)).catch(e=>console.log('error', String(e.cause||e).slice(0,60)))" 2>&1 | tail -1)"
