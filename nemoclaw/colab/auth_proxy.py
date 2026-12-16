"""Token-gated reverse proxy for an Ollama server, so a tunnel never exposes the model without a secret.

Usage: python3 auth_proxy.py --listen 127.0.0.1:11500 --upstream http://127.0.0.1:11434 --token-file /content/proxy_token
Every request needs "Authorization: Bearer <token>"; anything else gets 401 and never reaches Ollama. Responses are
streamed through. The token is read from a file (mode 600) and is never logged. Standard library only.
"""
import argparse, hmac, http.client, sys, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ap = argparse.ArgumentParser()
ap.add_argument("--listen", default="127.0.0.1:11500")
ap.add_argument("--upstream", default="http://127.0.0.1:11434")
ap.add_argument("--token-file", required=True)
A = ap.parse_args()
TOKEN = open(A.token_file).read().strip()
if len(TOKEN) < 24:
    sys.exit("token too short (need 24+ characters)")
UP = urllib.parse.urlsplit(A.upstream)
HOP = {"connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-authorization", "host", "authorization"}


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # method, path and status only: never headers
        sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))

    def relay(self):
        got = self.headers.get("Authorization", "")
        if not hmac.compare_digest(got.encode(), ("Bearer " + TOKEN).encode()):
            self.send_response(401); self.send_header("Content-Length", "0"); self.end_headers(); return
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else None
        conn = http.client.HTTPConnection(UP.hostname, UP.port or 80, timeout=1800)
        try:
            conn.request(self.command, self.path, body, {k: v for k, v in self.headers.items() if k.lower() not in HOP})
            r = conn.getresponse()
            self.send_response(r.status)
            for k, v in r.getheaders():
                if k.lower() not in HOP and k.lower() != "content-length":
                    self.send_header(k, v)
            self.send_header("Transfer-Encoding", "chunked"); self.end_headers()
            while True:
                chunk = r.read1(65536)
                if not chunk:
                    break
                self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk)); self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            try:
                self.send_error(502, "upstream error: %s" % type(e).__name__)
            except Exception:
                pass
        finally:
            conn.close()

    do_GET = do_POST = do_HEAD = do_DELETE = relay


host, port = A.listen.rsplit(":", 1)
ThreadingHTTPServer((host, int(port)), H).serve_forever()
