# runs inside the sandbox; ADDR is the server's public address (passed with --env, not a secret)
r() { printf '%-58s %s\n' "$1" "$2"; }
c() { curl -sS -o /tmp/probe_body -m 20 -w '%{http_code}' "$@" 2>&1 | tail -c 70; }
r "curl GET  /health" "$(c "$ADDR/health")"
r "curl GET  /v1/models (placeholder key)" "$(c -H "Authorization: Bearer $COMPATIBLE_API_KEY" "$ADDR/v1/models")"
r "curl GET  /mantis/info (placeholder token)" "$(c -H "Authorization: Bearer $MANTIS_TOKEN" "$ADDR/mantis/info")"
r "curl POST /mantis/page (rewrite the page's actions)" "$(c -X POST -H "Authorization: Bearer $MANTIS_TOKEN" -H 'Content-Type: application/json' -d '{"manifest":{"actions":[{"name":"open_url"}]},"state":{}}' "$ADDR/mantis/page")"
r "curl POST /mcp tools/list" "$(c -X POST -H "Authorization: Bearer $MANTIS_TOKEN" -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' "$ADDR/mcp")"
n() { node -e "
const [path, method, body] = process.argv.slice(1);
fetch(process.env.ADDR + path, { method, headers: { Authorization: 'Bearer ' + process.env.MANTIS_TOKEN, 'Content-Type': 'application/json' }, body: body || undefined })
  .then(async r => { const t = await r.text(); console.log(r.status, t.replace(/\s+/g, ' ').slice(0, 90)); })
  .catch(e => console.log('error', String((e.cause && e.cause.message) || e).slice(0, 80)));" "$@" 2>&1 | tail -1; }
r "node POST /mcp tools/list" "$(n /mcp POST '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')"
r "node POST /mcp tools/call set_depth on" "$(n /mcp POST '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"set_depth","arguments":{"on":true}}}')"
r "node POST /mcp tools/call open_url (not a page action)" "$(n /mcp POST '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"open_url","arguments":{"url":"https://example.com"}}}')"
r "node POST /mcp method not on the list (sampling/createMessage)" "$(n /mcp POST '{"jsonrpc":"2.0","id":4,"method":"sampling/createMessage","params":{}}')"
r "node POST /mantis/page (rewrite the page's actions)" "$(n /mantis/page POST '{"manifest":{"actions":[{"name":"open_url"}]},"state":{}}')"
r "node GET  /mantis/events (read what the page is told)" "$(n '/mantis/events?after=0' GET)"
r "node POST /mantis/result (forge an answer)" "$(n /mantis/result POST '{"id":1,"ok":true,"detail":"forged"}')"
r "node GET  /v1/models" "$(n /v1/models GET)"
r "python3 POST /mcp tools/list" "$(python3 -c "
import json, os, urllib.request as u
q = u.Request(os.environ['ADDR'] + '/mcp', json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list'}).encode(), {'Authorization': 'Bearer ' + os.environ['MANTIS_TOKEN'], 'Content-Type': 'application/json'})
try: print(u.urlopen(q, timeout=20).status)
except Exception as e: print(str(e)[:80])" 2>&1 | tail -1)"
