# Running MantisClaw on Colab from the command line

The notebook (`colab/mantisclaw_colab.ipynb`) is for people: open it, *Run all*, click the link. This page is for
running the same server, or the benchmarks, from a terminal with Google's Colab CLI, the way the numbers in this
repository were measured. The scripts named here reference it.

## Rules

* **Paid runtime.** Colab's [FAQ](https://research.google.com/colaboratory/faq.html) lists "bypassing the notebook UI
  to interact primarily via a web UI" and "remote control" among things not allowed on free-of-charge runtimes;
  a paid plan or a positive compute-unit balance lifts that. Using MantisClaw's page is exactly that kind of use.
* **Every VM releases itself.** A hard cap (`CAP_MIN`, from the first cell) and an idle release (`IDLE_MIN` after the
  last request with the token) are armed on the VM, so nothing keeps running if the terminal or the session that
  started it goes away. Stop a VM yourself by its session name when you are done; never stop all sessions.
* **Detached jobs.** `colab/launch.sh` starts `colab/vm_job.sh` on the VM in its own session and returns; the job
  writes its stages to `/content/out/status.log`.
* **Keep in contact through Colab's API.** Colab reclaims a VM about 20 minutes after the last contact through its own
  API; traffic through the tunnel does not count. `nemoclaw/colab/serve_sync.sh` makes that contact every few
  minutes and brings `/content/out` back, so results survive the VM.
* **Never print the token.** Scripts write it to files with mode 600, redact it from logs, and pass it in the
  environment; the page link carries it only in the `#fragment`.

## Commands

```bash
# a T4 for the server, with a 100-minute cap and a 20-minute idle release
CAP_MIN=100 IDLE_MIN=20 MODEL=nemotron-3.5-bolt:e2b colab/launch.sh state.json mc1 runs/mc1 "T4"
setsid nohup bash nemoclaw/colab/serve_sync.sh state.json mc1 runs/mc1/sync 180 > /dev/null 2>&1 &

# the benchmarks instead (language models on Ollama and llama.cpp, YOLO on PyTorch and TensorRT)
ROUNDS=4 BENCH=1 BENCH_MODELS='nemotron-3.5-bolt:e2b nemotron-3.5-bolt:e4b' colab/launch.sh state.json mcb runs/mcb "A100 L4"

colab --config state.json stop -s mc1        # when done, by name
colab usage                                   # balance; "Active assignments: 0" when nothing is left running
```

## What we learned (16 and 17 December 2026)

* Rates seen: T4 about 1.3 compute units an hour, L4 about 2.7. One T4 at a time per account ("precondition failed"
  for a second one).
* Every A100 request over two days was refused for lack of capacity (HTTP 503); the L4 came through three times.
* An L4 was reclaimed mid-task when nothing contacted it through the API for about 20 minutes, with its logs; that is
  why `serve_sync.sh` exists.
* The first model load on a fresh GPU is mostly the driver compiling CUDA kernels (about 150 s on a T4). The notebook
  downloads a prebuilt kernel cache when the GPU and driver match (`colab/make_prebuilt.sh`, the `artifacts` branch).
* A Colab VM cannot host an OpenShell sandbox: no unprivileged namespaces and no Landlock
  (`results/nemoclaw/colab_probe/`). Run the sandbox elsewhere and point it at the VM's server.
