"""The MantisClaw action guard, from Python.

`Guard.check(policy, manifest, calls)` returns one verdict per proposed call: {"allow", "rule", "reason"}.
It uses the compiled C++ guard (guard/mantis_guard, built from mantis_guard.cpp) when it is there, and otherwise the
same rules written below in Python. tests/test_guard.py checks that the two agree case by case. If the C++ process
ever answers badly, or not within TIMEOUT seconds, every call in that turn is refused (fail closed) and the process is
started again for the next turn.
"""
from __future__ import annotations

import json
import math
import os
import string
import subprocess
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
BINARY = os.path.join(HERE, "mantis_guard")
SAFE = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -_")
TIMEOUT = 5.0                    # seconds for one answer from the C++ guard; a normal turn takes well under a millisecond
_LOWER = str.maketrans(string.ascii_uppercase, string.ascii_lowercase)   # A-Z only, as C++ tolower() in the C locale


def _num(v):
    """A number as the C++ guard and the page hold it, a double; None if it is not a finite one (also an integer too
    large for a double, which C++ reads as infinite)."""
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    try:
        f = float(v)
    except OverflowError:
        return None
    return f if math.isfinite(f) else None


def check_py(policy: dict, manifest: dict, call: dict, index: int) -> dict:
    """The rules of mantis_guard.cpp, in the same order, with the same wording. Never raises."""
    def no(rule, reason):
        return {"allow": False, "rule": rule, "reason": reason}

    mx = _num(policy.get("max_actions_per_turn"))
    max_actions = int(mx) if mx is not None and mx >= 0 else 4
    if index >= max_actions:
        return no("G9", f"more than {max_actions} actions in one turn")
    name = call.get("name") if isinstance(call, dict) else None
    if not isinstance(name, str) or not name:
        return no("G1", "the call has no action name")
    never = policy.get("never")
    if isinstance(never, list):
        for w in never:
            if isinstance(w, str) and w and w.translate(_LOWER) in name.translate(_LOWER):
                return no("G2", f"actions named like '{w}' are never allowed")
    action = None
    for a in (manifest.get("actions") if isinstance(manifest, dict) else None) or []:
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
    mt = _num(policy.get("max_text_length"))
    max_text = int(mt) if mt is not None and mt > 0 else 40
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
            v = _num(v)
            if v is None:
                return no("G5", f"'{pname}' must be a number")
            lo, hi = _num(spec.get("min")), _num(spec.get("max"))
            if (lo is not None and v < lo) or (hi is not None and v > hi):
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
            if not v or any(c not in SAFE for c in v) or len(v) > max_text:     # all ASCII, so len() is the bytes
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
            self.binary = binary
            self.proc = self._start()
            self.backend = "c++"

    def _start(self):
        return subprocess.Popen([self.binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1,
                                encoding="utf-8")

    def _stop(self):
        proc, self.proc = self.proc, None
        if proc is not None:
            for step in (proc.kill, lambda: proc.wait(timeout=2), proc.stdin.close, proc.stdout.close):
                try:
                    step()
                except Exception:                                            # a broken pipe, or already gone
                    pass

    def check(self, policy: dict, manifest: dict, calls: list) -> list:
        calls = list(calls or [])
        if self.backend == "python":
            return [check_py(policy, manifest, c, i) for i, c in enumerate(calls)]
        refuse = [{"allow": False, "rule": "G1", "reason": "the guard did not answer; refusing"} for _ in calls]
        with self.lock:
            try:
                if self.proc is None or self.proc.poll() is not None:      # it died, or was stopped for being too slow
                    self._stop()
                    self.proc = self._start()
                kill = threading.Timer(TIMEOUT, self.proc.kill)             # a stuck guard costs one turn, not every turn
                kill.start()
                try:
                    self.proc.stdin.write(json.dumps({"policy": policy, "manifest": manifest, "calls": calls}) + "\n")
                    self.proc.stdin.flush()
                    out = json.loads(self.proc.stdout.readline())
                finally:
                    kill.cancel()
            except Exception:
                self._stop()                                                 # started again at the next check
                return refuse
        v = out.get("verdicts") if isinstance(out, dict) else None
        return v if isinstance(v, list) and len(v) == len(calls) else refuse
