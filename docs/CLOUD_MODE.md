# Cloud inference mode: what moved, and the plan for the rest

## Where it stands (December 2026)

The first part is **Objects on the GPU server** (`mantis/cloud.js`, interfaces in `docs/DESIGN.md`). A switch in the
agent panel sends camera frames to the server's detector (YOLO26n on TensorRT) and feeds its boxes into the page's
own object pipeline in place of the tab's object model. Everything that reads objects then uses the server's: the
labels, the 3D view's things, the arm's targets, the Detections line and the agent's state.

The rule for what may move: **a model may run remotely when what reads its output tolerates the age of the answer**.
The age is the time to pack the frame, plus the network both ways, plus the server, plus the wait for the tab's next
frame. Through the Colab tunnel the round trip alone is about 170 ms from a US cloud container
(`results/colab_t4/detect_tunnel.json`) and about 370 ms from a home connection abroad.

| Part of the page | Who reads it, and how fast | Tolerates 200 to 500 ms? | Where it runs now |
|---|---|---|---|
| Head tracking (magic windows) | the view follows the head on every frame | no: the view would trail the head | tab |
| Body pose for the 3D view and the arm's stop zone | every frame; the stop zone must react at once | no | tab |
| Hands | every 3rd frame, for pointing and grabbing | no | tab |
| **Objects** | labels and boxes; the 3D view's things (mostly still); the agent, seconds apart | **yes**, with the age shown, held boxes moved on by their speed, and too-old boxes dropped | **server, when switched on** |
| Depth (3D room, people's distance) | the room changes slowly; people move | the room yes, people no | tab |
| Text reading (OCR) | already read in the background every 350 ms and cached | yes, by seconds | tab |
| "What do you see?" (vision model) | one answer a question | yes | server (already) |

What it measured in the headless test browser (`tests/e2e/a_page.js`, two runs: no WebGPU, so every model runs on the
CPU; the stand-in server on the same machine): the tab took 618 to 708 ms a frame with its own object model (the model
alone 423 to 472 ms) and 203 to 238 ms with the server's boxes. The network's part of each answer was 46 to 48 ms,
but that browser read each answer about 750 ms after it arrived, because its other models (pose, hands) hold its one
thread. So the boxes were 750 to 810 ms old when used, 2.2 to 2.9 answers a second were taken, and a third to two
fifths of the frames had none young enough. On a laptop with WebGPU the models wait on the GPU and the thread is
free. That case, and the saving on a real slow laptop, are still to be measured (step 1 below).

## Next steps, in order

1. **Measure the first part on real machines.** Run `tests/live/live_page.js` with cloud mode on against a Colab T4
   from (a) a US cloud container and (b) the owner's connection abroad. Use three tabs: a slow laptop without WebGPU, a
   laptop with WebGPU, and a phone. Record `Mantis.cloud.stats()` every second into `results/`. The figures to watch:
   `age_shown_ms` (median and 95th percentile), `network_ms`, `results_per_s`, `late`, `expired`, and the frame time
   with each source (`frame_ms_local`, `frame_ms_cloud`).
   **Is the motion estimate worth it?** In a short run with the overlay and the tab's own model both on, compare each
   frame's held and moved server boxes with the tab's own boxes for the same frame (IoU), with the estimate on and
   off, for still and for moving things.
2. **OCR on the server.** It is the most tolerant model on the page. The page already reads text in the background
   at most every 350 ms and keeps a cache of tiles and lines. Send the frame, or only the changed 32 px tiles, at 1 to
   2 a second. Run PP-OCRv5 detection and recognition on the GPU (ONNX Runtime with CUDA or TensorRT). Put the lines
   into the same cache. Measure: the background read time saved in the tab (`bgTextDet` + `bgRec`), the time until a
   line held up to the camera is first listed, and the lines read against the tab's own on the same frames.
3. **Depth for the room at 1 to 2 a second.** The 3D view already runs depth every 2nd or 3rd frame with a temporal
   memory, and the room map changes slowly. Return a small inverse-depth map from the server (256 x 192, 16-bit, about
   40 to 100 KB) stamped with its frame's time. The tab keeps people at their size distance between maps, as it does
   with depth off. Measure: the depth time saved a frame (`wDepth`), whether the floor plane stays stable (the page's
   own plane messages), and the depth map's age.
4. **Body pose: not every frame, but the heavy extra.** The light pose model must stay local for head tracking and the
   stop zone. The body mesh (HMR) needs WebGPU in the tab, so a machine without it could get the mesh from the server
   at 2 to 5 a second, with the local keypoints placing it on every frame. Measure: the distance between the local
   joints and the mesh's joints projected into the frame, by how fast the person moves.
5. **Read the answers in a worker.** In the headless test the tab read each answer about 750 ms after it arrived,
   because its own models hold its one thread. A worker that sends the frames and keeps the newest boxes would not
   wait on that thread; the page would take the boxes from it once a frame. This needs link.js to hand the worker
   the address and token. Measure: `tab_delay_ms` and `age_shown_ms` with and without.
6. **Choose per machine, by measurement.** Offer cloud mode for a model when its time in this tab is larger than
   what the network adds, and what reads it tolerates that age. The page already measures both. This is one sentence
   a newcomer can check.

## Transport: what would cut the age

The network sets the pace: the T4's server spends 9 ms of a 170 ms round trip (`results/colab_t4/detect_tunnel.json`).

| Change | Expected effect | Cost | How to measure |
|---|---|---|---|
| A GPU region near the user (a VM with a public address in the user's region, or a named tunnel with a nearby entry point instead of a quick tunnel) | the round trip from abroad should drop from about 370 ms toward the network path's own (tens of ms within a region; not measured here) | a provider other than Colab, or Colab's region luck | `network_ms` from the same tab to each; add `Timing-Allow-Origin` on the server so the browser also splits connection, TLS and waiting time |
| **WebRTC data channel**, unordered with no retransmits (or WebTransport datagrams) | a lost or slow frame no longer holds up the ones behind it (TCP head-of-line blocking); the age stays flat when the link is lossy | signalling through the existing server (offer and answer over HTTPS), `aiortc` or similar on the server, and UDP reaching the server: a Colab VM has no inbound UDP and a quick tunnel carries none, so this needs a VM with a public address or a TURN relay | the 95th percentile of `age_shown_ms` and the share of `late` answers on a lossy home link, against HTTPS on the same link |
| Send only changed frames (the page's 32 px tile test, already used by OCR) | fewer uploads when the scene is still: the held boxes stay valid | a slow movement under the threshold is missed until the next forced frame (send at least one a second) | uploads a minute and `age_shown_ms` with the camera still and moving |
| Smaller JPEGs (480 px at quality 0.6, roughly half of today's 31 KB; an estimate) | less upload time on a slow uplink; the same on a fast one | small things are found less often | the same labelled clips at 640 and 480 px: boxes found, and `network_ms` on a slow uplink |
| Hardware video encoding (WebCodecs H.264 or AV1, a few KB a frame between key frames), decoded on the GPU | several times less upload than a JPEG a frame (expected; not measured here) | the decoder keeps state: a lost frame needs a new key frame, so it suits a reliable channel or frequent key frames | upload bits a second and `age_shown_ms`, against JPEG at the same frame rate |
| More frames in flight (4 to 6) | more answers a second (measured from the US container: 16 with three, 20 with four, 28 with six), not younger ones | more upload | `results_per_s` and `age_shown_ms` with 3 and with 6 in flight |

## Limits

* Frames go to the server and cross Cloudflare when it is reached through the Colab tunnel. The tag on the video says
  when objects come from the server.
* The server's detector knows 80 everyday kinds and the tab's own model 153; each list has kinds the other lacks (the
  server knows a suitcase, the tab a mug). Colours and other words in a named thing are not checked ("red ball" is any
  ball).
* In cloud mode the tab's object model stays loaded, so it can take over at once. Its download is not saved.
