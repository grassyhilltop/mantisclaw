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
    return g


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
