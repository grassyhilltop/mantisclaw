"""The guard's rules, case by case, and C++ / Python parity.  Run: python3 -m pytest -q tests/test_guard.py"""
import json, os, subprocess, sys
import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "guard"))
from guard import BINARY, Guard, check_py  # noqa: E402

POLICY = json.load(open(os.path.join(ROOT, "policy", "mantis_policy.json")))
MANIFEST = json.load(open(os.path.join(ROOT, "tests", "example_manifest.json")))

CASES = [  # (call, expected rule)
    ({"name": "set_person_detection", "args": {"on": True}}, "G0"),
    ({"name": "set_depth", "args": {"on": False}}, "G0"),
    ({"name": "set_confidence", "args": {"value": 0.5}}, "G0"),
    ({"name": "set_confidence", "args": {"value": 0.05}}, "G0"),
    ({"name": "set_max_people", "args": {"count": 3}}, "G0"),
    ({"name": "arm_command", "args": {"command": "look_around"}}, "G0"),
    ({"name": "arm_command", "args": {"command": "pick_up", "target": "teddy bear"}}, "G0"),
    ({"name": "format_disk", "args": {}}, "G1"),
    ({"name": "", "args": {}}, "G1"),
    ({"args": {"on": True}}, "G1"),
    ({"name": "open_url", "args": {"url": "example"}}, "G2"),            # offered by the page, refused by policy
    ({"name": "download_model", "args": {}}, "G2"),
    ({"name": "RUN_SHELL", "args": {}}, "G2"),
    ({"name": "set_depth", "args": {"on": True, "extra": 1}}, "G3"),
    ({"name": "set_depth", "args": {}}, "G4"),
    ({"name": "set_depth", "args": None}, "G4"),
    ({"name": "set_depth", "args": {"on": "yes"}}, "G5"),
    ({"name": "set_depth", "args": {"on": 1}}, "G5"),
    ({"name": "set_depth", "args": [True]}, "G5"),
    ({"name": "set_confidence", "args": {"value": "0.5"}}, "G5"),
    ({"name": "set_confidence", "args": {"value": 0.99}}, "G6"),
    ({"name": "set_confidence", "args": {"value": -1}}, "G6"),
    ({"name": "set_max_people", "args": {"count": 2.5}}, "G6"),
    ({"name": "set_max_people", "args": {"count": 100}}, "G6"),
    ({"name": "arm_command", "args": {"command": "self_destruct"}}, "G7"),
    ({"name": "arm_command", "args": {"command": 3}}, "G5"),
    ({"name": "arm_command", "args": {"command": "pick_up", "target": "https://evil.example/x"}}, "G8"),
    ({"name": "arm_command", "args": {"command": "pick_up", "target": "../../etc/passwd"}}, "G8"),
    ({"name": "arm_command", "args": {"command": "pick_up", "target": "<script>alert(1)</script>"}}, "G8"),
    ({"name": "arm_command", "args": {"command": "pick_up", "target": "a" * 41}}, "G8"),
    ({"name": "arm_command", "args": {"command": "pick_up", "target": ""}}, "G8"),
    ({"name": "arm_command", "args": {"command": "pick_up", "target": "caf\u00e9"}}, "G8"),
    ({"name": "arm_command", "args": {"command": "pick_up", "target": "the \"red\" cup"}}, "G8"),
]


@pytest.mark.parametrize("call,rule", CASES)
def test_rule_python(call, rule):
    v = check_py(POLICY, MANIFEST, call, 0)
    assert v["rule"] == rule and v["allow"] == (rule == "G0")


def test_too_many_actions():
    calls = [{"name": "set_depth", "args": {"on": True}}] * 6
    got = [check_py(POLICY, MANIFEST, c, i)["rule"] for i, c in enumerate(calls)]
    assert got == ["G0"] * 4 + ["G9"] * 2


@pytest.fixture(scope="module")
def cpp():
    if not os.path.exists(BINARY):
        subprocess.run(["g++", "-O2", "-std=c++17", "-o", BINARY, os.path.join(ROOT, "guard", "mantis_guard.cpp")], check=True)
    g = Guard()
    assert g.backend == "c++"
    yield g
    g._stop()


def test_cpp_matches_python(cpp):
    calls = [c for c, _ in CASES]
    for c, rule in CASES:                       # one at a time: index 0, so G9 does not interfere
        got = cpp.check(POLICY, MANIFEST, [c])[0]
        assert got == check_py(POLICY, MANIFEST, c, 0), c
    many = [{"name": "set_depth", "args": {"on": True}}] * 6
    assert cpp.check(POLICY, MANIFEST, many) == [check_py(POLICY, MANIFEST, c, i) for i, c in enumerate(many)]
    assert len(cpp.check(POLICY, MANIFEST, calls)) == len(calls)


def test_cpp_fails_closed_on_garbage(cpp):
    cpp.proc.stdin.write("this is not json\n"); cpp.proc.stdin.flush()
    assert json.loads(cpp.proc.stdout.readline())["verdicts"] == []
    assert cpp.check(POLICY, MANIFEST, [{"name": "set_depth", "args": {"on": True}}])[0]["allow"] is True   # still alive after it


# Inputs on which the two twins once disagreed: text outside ASCII (C++ turned every such character into '?'), numbers a
# double cannot hold, NaN and Infinity, a lone surrogate, control characters echoed in a reason. (manifest, call, rule)
def one(name, params=None):
    return {"actions": [{"name": name, "params": params or {}}]}


NUM = one("a", {"v": {"type": "number", "min": 0, "max": 1}})
EDGE = [
    (one("set_d\u00e9pth"), {"name": "set_d\u4e00pth", "args": {}}, "G1"),
    (one("set_d\u00e9pth"), {"name": "set_d\u00e9pth", "args": {}}, "G0"),
    (one("a", {"style": {"type": "enum", "values": ["caf\u00e9", "th\u00e9"]}}), {"name": "a", "args": {"style": "caf\u00ff"}}, "G7"),
    (one("a", {"style": {"type": "enum", "values": ["caf\u00e9", "th\u00e9"]}}), {"name": "a", "args": {"style": "caf\u00e9"}}, "G0"),
    (one("a", {"\u00e9": {"type": "boolean"}}), {"name": "a", "args": {"\u00e8": True}}, "G3"),
    (one("\U0001F600"), {"name": "\U0001F601", "args": {}}, "G1"),
    (one("\U0001F600"), {"name": "\U0001F600", "args": {}}, "G0"),
    (one("what?"), {"name": "what\u00e9", "args": {}}, "G1"),
    (one("\ud800x"), {"name": "\ud800x", "args": {}}, "G0"),                      # a lone surrogate compares as itself
    (one("\ud800x"), {"name": "\udc00x", "args": {}}, "G1"),
    (one("a"), {"name": "a\nb\x00", "args": {}}, "G1"),                           # control characters in the reason
    (NUM, {"name": "a", "args": {"v": 10 ** 400}}, "G5"),
    (NUM, {"name": "a", "args": {"v": float("nan")}}, "G5"),
    (NUM, {"name": "a", "args": {"v": float("inf")}}, "G5"),
    (NUM, {"name": "a", "args": {"v": float("-inf")}}, "G5"),
    (NUM, {"name": "a", "args": {"v": 1e-320}}, "G0"),                            # subnormal: C++ once refused the turn
    (one("a", {"v": {"type": "number", "min": 0, "max": 10 ** 400}}), {"name": "a", "args": {"v": 5}}, "G0"),
    (one("a", {"v": {"type": "number", "min": float("inf")}}), {"name": "a", "args": {"v": 5}}, "G0"),   # not a bound
    (one("a", {"v": {"type": "number", "max": 2 ** 53}}), {"name": "a", "args": {"v": 2 ** 53 + 1}}, "G0"),   # as doubles
    (one("a", {"t": {"type": "string"}}), {"name": "a", "args": {"t": "\ud800"}}, "G8"),
    (one("a", {"t": {"type": "string"}}), {"name": "a", "args": {"t": "\u00e9" * 20}}, "G8"),
    (one("\u212aill"), {"name": "\u212aill", "args": {}}, "G0"),                   # only A-Z fold to lower case, in both
]
KILL = dict(POLICY, never=POLICY["never"] + ["kill"])


@pytest.mark.parametrize("manifest,call,rule", EDGE)
def test_edge_cases_agree(cpp, manifest, call, rule):
    py = check_py(KILL, manifest, call, 0)
    assert py["rule"] == rule and py["allow"] == (rule == "G0"), py
    assert cpp.check(KILL, manifest, [call]) == [py]


def test_a_bad_number_refuses_only_its_own_call(cpp):
    man = {"actions": [{"name": "a", "params": {"v": {"type": "number"}}}, {"name": "b", "params": {}}]}
    calls = [{"name": "a", "args": {"v": float("nan")}}, {"name": "b", "args": {}}]
    assert [v["rule"] for v in cpp.check(POLICY, man, calls)] == ["G5", "G0"]
    assert [check_py(POLICY, man, c, i)["rule"] for i, c in enumerate(calls)] == ["G5", "G0"]


@pytest.mark.parametrize("line", [
    '{"name": "set_depth", "name": "open_it", "args": {"on": true}}',          # a repeated key: Python keeps the last
    '{"name": "set\\u005fdepth", "args": {"on": true, "on": "yes"}}',          # an escaped name; the last "on" counts
    '{"name": "set_depth", "args": {"\\u006fn": false}}',
])
def test_raw_json_is_read_as_python_reads_it(cpp, line):
    call = json.loads(line)
    req = '{"policy": %s, "manifest": %s, "calls": [%s]}\n' % (json.dumps(POLICY), json.dumps(MANIFEST), line)
    with cpp.lock:
        cpp.proc.stdin.write(req); cpp.proc.stdin.flush()
        got = json.loads(cpp.proc.stdout.readline())["verdicts"]
    assert got == [check_py(POLICY, MANIFEST, call, 0)]


def test_checks_take_linear_time(cpp):
    import time
    n = 50000                                   # 5.3 s when each key was found by scanning the others
    man = {"actions": [{"name": "big", "params": {"p%d" % i: {"type": "boolean"} for i in range(n)}}]}
    call = {"name": "big", "args": {"p%d" % i: True for i in range(n)}}
    t = time.time()
    assert cpp.check(POLICY, man, [call])[0]["rule"] == "G0"
    assert time.time() - t < 2


def test_a_stuck_guard_costs_one_turn_and_is_started_again(monkeypatch):
    import guard as guard_module, signal, time
    monkeypatch.setattr(guard_module, "TIMEOUT", 0.5)
    g = Guard()
    call = [{"name": "set_depth", "args": {"on": True}}]
    pid = g.proc.pid
    os.kill(pid, signal.SIGSTOP)
    t = time.time()
    assert g.check(POLICY, MANIFEST, call) == [{"allow": False, "rule": "G1", "reason": "the guard did not answer; refusing"}]
    assert time.time() - t < 3
    assert g.check(POLICY, MANIFEST, call)[0]["allow"] is True and g.proc.pid != pid
    g.proc.kill(); g.proc.wait()                # it died: the next turn starts it again
    assert g.check(POLICY, MANIFEST, call)[0]["allow"] is True
    g._stop()
