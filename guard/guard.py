"""The MantisClaw action guard, from Python.

`Guard.check(policy, manifest, calls)` returns one verdict per proposed call: {"allow", "rule", "reason"}.
It uses the compiled C++ guard (guard/mantis_guard, built from mantis_guard.cpp) when it is there, and otherwise the
same rules written below in Python. tests/test_guard.py checks that the two agree case by case. If the C++ process
ever answers badly, every call in that turn is refused (fail closed).
"""
from __future__ import annotations

import json
import math
import os
import subprocess
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
BINARY = os.path.join(HERE, "mantis_guard")
SAFE = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -_")


def _is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def check_py(policy: dict, manifest: dict, call: dict, index: int) -> dict:
    """The rules of mantis_guard.cpp, in the same order, with the same wording."""
    def no(rule, reason):
        return {"allow": False, "rule": rule, "reason": reason}

    mx = policy.get("max_actions_per_turn")
    max_actions = int(mx) if _is_num(mx) and mx >= 0 else 4
    if index >= max_actions:
        return no("G9", f"more than {max_actions} actions in one turn")
    name = call.get("name") if isinstance(call, dict) else None
    if not isinstance(name, str) or not name:
        return no("G1", "the call has no action name")
    never = policy.get("never")
    if isinstance(never, list):
        for w in never:
            if isinstance(w, str) and w and w.lower() in name.lower():
                return no("G2", f"actions named like '{w}' are never allowed")
    action = None
    for a in manifest.get("actions") or []:
        if isinstance(a, dict) and a.get("name") == name:
            action = a
            break
    if action is None:
        return no("G1", f"'{name}' is not an action this page offers")
    params = action.get("params")
    if not isinstance(params, dict):
        params = {}
    args = call.get("args")
    if args is None:
        args = {}
    if not isinstance(args, dict):
        return no("G5", "the arguments are not an object")
    for k in args:
        if k not in params:
            return no("G3", f"'{name}' has no argument '{k}'")
    mt = policy.get("max_text_length")
    max_text = int(mt) if _is_num(mt) and mt > 0 else 40
    for pname, spec in params.items():
        spec = spec if isinstance(spec, dict) else {}
        v = args.get(pname)
        if v is None:
            if spec.get("optional") is True:
                continue
            return no("G4", f"'{name}' needs the argument '{pname}'")
        t = spec.get("type")
        if t == "boolean":
            if not isinstance(v, bool):
                return no("G5", f"'{pname}' must be true or false")
        elif t == "number":
            if not _is_num(v):
                return no("G5", f"'{pname}' must be a number")
            lo, hi = spec.get("min"), spec.get("max")
            if (_is_num(lo) and v < lo) or (_is_num(hi) and v > hi):
                return no("G6", f"'{pname}' is outside the range the page allows")
            if spec.get("integer") is True and math.floor(v) != v:
                return no("G6", f"'{pname}' must be a whole number")
        elif t == "enum":
            if not isinstance(v, str):
                return no("G5", f"'{pname}' must be one of the listed words")
            values = spec.get("values")
            if not (isinstance(values, list) and v in [x for x in values if isinstance(x, str)]):
                return no("G7", f"'{pname}' is not one of the values the page lists")
        elif t == "string":
            if not isinstance(v, str):
                return no("G5", f"'{pname}' must be text")
            if not v or len(v.encode()) > max_text or any(c not in SAFE for c in v):
                return no("G8", f"'{pname}' must be short plain words (no links, paths or symbols)")
        else:
            return no("G5", f"'{pname}' has a type the guard does not know")
    return {"allow": True, "rule": "G0", "reason": "allowed"}


class Guard:
    def __init__(self, binary: str | None = BINARY):
        self.lock = threading.Lock()
        self.proc = None
        self.backend = "python"
        if binary and os.path.exists(binary) and os.access(binary, os.X_OK):
            self.proc = subprocess.Popen([binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
            self.backend = "c++"

    def check(self, policy: dict, manifest: dict, calls: list) -> list:
        calls = list(calls or [])
        if self.proc is None:
            return [check_py(policy, manifest, c, i) for i, c in enumerate(calls)]
        refuse = [{"allow": False, "rule": "G1", "reason": "the guard did not answer; refusing"} for _ in calls]
        try:
            with self.lock:
                self.proc.stdin.write(json.dumps({"policy": policy, "manifest": manifest, "calls": calls}) + "\n")
                self.proc.stdin.flush()
                out = json.loads(self.proc.stdout.readline())
            v = out.get("verdicts")
            return v if isinstance(v, list) and len(v) == len(calls) else refuse
        except Exception:
            return refuse
