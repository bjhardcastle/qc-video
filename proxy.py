# /// script
# requires-python = ">=3.10"
# dependencies = ["boto3"]
# ///
"""Local proxy so QC/video can show frames from private S3 buckets.

The browser can't read aind-ephys-data itself (no credentials, and the bucket has no CORS rule), so this
serves byte ranges of objects to the app, signed with your own AWS credentials (the default boto3 chain:
e.g. the IAM Roles Anywhere `credential_process` in ~/.aws/config, refreshed automatically).

    uv run proxy.py                 # http://127.0.0.1:8787, then reload the app (or "check again" in it)
    uv run proxy.py --port 8787 --profile default

(served by the app at https://bjhardcastle.github.io/qc-video/proxy.py)

Only listens on 127.0.0.1, only answers the app's origins, only reads objects (GET/HEAD) in the allowed buckets.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import boto3
import botocore.config
import botocore.exceptions

ORIGINS = re.compile(r"^(https://bjhardcastle\.github\.io|http://(localhost|127\.0\.0\.1)(:\d+)?)$")
BUCKETS = {"aind-ephys-data", "aind-private-data-prod-o5171v", "aind-open-data", "aind-scratch-data"}
CHUNK = 1 << 16


class Handler(BaseHTTPRequestHandler):
    s3 = None
    identity = ""
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # quiet: one line per request, only with --verbose
        if self.server.verbose:
            super().log_message(fmt, *args)

    def origin_ok(self) -> bool:
        """Requests from other web pages (or via other host names) are refused (no CORS headers either, so their scripts can't read anything)."""
        origin = self.headers.get("Origin")
        host = self.headers.get("Host", "").rsplit(":", 1)[0]
        if (origin and not ORIGINS.match(origin)) or host not in ("127.0.0.1", "localhost"):  # host: no DNS rebinding
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return False
        return True

    def cors(self) -> None:
        if origin := self.headers.get("Origin"):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Expose-Headers", "Content-Range, Content-Length, ETag")

    def do_OPTIONS(self):  # CORS + Private Network Access preflight
        if not self.origin_ok():
            return
        self.send_response(204)
        self.cors()
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD")
        self.send_header("Access-Control-Allow-Headers", self.headers.get("Access-Control-Request-Headers", "range"))
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "3600")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_HEAD(self):
        self.serve(body=False)

    def do_GET(self):
        self.serve(body=True)

    def reply_json(self, status: int, obj: dict, body: bool = True):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if body:
            self.wfile.write(data)

    def serve(self, body: bool):
        if not self.origin_ok():
            return
        path = urllib.parse.urlparse(self.path).path
        if path == "/ping":
            return self.reply_json(200, {"ok": True, "identity": self.identity, "buckets": sorted(BUCKETS)}, body)
        m = re.match(r"^/s3/([^/]+)/(.+)$", path)
        if not m:
            return self.reply_json(404, {"error": "use /s3/<bucket>/<key> or /ping"}, body)
        bucket, key = m.group(1), urllib.parse.unquote(m.group(2))
        if bucket not in BUCKETS:
            return self.reply_json(403, {"error": f"bucket {bucket} not allowed"}, body)
        kw = dict(Bucket=bucket, Key=key)
        rng = self.headers.get("Range")
        if rng:
            if not re.match(r"^bytes=\d*-\d*$", rng):
                return self.reply_json(416, {"error": "one byte range only"}, body)
            kw["Range"] = rng
        try:
            obj = self.s3.get_object(**kw) if body else self.s3.head_object(**kw)
        except botocore.exceptions.ClientError as e:
            code = e.response.get("ResponseMetadata", {}).get("HTTPStatusCode", 502)
            return self.reply_json(code, {"error": str(e)}, body)
        except botocore.exceptions.BotoCoreError as e:  # e.g. expired/missing credentials
            return self.reply_json(502, {"error": str(e)}, body)
        partial = "ContentRange" in obj
        self.send_response(206 if partial else 200)
        self.cors()
        self.send_header("Content-Type", obj.get("ContentType", "application/octet-stream"))
        self.send_header("Content-Length", str(obj["ContentLength"]))
        self.send_header("Accept-Ranges", "bytes")
        if partial:
            self.send_header("Content-Range", obj["ContentRange"])
        if "ETag" in obj:
            self.send_header("ETag", obj["ETag"])
        self.send_header("Cache-Control", "private, max-age=3600")
        self.end_headers()
        if body:
            try:
                shutil.copyfileobj(obj["Body"], self.wfile, CHUNK)
            except (BrokenPipeError, ConnectionResetError):
                pass  # the app moved on to another lick


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--port", type=int, default=8787)
    p.add_argument("--profile", default=None, help="AWS profile (default: the default credential chain)")
    p.add_argument("--verbose", action="store_true")
    a = p.parse_args()
    session = boto3.Session(profile_name=a.profile)
    Handler.s3 = session.client("s3", config=botocore.config.Config(max_pool_connections=32, retries={"max_attempts": 3}))
    try:
        Handler.identity = session.client("sts").get_caller_identity()["Arn"]
    except Exception as e:
        sys.exit(f"no usable AWS credentials ({e}); check ~/.aws/config or --profile")
    server = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    server.daemon_threads = True
    server.verbose = a.verbose
    print(f"QC/video proxy on http://127.0.0.1:{a.port} as {Handler.identity}\nreload https://bjhardcastle.github.io/qc-video/ - ctrl+c to stop", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
