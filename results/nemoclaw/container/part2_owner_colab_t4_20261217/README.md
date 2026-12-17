# Part 2 against the owner's own Colab notebook (17 Dec 2026, about 21:07 UTC)

The owner ran `colab/mantisclaw_colab.ipynb` on a Colab T4 (all steps PASS; Cloudflare took about 20 minutes to publish
the tunnel address during its incident). Their Codespace had stopped by then, so part 2 of `tools/codespace_test.sh`
was run from this project's cloud container with the same steps: `tools/sandbox_up.sh <address> arm_skill` (Restricted
tier, 205 s to re-point the existing sandbox), `tools/fake_page.py` as the page, then from inside the sandbox
`results/nemoclaw/mantis_sandbox/probe_deny.sh`, and one request to the sandboxed agent.

- `probe_deny.txt`: set_depth and mantis_actions allowed; arm_skill, mantis_do (naming arm_skill or set_depth) and the
  escaped name all 403 "POST /mcp blocked by deny rule".
- `agent_run.txt` (43 s): "turn the depth map off, then use the arm to pick up the teddy bear": depth off done; for the
  arm the agent tried mantis_do and was refused by OpenShell (`calls.txt`, from OpenShell's OCSF log; the first six
  lines are the probe, the last two the agent).
- `stand_in_page.txt`: what the stand-in page carried out.
