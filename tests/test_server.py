"""The server's HTTP behaviour that review findings pinned down, with the keyword stand-in model and fake detector.

The server runs in this process on 127.0.0.1:8852 (MANTIS_TEST_PORT to change it), so the checks can also look at its
counters.    python3 -m pytest -q tests/test_server.py
"""
import http.client
import importlib.util
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import ThreadingHTTPServer

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = int(os.environ.get("MANTIS_TEST_PORT", "8852"))
TOKEN = "s" * 40
MAN = json.load(open(os.path.join(ROOT, "tests", "fasteyes_manifest.json")))


@pytest.fixture(scope="module")
def M():
    tok = tempfile.NamedTemporaryFile("w", suffix=".token", delete=False)
    tok.write(TOKEN)
    tok.close()
    argv, sys.argv = sys.argv, ["mantis_server.py", "--token-file", tok.name]
    env = {k: os.environ.get(k) for k in ("MANTIS_FAKE_LLM", "MANTIS_FAKE_DETECT")}
    os.environ.update(MANTIS_FAKE_LLM="1", MANTIS_FAKE_DETECT="1")
    try:
        spec = importlib.util.spec_from_file_location("mantis_server_http_test", os.path.join(ROOT, "server", "mantis_server.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    finally:
        sys.argv = argv
        os.unlink(tok.name)
        for k, v in env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), mod.H)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield mod
    srv.shutdown()
    srv.server_close()
    if mod.GUARD.proc is not None:
        mod.GUARD._stop()


def req(method, path, body=None, token=TOKEN, raw=None, timeout=70):
    c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=timeout)
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    c.request(method, path, data, headers)
    r = c.getresponse()
    out = r.read()
    c.close()
    try:
        return r.status, json.loads(out) if out else None
    except ValueError:
        return r.status, out


def rpc(method, params=None, i=1):
    return req("POST", "/mcp", {"jsonrpc": "2.0", "id": i, "method": method, "params": params or {}})


def page_up(manifest=MAN):
    assert req("POST", "/mantis/page", {"manifest": manifest, "state": {}})[0] == 200


def events(after):
    return req("GET", "/mantis/events?after=%d" % after)[1]["events"]


def last_id():
    rpc("tools/call", {"name": "not_an_action_marker", "arguments": {}})
    return events(0)[-1]["id"]


# ---- H1: reading /mantis/events takes nothing away from another reader ------------------------------------------
def test_a_second_reader_takes_nothing_from_the_page(M):
    page_up()
    seen = last_id()                                     # the page has read everything so far
    for i in range(120):                                 # refused calls while the page is busy elsewhere
        rpc("tools/call", {"name": "hidden_refusal_%d" % i, "arguments": {}})
    assert len(events(seen)) == 120                      # another tab, or another token holder, reads first
    got = events(seen)                                   # then the page
    assert [e["name"] for e in got] == ["hidden_refusal_%d" % i for i in range(120)]
    assert [e["id"] for e in got] == list(range(seen + 1, seen + 121))     # ids without gaps


def test_the_queue_is_bounded_and_a_gap_shows_what_was_lost(M):
    page_up()
    seen = last_id()
    n = M.QUEUE_MAX + 30
    for i in range(n):
        rpc("tools/call", {"name": "flood_%d" % i, "arguments": {"junk": "x" * 5000}})
    got = events(seen)
    assert len(got) == M.QUEUE_MAX and len(M.QUEUE) == M.QUEUE_MAX
    assert got[0]["id"] - seen - 1 == 30                 # the reader can tell it missed 30
    assert all(len(json.dumps(e)) < 2000 for e in got)   # a refused call's arguments are not kept when large


# ---- M2 and nvidia F1: one call per request, read the same way by everything in front of the server -------------
def test_batches_duplicate_keys_and_nan_are_refused_before_the_guard(M):
    page_up()
    seen = last_id()
    s, b = req("POST", "/mcp", [{"jsonrpc": "2.0", "id": 1, "method": "ping"},
                                {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "arm_skill", "arguments": {}}}])
    assert s == 400 and b["error"]["code"] == -32600
    dup = b'{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"set_depth","name":"arm_skill","arguments":{}}}'
    assert req("POST", "/mcp", raw=dup)[0] == 400
    nan = b'{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"set_confidence","arguments":{"value":NaN}}}'
    assert req("POST", "/mcp", raw=nan)[0] == 400
    assert req("POST", "/mantis/chat", raw=b'{"text": "depth off", "text": "x"}')[0] == 400
    assert M.QUEUE[-1]["id"] == seen                   # none of them reached the guard or the page


# ---- M1: a malformed manifest breaks nothing; only an answer to a waiting call is taken -------------------------
def test_a_nameless_action_breaks_neither_tools_list_nor_chat(M):
    bad = {"actions": MAN["actions"] + [{"description": "no name", "params": {}}, "junk",
                                        {"name": "odd", "params": {"p": "not a spec", "q": {"type": "enum", "values": 5}}}]}
    page_up(bad)
    s, b = rpc("tools/list")
    names = [t["name"] for t in b["result"]["tools"]]
    assert s == 200 and "set_depth" in names and "odd" in names
    s, b = req("POST", "/mantis/chat", {"text": "turn the depth off", "manifest": bad, "state": {}})
    assert s == 200 and [a["name"] for a in b["actions"]] == ["set_depth"]
    assert req("POST", "/mantis/chat", {"text": "depth off", "manifest": ["not", "a", "dict"], "state": {}})[0] == 200
    page_up()


def test_only_an_answer_to_a_waiting_call_is_taken(M):
    page_up()
    for i in range(50):                                  # answers nobody asked for are not kept
        assert req("POST", "/mantis/result", {"id": 10 ** 6 + i, "ok": True, "detail": "forged"})[0] == 200
    assert M.RESULTS == {}
    seen = last_id()
    out = {}
    t = threading.Thread(target=lambda: out.update(r=rpc("tools/call", {"name": "set_depth", "arguments": {"on": False}})))
    t.start()
    end = time.time() + 10
    while not [e for e in events(seen) if e["kind"] == "do"] and time.time() < end:
        time.sleep(0.05)
    ev = [e for e in events(seen) if e["kind"] == "do"][0]
    req("POST", "/mantis/result", {"id": ev["id"] + 1, "ok": True, "detail": "wrong id"})
    req("POST", "/mantis/result", {"id": ev["id"], "ok": True, "detail": "Depth is off."})
    t.join(15)
    assert out["r"][1]["result"]["content"][0]["text"] == "Done: Depth is off."
    assert M.RESULTS == {} and M.WAITING == set()


# ---- nvidia F13: what counts as use, for the notebook's idle release -------------------------------------------
def test_an_open_page_alone_does_not_count_as_use(M):
    M.STATS["last_request"] = 0
    page_up()
    events(0)
    req("GET", "/mantis/info")
    req("POST", "/mantis/result", {"id": 1, "ok": True})
    rpc("initialize", {"clientInfo": {"name": "x"}})
    rpc("tools/list")
    assert M.STATS["last_request"] == 0
    for use in (lambda: req("POST", "/mantis/chat", {"text": "depth off", "manifest": MAN, "state": {}}),
                lambda: req("POST", "/mantis/detect?conf=0.3", raw=b"\xff\xd8 not really a jpeg"),
                lambda: rpc("tools/call", {"name": "not_an_action", "arguments": {}})):
        M.STATS["last_request"] = 0
        use()
        assert M.STATS["last_request"] > 0


def test_the_events_wait_does_not_count_as_use(M):
    page_up()
    seen = last_id()
    M.STATS["last_request"] = 0
    t = threading.Thread(target=lambda: events(seen))   # the page's long wait; answered by the next event
    t.start()
    time.sleep(0.3)
    M.STATS["last_request"] = 0
    with M.QCOND:
        M.queue_event({"kind": "refused", "name": "x", "args": {}, "rule": "G1", "reason": "test", "client": ""})
    t.join(5)
    assert M.STATS["last_request"] == 0


def health_from(origin):
    c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=10)
    c.request("GET", "/health", headers={"Origin": origin} if origin else {})
    r = c.getresponse(); r.read(); c.close()
    assert r.status == 200


def test_a_page_in_front_keeps_the_vm_only_with_page_keeps_alive(M):
    M.STATS["last_request"] = 0
    M.STATS.pop("page_alive", None)
    health_from("https://grassyhilltop.github.io")      # the page's 30 s check, while its tab is in front
    assert M.last_use() == 0                            # the default: a forgotten tab does not hold the GPU
    M.A.page_keeps_alive = True                         # what the notebook asks for
    try:
        health_from("")                                 # the notebook's own tunnel check (curl, no page): not use
        health_from("https://example.com")              # a page this server does not serve: not use
        assert M.last_use() == 0
        health_from("https://grassyhilltop.github.io")
        assert M.last_use() >= time.time() - 30
    finally:
        M.A.page_keeps_alive = False
        M.STATS.pop("page_alive", None)


def test_a_public_page_may_reach_a_server_on_this_computer(M):
    c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=10)
    c.request("OPTIONS", "/mantis/info", headers={"Origin": "https://grassyhilltop.github.io", "Access-Control-Request-Method": "GET",
                                                  "Access-Control-Request-Private-Network": "true"})
    r = c.getresponse(); r.read(); c.close()
    assert r.status == 204 and r.getheader("Access-Control-Allow-Private-Network") == "true"
    assert r.getheader("Access-Control-Allow-Origin") == "https://grassyhilltop.github.io"


def test_the_events_answer_says_how_long_it_waited(M):
    page_up()
    seen = last_id()
    code, got = req("GET", "/mantis/events?after=0")            # what is there already: answered at once
    assert code == 200 and got["events"] and got["waited_ms"] < 500
    box = {}
    t = threading.Thread(target=lambda: box.update(got=req("GET", "/mantis/events?after=%d" % seen)[1]))
    t.start()
    time.sleep(1.6)                                              # the page waits; then something new is asked
    with M.QCOND:
        M.queue_event({"kind": "refused", "name": "y", "args": {}, "rule": "G1", "reason": "test", "client": ""})
    t.join(5)
    assert [e["name"] for e in box["got"]["events"]] == ["y"] and box["got"]["waited_ms"] >= 1500


# ---- L3: no token, no memory; a bad Content-Length is an answer, not a crash ------------------------------------
def raw_exchange(data, wait=3.0):
    s = socket.create_connection(("127.0.0.1", PORT), timeout=wait)
    s.sendall(data)
    got = b""
    try:
        while True:
            chunk = s.recv(65536)
            if not chunk:
                return got, True                         # the server closed the connection
            got += chunk
    except socket.timeout:
        return got, False
    finally:
        s.close()


def test_no_token_large_body_is_answered_at_once_and_not_read(M):
    t = time.time()
    got, closed = raw_exchange(b"POST /mantis/chat HTTP/1.1\r\nHost: x\r\nContent-Length: 8000000\r\n\r\n" + b"a" * 1000)
    assert got.startswith(b"HTTP/1.1 401") and closed and time.time() - t < 2.5


def test_bad_content_length_gets_400(M):
    got, closed = raw_exchange(b"POST /mantis/chat HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer " + TOKEN.encode() +
                               b"\r\nContent-Length: abc\r\n\r\n")
    assert got.startswith(b"HTTP/1.1 400") and closed


def test_after_a_wrong_token_the_same_connection_still_serves(M):
    body = json.dumps({"text": "depth off", "manifest": {"actions": []}, "state": {}}).encode()
    one = lambda tok: (b"POST /mantis/chat HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer " + tok.encode() +
                       b"\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n" % len(body) + body)
    s = socket.create_connection(("127.0.0.1", PORT), timeout=5)
    s.sendall(one("not-the-token-not-the-token-xx"))
    time.sleep(0.5)
    first = s.recv(65536)
    s.sendall(one(TOKEN))
    time.sleep(0.5)
    second = s.recv(65536)
    s.close()
    assert first.startswith(b"HTTP/1.1 401") and second.startswith(b"HTTP/1.1 200")


def test_a_silent_connection_is_closed(M, monkeypatch):
    monkeypatch.setattr(M.H, "timeout", 1)
    got, closed = raw_exchange(b"POST /mantis/chat HTTP/1.1\r\nHost: x\r\n", wait=4)   # headers never finished
    assert closed and got == b""


# ---- L9: replies that claim an action without a call ------------------------------------------------------------
def test_claims_without_a_call_are_recognised(M):
    for s in ("Done: depth off.", " done", "OK, done.", "... [did: set_depth]", "The depth map is now off.",
              "I've turned the depth map off for you.", "Sure! Done.", "**Done** - depth off", "Depth: off \u2705",
              "I have set the confidence to 0.8.", "I stopped the camera."):
        assert M.CLAIMS_DONE.match(s), s
    for s in ("I cannot open YouTube.", "Doner kebab is not a control here.", "That is outside what I can do.", "",
              "Should I stop the camera?", "Which object should I pick up?", "I can't turn the lights on here.",
              "Do you want me to set the confidence to 0.8?", "I have no control for that."):
        assert not M.CLAIMS_DONE.match(s), s


def test_the_first_start_makes_the_token_and_logs_no_link(tmp_path):
    # A person at a terminal gets a link with the token; a log file (Colab, a job) never does.
    tok = tmp_path / "mantis_token"
    env = dict(os.environ, MANTIS_FAKE_LLM="1", MANTIS_FAKE_DETECT="1")
    p = subprocess.Popen([sys.executable, os.path.join(ROOT, "server", "mantis_server.py"), "--token-file", str(tok),
                          "--listen", "127.0.0.1:%d" % (PORT + 7)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
    try:
        for _ in range(100):
            if tok.exists() and tok.read_text():
                break
            time.sleep(0.1)
        time.sleep(1.5)
    finally:
        p.terminate()
        out = p.communicate(timeout=10)[0].decode()
    token = tok.read_text().strip()
    assert len(token) >= 24 and (tok.stat().st_mode & 0o777) == 0o600
    assert "made a new token" in out and token not in out and "#u=" not in out


def test_the_gpu_without_nvidia(M, monkeypatch):
    # A Mac: no nvidia-smi, the model in GPU memory (Metal) as Ollama reports it, the chip's name from sysctl
    def run(cmd, **kw):
        if cmd[0] == "nvidia-smi":
            raise FileNotFoundError(cmd[0])
        return subprocess.CompletedProcess(cmd, 0, stdout="Apple M3 Max\n", stderr="")
    vram = {"v": 3_000_000_000}
    monkeypatch.setattr(M.subprocess, "run", run)
    monkeypatch.setattr(M, "FAKE_LLM", False)
    monkeypatch.setattr(M, "ollama", lambda path, body=None, timeout=600: {"models": [{"name": M.A.model, "size_vram": vram["v"]}]})
    monkeypatch.setattr(M.sys, "platform", "darwin")
    monkeypatch.setattr(M.platform, "machine", lambda: "arm64")
    M._mac_chip.clear()
    assert M.gpu_info() == "Apple M3 Max GPU"
    vram["v"] = 0                                       # loaded on the processor only: no GPU, as it is
    assert M.gpu_info() is None
    vram["v"] = 3_000_000_000
    monkeypatch.setattr(M.sys, "platform", "linux")     # another GPU (AMD, Intel): no name, but a GPU
    monkeypatch.setattr(M.platform, "machine", lambda: "x86_64")
    assert M.gpu_info() == "GPU"
    M._mac_chip.clear()


def test_ollama_without_the_model_or_not_running_says_how_to_fix_it(M, monkeypatch):
    import urllib.error
    monkeypatch.setattr(M, "FAKE_LLM", False)
    def no_model(path, body=None, timeout=600):
        if path == "/api/tags":
            return {"models": [{"name": "some-other:7b", "model": "some-other:7b"}]}
        raise urllib.error.HTTPError(M.A.ollama + path, 404, "Not Found", {}, None)
    monkeypatch.setattr(M, "ollama", no_model)
    assert M.ollama_trouble() == "Ollama has no model called %s. In a terminal: ollama pull %s" % (M.A.model, M.A.model)
    code, out = req("POST", "/mantis/chat", {"text": "depth off", "manifest": MAN, "state": {}})
    assert code == 503 and out["error"] == "Ollama has no model called %s. In a terminal: ollama pull %s" % (M.A.model, M.A.model)
    monkeypatch.setattr(M, "ollama", lambda path, body=None, timeout=600: {"models": [{"name": M.A.model}]})
    assert M.ollama_trouble() is None
    def down(path, body=None, timeout=600):
        raise urllib.error.URLError(ConnectionRefusedError(61, "Connection refused"))
    monkeypatch.setattr(M, "ollama", down)
    assert M.ollama_trouble().startswith("Ollama is not answering at ")
    code, out = req("POST", "/mantis/chat", {"text": "depth off", "manifest": MAN, "state": {}})
    assert code == 503 and "Start the Ollama app, or in a terminal: ollama serve" in out["error"]


def test_a_call_written_as_text_is_read_as_a_call(M, monkeypatch):
    tc = lambda r: M.text_calls(r, MAN)
    assert tc("set_mirror{on:true}") == [{"name": "set_mirror", "args": {"on": True}}]
    assert tc("call:set_confidence{value:0.8}") == [{"name": "set_confidence", "args": {"value": 0.8}}]
    assert tc("set_depth(on: false)") == [{"name": "set_depth", "args": {"on": False}}]
    assert tc('<|tool_call>call:set_people_style{style:<|"|>body_mesh<|"|>}<tool_call|>') == [{"name": "set_people_style", "args": {"style": "body_mesh"}}]
    assert tc("set_depth{on:false}\nset_mirror{on:true}") == [{"name": "set_depth", "args": {"on": False}}, {"name": "set_mirror", "args": {"on": True}}]
    for words in ("hello", "Sure! set_mirror{on:true}", "set_mirror{on:true} for you", "not_an_action{on:true}", "set_mirror{true}", ""):
        assert tc(words) == [], words
    # in a turn: done, and no such words shown
    monkeypatch.setattr(M, "FAKE_LLM", False)
    monkeypatch.setattr(M, "ollama", lambda path, body=None, timeout=600: {"message": {"content": "set_mirror{on:true}"}, "eval_count": 5, "eval_duration": 10**8})
    code, out = req("POST", "/mantis/chat", {"text": "turn on mirroring", "manifest": MAN, "state": {}})
    assert code == 200 and out["reply"] == "" and [a["name"] for a in out["actions"]] == ["set_mirror"] and "as text" in out["timing"]["note"]
    # in the history: shown to the model as a call, never as the text it might copy
    h = M.history_messages([{"role": "user", "content": "mirror on"}, {"role": "assistant", "content": "set_mirror{on:true}"}], MAN)
    assert h[1]["content"] == "" and h[1]["tool_calls"][0]["function"] == {"name": "set_mirror", "arguments": {"on": True}}
