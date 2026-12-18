#!/usr/bin/env bash
# Runs once when the Codespace's container is created, and in a Codespaces prebuild, so its result is ready before
# anyone opens the Codespace: python3 with its standard library (the stand-in page and the probes need it) and the
# Claude Code command line (to drive this Codespace from the Claude app with `claude remote-control`).
# NemoClaw itself is installed by tools/sandbox_up.sh on first use: its onboarding needs the GPU server's address.
set -uo pipefail
python3 -c "import json, urllib.request" > /dev/null 2>&1 || { sudo apt-get update -qq && sudo apt-get install -y -qq python3 > /dev/null; }
command -v claude > /dev/null || npm install -g @anthropic-ai/claude-code > /dev/null 2>&1 || echo "Claude Code was not installed (npm failed); install it later with: npm install -g @anthropic-ai/claude-code"
echo "on_create: python3 $(python3 --version 2>&1 | cut -d' ' -f2), claude $(command -v claude > /dev/null && echo installed || echo missing)"
