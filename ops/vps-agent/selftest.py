#!/usr/bin/env python3
"""End-to-end check of a running SED VPS agent: creates a throwaway static site,
exercises every write endpoint, then deletes the site.

  SED_AGENT_URL=https://vpsapi.dmviral.com SED_AGENT_TOKEN=... python3 selftest.py

The token is read from the environment only and never printed."""
import hashlib
import io
import json
import os
import socket
import ssl
import sys
import urllib.error
import urllib.request
import zipfile

URL = os.environ.get("SED_AGENT_URL", "https://vpsapi.dmviral.com").rstrip("/")
TOKEN = os.environ["SED_AGENT_TOKEN"]
DOMAIN = os.environ.get("SED_AGENT_TEST_DOMAIN", "agent-selftest.dmviral.com")
SERVER_IP = os.environ.get("SED_AGENT_SERVER_IP", "162.35.104.34")


def call(method, path, body=None, ctype=None, raw=False):
    req = urllib.request.Request(URL + path, data=body, method=method)
    req.add_header("Authorization", f"Bearer {TOKEN}")
    if ctype:
        req.add_header("Content-Type", ctype)
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            data = r.read()
            return r.status, (data if raw else json.loads(data))
    except urllib.error.HTTPError as e:
        data = e.read()
        try:
            return e.code, json.loads(data)
        except ValueError:
            return e.code, data[:200]


def check(label, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + label + (f"  ({detail})" if detail and not cond else ""))
    if not cond:
        global failed
        failed = True


failed = False
site = f"/v1/sites/{DOMAIN}"

s, d = call("POST", "/v1/sites", json.dumps({"domain": DOMAIN}).encode(), "application/json")
check("create site", s in (200, 201) and d.get("ok"), d)
try:
    s, d = call("GET", site + "/dir?path=")
    check("new site starts empty", s == 200 and d.get("entries") == [], d)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("index.html", "<h1>agent self-test</h1>")
        zf.writestr("css/site.css", "body{color:#123}")
    s, d = call("PUT", site + "/archive", buf.getvalue(), "application/zip")
    check("deploy zip", s == 200 and d.get("files") == 2, d)

    s, d = call("GET", site + "/dir?path=")
    names = sorted(e["name"] for e in d.get("entries", []))
    check("list root", s == 200 and "index.html" in names and "css" in names, names)

    # nginx serves what the agent deployed (TLS with the site's name, its self-signed certificate)
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    with socket.create_connection((SERVER_IP, 443), timeout=20) as raw, ctx.wrap_socket(raw, server_hostname=DOMAIN) as tls:
        tls.sendall(f"GET /css/site.css HTTP/1.1\r\nHost: {DOMAIN}\r\nConnection: close\r\n\r\n".encode())
        answer = b""
        while chunk := tls.recv(65536):
            answer += chunk
    check("nginx serves the deployed files", answer.startswith(b"HTTP/1.1 200") and answer.endswith(b"body{color:#123}"), answer[:80])

    body = b"<p>new page</p>"
    s, d = call("PUT", site + "/file?path=about.html", body, "application/octet-stream")
    check("write file", s == 200 and d.get("sha256") == hashlib.sha256(body).hexdigest(), d)

    s, data = call("GET", site + "/file?path=about.html", raw=True)
    check("read file", s == 200 and data == body, s)

    s, d = call("GET", site + "/stat?path=about.html&sha256=1")
    check("stat file", s == 200 and d.get("kind") == "file" and d.get("size") == len(body), d)

    s, d = call("POST", site + "/mkdir?path=img/gallery")
    check("make folders", s == 200, d)

    s, d = call("PUT", site + "/file?path=~tmp/upload.part", b"tmpdata", "application/octet-stream")
    check("write temp file", s == 200, d)
    s, d = call("POST", site + "/move", json.dumps({"from": "~tmp/upload.part", "to": "img/gallery/a.txt"}).encode(), "application/json")
    check("move temp into site", s == 200, d)
    s, d = call("GET", site + "/stat?path=img/gallery/a.txt")
    check("moved file is there", s == 200 and d.get("size") == 7, d)

    s, d = call("DELETE", site + "/file?path=about.html")
    check("delete file", s == 200, d)
    s, d = call("GET", site + "/stat?path=about.html")
    check("deleted file is gone", s == 404, d)

    s, d = call("GET", site + "/file?path=../../../etc/passwd")
    check("reject ..", s == 422, d)
    s, d = call("GET", site + "/file?path=/etc/passwd")
    check("reject absolute path", s == 422, d)

    bad = io.BytesIO()
    with zipfile.ZipFile(bad, "w") as zf:
        zf.writestr("../evil.html", "x")
    s, d = call("PUT", site + "/archive", bad.getvalue(), "application/zip")
    check("reject zip slip", s == 422, d)
    s, d = call("GET", site + "/stat?path=index.html")
    check("site intact after bad zip", s == 200, d)

    s, data = call("GET", site + "/archive", raw=True)
    names = sorted(zipfile.ZipFile(io.BytesIO(data)).namelist()) if s == 200 else []
    check("download zip", s == 200 and "index.html" in names and "img/gallery/a.txt" in names, names)

    s, d = call("POST", site + "/ssl")
    check("ssl check answers", s == 200 and d.get("status") in ("waiting_for_dns", "active", "failed"), d)

    # the VPS Monitor (1.1): read endpoints answer, and the action list is closed
    s, d = call("GET", "/v1/system")
    check("monitor: system", s == 200 and d.get("system", {}).get("memory", {}).get("total", 0) > 0, d)
    s, d = call("GET", "/v1/metrics?range=1h")
    check("monitor: metrics", s == 200 and isinstance(d.get("points"), list), d)
    s, d = call("GET", "/v1/services")
    check("monitor: services", s == 200 and any(x["unit"] == "nginx" for x in d.get("services", [])), d)
    s, d = call("GET", f"/v1/logs?source=site-access&site={DOMAIN}&lines=5")
    check("monitor: site log", s in (200, 404), d)
    s, d = call("GET", "/v1/logs?source=../../etc/shadow")
    check("monitor: unknown log refused", s == 400, d)
    s, d = call("GET", "/v1/security")
    check("monitor: security", s == 200 and "fail2ban" in d.get("security", {}), d)
    s, d = call("GET", "/v1/site-stats")
    check("monitor: site stats", s == 200 and any(x["domain"] == DOMAIN for x in d.get("sites", [])), d)
    s, d = call("POST", "/v1/actions", json.dumps({"action": "shell", "target": "id"}).encode(), "application/json")
    check("monitor: unknown action refused", s == 400, d)
    s, d = call("POST", "/v1/actions", json.dumps({"action": "service.restart", "target": "ssh"}).encode(), "application/json")
    check("monitor: non-listed service refused", s == 400, d)
finally:
    s, d = call("DELETE", site)
    check("delete site", s == 200 and d.get("ok"), d)
    s, d = call("GET", site)
    check("site is gone", s == 404, d)

print("ALL PASSED" if not failed else "SOME CHECKS FAILED")
sys.exit(1 if failed else 0)
