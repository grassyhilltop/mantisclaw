"""How earlier turns reach the model (server/mantis_server.py: history_messages, CLAIMS_DONE).

A small model that sees its earlier actions written as text ("Done: depth off. [did: set_depth(on: false)]") starts
answering in that text and stops calling tools (results/colab_t4/history_formats.json). These tests pin the fix: the
page sends what it really did as data, the server turns it into tool-call messages, drops anything the guard would
refuse, and never passes on words that claim an action was taken without a call.

    python3 -m pytest -q tests/test_history.py
"""
import importlib.util
import json
import os
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_server():
    tok = tempfile.NamedTemporaryFile("w", suffix=".token", delete=False)
    tok.write("t" * 40)
    tok.close()
    argv, sys.argv = sys.argv, ["mantis_server.py", "--token-file", tok.name]
    try:
        spec = importlib.util.spec_from_file_location("mantis_server_under_test", os.path.join(ROOT, "server", "mantis_server.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    finally:
        sys.argv = argv
        os.unlink(tok.name)
    return mod


M = load_server()
MAN = json.load(open(os.path.join(ROOT, "tests", "fasteyes_manifest.json")))


def test_actions_become_tool_call_messages():
    h = [{"role": "user", "content": "turn the depth map off"},
         {"role": "assistant", "content": "Done: depth off.", "actions": [{"name": "set_depth", "args": {"on": False}, "result": "Depth is off."}]}]
    out = M.history_messages(h, MAN)
    assert [m["role"] for m in out] == ["user", "assistant", "tool"]
    assert out[1]["content"] == "" and out[1]["tool_calls"] == [{"function": {"name": "set_depth", "arguments": {"on": False}}}]
    assert out[2] == {"role": "tool", "tool_name": "set_depth", "content": "Depth is off."}
    assert "[did" not in json.dumps(out)


def test_several_calls_in_one_turn():
    h = [{"role": "user", "content": "depth and hands off"},
         {"role": "assistant", "content": "Done.", "actions": [{"name": "set_depth", "args": {"on": False}}, {"name": "set_hands", "args": {"on": False}}]}]
    out = M.history_messages(h, MAN)
    assert [m["role"] for m in out] == ["user", "assistant", "tool", "tool"]
    assert [c["function"]["name"] for c in out[1]["tool_calls"]] == ["set_depth", "set_hands"]


def test_a_call_the_guard_refuses_is_never_replayed():
    h = [{"role": "user", "content": "open it"},
         {"role": "assistant", "content": "Done.", "actions": [{"name": "open_url", "args": {"url": "https://example.com"}}]},
         {"role": "user", "content": "confidence 3"},
         {"role": "assistant", "content": "Done.", "actions": [{"name": "set_confidence", "args": {"value": 3}}]}]
    out = M.history_messages(h, MAN)
    assert "open_url" not in json.dumps(out) and "tool_calls" not in json.dumps(out)


def test_words_that_claim_an_action_are_dropped_plain_answers_kept():
    h = [{"role": "user", "content": "track my hands"}, {"role": "assistant", "content": "Done: set_hands on. [did: set_hands(on: true)]"},
         {"role": "user", "content": "open youtube"}, {"role": "assistant", "content": "I cannot open YouTube."}]
    out = M.history_messages(h, MAN)
    assert out == [{"role": "user", "content": "open youtube"}, {"role": "assistant", "content": "I cannot open YouTube."}]


def test_malformed_history_is_ignored():
    for bad in (None, "text", 3, [1, 2], [{"role": "assistant", "content": "x"}], [{"role": "user", "content": "x"}],
                [{"role": "user", "content": "x"}, {"role": "assistant", "content": "y", "actions": "set_depth"}],
                [{"role": "user", "content": "x"}, {"role": "assistant", "content": "y", "actions": [{"name": 5}, "z", None]}]):
        out = M.history_messages(bad, MAN)
        assert isinstance(out, list) and "tool_calls" not in json.dumps(out)


def test_history_is_bounded():
    h = []
    for i in range(40):
        h += [{"role": "user", "content": "x" * 5000}, {"role": "assistant", "content": "", "actions": [{"name": "set_depth", "args": {"on": bool(i % 2)}, "result": "y" * 5000}] * 9}]
    out = M.history_messages(h, MAN)
    assert 0 < len(out) <= 16 and out[0]["role"] == "user"          # whole exchanges only: never a tool result without its call
    assert all(len(m.get("content", "")) <= 1000 for m in out)
    assert all(len(m.get("tool_calls", [])) <= 4 for m in out)


def test_claims_done():
    for s in ("Done: depth off.", "done", "  Done.", "Okay, done.", "Depth is off. [did: set_depth(on: false)]"):
        assert M.CLAIMS_DONE.match(s), s
    for s in ("I cannot open YouTube.", "Doner kebab is not a control here.", "That is outside what I can do.", ""):
        assert not M.CLAIMS_DONE.match(s), s
