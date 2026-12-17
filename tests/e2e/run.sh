#!/usr/bin/env bash
# Run the page's browser checks: the real page (a_page.js), the agent's cursor, input and ledger on a stand-in page
# (b_agent.js), then both together on the real page (b_page.js). Each script starts and stops its own servers; the
# model is a keyword stand-in and the detector returns one fixed box, so no GPU is needed.
# Needs: node with Playwright and Chromium, python3, g++, and a checkout of Fast Eyes beside this repository
# (../fast-eyes), because the page loads its models and modules from /fast-eyes/ on the same origin.
# Usage: tests/e2e/run.sh            Environment: A_SHOTS=none skips the screenshots a_page.js writes to docs/img.
set -uo pipefail
cd "$(dirname "$0")/../.."
[ -d ../fast-eyes ] || { echo "Fast Eyes is not checked out at ../fast-eyes: git clone https://github.com/grassyhilltop/fast-eyes ../fast-eyes"; exit 2; }
[ -x guard/mantis_guard ] || g++ -O2 -std=c++17 -o guard/mantis_guard guard/mantis_guard.cpp || exit 2
fail=0
for t in a_page b_agent b_page; do
  echo "== tests/e2e/$t.js"
  node "tests/e2e/$t.js" | grep -vE '^PASS' ; rc=${PIPESTATUS[0]}
  [ "$rc" -eq 0 ] || { echo "== $t.js failed (exit $rc)"; fail=1; }
done
exit $fail
