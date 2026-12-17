#!/usr/bin/env python3
"""Local test server for MantisClaw: one port, the two sites side by side, as GitHub Pages serves them.

    python3 tools/dev_server.py                      # http://127.0.0.1:8800/mantisclaw/
    python3 tools/dev_server.py --port 8801 --fast-eyes ../fast-eyes

  /mantisclaw/...  this repository
  /fast-eyes/...   a checkout of Fast Eyes (default: ../fast-eyes beside this repository)

The MantisClaw page loads every model, mesh and module from /fast-eyes/ on the same origin, so both must be served
together. Standard library only. It listens on 127.0.0.1 unless told otherwise, sends no-store so an edited file is
always the one loaded, and answers byte ranges so the recordings can seek.
"""
from __future__ import annotations

import argparse
import mimetypes
import os
import posixpath
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
ap.add_argument("--port", type=int, default=8800)
ap.add_argument("--host", default="127.0.0.1")
ap.add_argument("--mantisclaw", default=ROOT, help="folder served at /mantisclaw/")
ap.add_argument("--fast-eyes", default=os.path.join(os.path.dirname(ROOT), "fast-eyes"), help="folder served at /fast-eyes/")
ap.add_argument("--quiet", action="store_true", help="do not print a line per request")

TYPES = {".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wasm": "application/wasm",
         ".onnx": "application/octet-stream", ".task": "application/octet-stream", ".splat": "application/octet-stream",
         ".stl": "model/stl", ".urdf": "application/xml", ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
         ".md": "text/markdown; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".ipynb": "application/json"}
HIDDEN = (".git", "__pycache__", ".pytest_cache")
# The page's "This computer" steps write the server's token to mantis_token in the checkout (and the server keeps a
# time stamp beside it): never served, wherever they lie.
PRIVATE = ("mantis_token", "mantis_last_request")


def resolve(mounts: dict, url_path: str):
    """The file for a URL path, or None. Never leaves the mounted folder."""
    path = posixpath.normpath(urllib.parse.unquote(url_path.split("?", 1)[0].split("#", 1)[0]))
    for prefix, folder in mounts.items():
        if path == prefix.rstrip("/") or path.startswith(prefix):
            rel = path[len(prefix):].lstrip("/")
            parts = [p for p in rel.split("/") if p]
            if any(p in HIDDEN or p in PRIVATE or p.startswith(".") for p in parts):
                return None
            full = os.path.realpath(os.path.join(folder, *parts))
            base = os.path.realpath(folder)
            if full != base and not full.startswith(base + os.sep):
                return None
            return full
    return None


def make_handler(mounts: dict, quiet: bool):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            if not quiet:
                sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))

        def plain(self, code, text, extra=None):
            body = text.encode()
            self.send_response(code)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def do_HEAD(self):
            self.do_GET()

        def do_GET(self):
            path = self.path.split("?", 1)[0].split("#", 1)[0]
            if path in ("", "/"):
                return self.plain(302, "See /mantisclaw/\n", {"Location": "/mantisclaw/"})
            full = resolve(mounts, path)
            if full is None:
                return self.plain(404, "Not found\n")
            if os.path.isdir(full):
                if not path.endswith("/"):
                    return self.plain(301, "Moved\n", {"Location": path + "/"})
                full = os.path.join(full, "index.html")
            if not os.path.isfile(full):
                return self.plain(404, "Not found\n")
            ext = os.path.splitext(full)[1].lower()
            ctype = TYPES.get(ext) or mimetypes.guess_type(full)[0] or "application/octet-stream"
            size = os.path.getsize(full)
            start, end, code = 0, size - 1, 200
            rng = self.headers.get("Range", "")
            if rng.startswith("bytes=") and "," not in rng:
                a, _, b = rng[6:].partition("-")
                try:
                    if a == "":                      # the last N bytes
                        start = max(0, size - int(b))
                    else:
                        start = int(a)
                        if b:
                            end = min(size - 1, int(b))
                    if start > end or start >= size:
                        return self.plain(416, "Range not satisfiable\n", {"Content-Range": f"bytes */{size}"})
                    code = 206
                except ValueError:
                    start, end, code = 0, size - 1, 200
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(end - start + 1))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "no-store")
            if code == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            if self.command == "HEAD":
                return
            try:
                with open(full, "rb") as f:
                    f.seek(start)
                    left = end - start + 1
                    while left > 0:
                        chunk = f.read(min(1 << 16, left))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        left -= len(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass                                  # the browser stopped reading (a video seek, a closed tab)

    return Handler


def main():
    a = ap.parse_args()
    mounts = {"/mantisclaw/": os.path.abspath(a.mantisclaw), "/fast-eyes/": os.path.abspath(a.fast_eyes)}
    for prefix, folder in mounts.items():
        if not os.path.isdir(folder):
            sys.exit(f"{prefix} needs a folder, and {folder} is not one (see --help)")
    srv = ThreadingHTTPServer((a.host, a.port), make_handler(mounts, a.quiet))
    srv.daemon_threads = True
    print(f"MantisClaw page: http://{a.host}:{a.port}/mantisclaw/   (Fast Eyes from {mounts['/fast-eyes/']})", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
