"""Milliseconds per frame for an Ultralytics YOLO model on this GPU: PyTorch FP32, PyTorch FP16, TensorRT FP16.

Usage: python3 bench_yolo.py <model.pt> <out.json> [frames=200]
Times the whole predict call on one 640 px image held in memory (pre-process + inference + post-process), after a
warm-up, and also reports the inference stage alone as Ultralytics measures it. Records how long the TensorRT build took.
"""
import json, statistics, sys, time

name, out, n = sys.argv[1], sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 200
import numpy as np, torch
from ultralytics import YOLO
import ultralytics

rng = np.random.default_rng(0)
img = (rng.random((384, 640, 3)) * 255).astype("uint8")
try:                                                   # a real picture when it can be fetched
    import cv2, urllib.request
    raw = urllib.request.urlopen("https://ultralytics.com/images/bus.jpg", timeout=30).read()
    img = cv2.resize(cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR), (640, 853))
except Exception:
    pass
res = {"model": name, "ultralytics": ultralytics.__version__, "torch": torch.__version__, "gpu": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None,
       "image": list(img.shape), "frames": n, "backends": {}}


def bench(model, label, **kw):
    for _ in range(15):
        model.predict(img, imgsz=640, verbose=False, **kw)
    whole, infer = [], []
    for _ in range(n):
        t0 = time.perf_counter()
        r = model.predict(img, imgsz=640, verbose=False, **kw)[0]
        whole.append((time.perf_counter() - t0) * 1000)
        infer.append(r.speed["inference"])
    res["backends"][label] = {"median_ms": round(statistics.median(whole), 2), "p90_ms": round(sorted(whole)[int(n * 0.9)], 2),
                              "inference_ms": round(statistics.median(infer), 2), "fps": round(1000 / statistics.median(whole), 1), "detections": len(r.boxes)}
    print(label, res["backends"][label], flush=True)


m = YOLO(name)
bench(m, "pytorch-fp32", device=0)
bench(m, "pytorch-fp16", device=0, half=True)
t0 = time.time()
try:
    try:
        engine = m.export(format="engine", quantize=16, imgsz=640, verbose=False)
    except (TypeError, SyntaxError, ValueError):
        engine = m.export(format="engine", half=True, imgsz=640, verbose=False)
    res["tensorrt_build_s"] = round(time.time() - t0, 1)
    import tensorrt
    res["tensorrt"] = tensorrt.__version__
    bench(YOLO(engine), "tensorrt-fp16", device=0)
except Exception as e:
    res["tensorrt_error"] = type(e).__name__ + ": " + str(e)[:300]
    print("tensorrt failed:", res["tensorrt_error"], flush=True)
json.dump(res, open(out, "w"), indent=1)
