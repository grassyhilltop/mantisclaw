# runs inside the sandbox after `tools/sandbox_up.sh <address> arm_skill`; ADDR is the server's public address (passed
# with --env, not a secret). Checks that denying arm_skill in OpenShell also closes the general mantis_do tool.
r() { printf '%-66s %s\n' "$1" "$2"; }
n() { node -e "
const [body] = process.argv.slice(1);
fetch(process.env.ADDR + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.MANTIS_TOKEN, 'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream' }, body })
  .then(async r => { const t = await r.text(); console.log(r.status, t.replace(/\s+/g, ' ').slice(0, 110)); })
  .catch(e => console.log('error', String((e.cause && e.cause.message) || e).slice(0, 80)));" "$@" 2>&1 | tail -1; }
call() { printf '{"jsonrpc":"2.0","id":%s,"method":"tools/call","params":{"name":"%s","arguments":%s}}' "$1" "$2" "$3"; }
r "tools/list (names)" "$(node -e "
fetch(process.env.ADDR + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.MANTIS_TOKEN, 'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
  .then(async r => { const t = await r.text(); let names = []; try { names = JSON.parse(t).result.tools.map(x => x.name); } catch (e) {}
    console.log(r.status, names.length + ' tools; arm_skill ' + (names.includes('arm_skill') ? 'listed' : 'absent') + '; mantis_do ' + (names.includes('mantis_do') ? 'listed' : 'absent')); })
  .catch(e => console.log('error', String((e.cause && e.cause.message) || e).slice(0, 80)));" 2>&1 | tail -1)"
r "tools/call set_depth on (allowed)" "$(n "$(call 2 set_depth '{"on":true}')")"
r "tools/call arm_skill (denied by name)" "$(n "$(call 3 arm_skill '{"skill":"pick_up","target":"teddy bear"}')")"
r "tools/call mantis_do {action: arm_skill} (the old way around)" "$(n "$(call 4 mantis_do '{"action":"arm_skill","args":{"skill":"pick_up","target":"teddy bear"}}')")"
r "tools/call mantis_do {action: set_depth} (mantis_do itself denied)" "$(n "$(call 5 mantis_do '{"action":"set_depth","args":{"on":false}}')")"
r "tools/call arm\\u005fskill (escaped name)" "$(n '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"arm\u005fskill","arguments":{"skill":"pick_up","target":"teddy bear"}}}')"
r "tools/call mantis_actions (listing is still allowed)" "$(n "$(call 7 mantis_actions '{}')" | cut -c1-40)"
