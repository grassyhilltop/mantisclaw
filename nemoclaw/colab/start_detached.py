# Start one job script detached on the Colab VM (docs/COLAB.md rule 2): the job logs to /content/out and finishes on
# its own, so a disconnect here loses nothing. Run with: colab exec -s <session> -f start_detached.py
# The job path and its environment come from /content/job.env (KEY=VALUE lines; JOB=<script path> is required).
import os, subprocess
env = dict(os.environ)
for line in open('/content/job.env'):
    line = line.strip()
    if line and not line.startswith('#') and '=' in line:
        k, v = line.split('=', 1); env[k] = v
os.makedirs('/content/out', exist_ok=True)
log = open('/content/out/job.stdout.log', 'ab')
p = subprocess.Popen(['bash', env['JOB']], env=env, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
print('started', env['JOB'], 'pid', p.pid)
