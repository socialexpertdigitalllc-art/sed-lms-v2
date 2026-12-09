#!/usr/bin/env python3
"""
SED VPS agent: the small, locked-down HTTP API the LMS uses to host client
websites on the CloudPanel VPS (the live-domain twin of the DirectAdmin and
Hostinger APIs the LMS already calls).

  - Listens on 127.0.0.1 only. nginx (a CloudPanel reverse-proxy site) adds
    TLS and only lets the LMS server and the office reach it.
  - Every request needs "Authorization: Bearer <token>" (config.json).
  - Only sites CloudPanel knows are touched; paths never leave a site's web
    root (no "..", no absolute paths, no symlinks followed).
  - Nothing secret is ever returned: generated site-user passwords go to
    /root/clp-credentials.txt (root only).

Stdlib only (Python 3.10+). Config: /etc/sed-agent/config.json, e.g.
  {"token": "...", "listen": "127.0.0.1:8721",
   "server_ips": ["162.35.104.34", "2604:a00:50:eb:3d::1"],
   "protected": ["web.dmviral.com", "vpsapi.dmviral.com"]}

`sed_agent.py --ensure-ssl` (run by a timer) issues Let's Encrypt
certificates for every static/PHP site still on CloudPanel's self-signed one
whose DNS now points here.

Since 1.1 it also serves the LMS's VPS Monitor (sed_monitor.py, same folder):
  GET  /v1/system | /v1/services | /v1/security | /v1/site-stats
  GET  /v1/metrics?range=1h|6h|24h|48h|7d
  GET  /v1/log-sources | /v1/logs?source=&site=&lines=&q=
  POST /v1/actions {action, target, actor}   (a fixed list; see sed_monitor.run_action)
/v1/health is the only route that needs no token (nginx's allowlist still applies).
"""
import fcntl
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import shutil
import socket
import sqlite3
import stat as S
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import zipfile
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

import sed_monitor

VERSION = "1.2.0"
CONFIG_PATH = os.environ.get("SED_AGENT_CONFIG", "/etc/sed-agent/config.json")
CLP_DB = "/home/clp/htdocs/app/data/db.sq3"
BACKUP_DIR = "/var/backups/sed-agent"
LOG_DIR = "/var/log/sed-agent"
CREDENTIALS = "/root/clp-credentials.txt"
KEEP_BACKUPS = 5
MAX_ARCHIVE = 1536 * 1024 * 1024  # bytes of an uploaded site zip
MAX_FILE = 50 * 1024 * 1024  # bytes of one file
TMP_PREFIX = "~tmp/"  # paths under the site's private temp folder (outside the web root)
# CloudPanel certificate.type: "1" self-signed, "2" Let's Encrypt. The column is
# VARCHAR, so sqlite returns text: always compare as strings.
LE_CERT_TYPE = "2"

HOSTNAME = re.compile(r"^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$")
TMP_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$")

with open(CONFIG_PATH, encoding="utf-8") as fh:
    CONFIG = json.load(fh)
TOKEN = CONFIG["token"].encode()
SERVER_IPS = set(CONFIG.get("server_ips", []))
PROTECTED = {d.lower() for d in CONFIG.get("protected", [])}

_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def site_lock(domain: str) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(domain, threading.Lock())


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# --------------------------------------------------------------------------- CloudPanel

def clp_query(sql: str, args: tuple = ()) -> list[dict]:
    con = sqlite3.connect(f"file:{CLP_DB}?mode=ro", uri=True, timeout=10)
    con.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in con.execute(sql, args).fetchall()]
    finally:
        con.close()


SITE_SQL = (
    "select s.id, s.type, s.domain_name, s.user, s.root_directory, s.application, "
    "c.type as cert_type, c.expires_at as cert_expires "
    "from site s left join certificate c on c.id = s.certificate_id"
)


def site_view(row: dict) -> dict:
    return {
        "domain": row["domain_name"],
        "type": row["type"],  # static | php | nodejs | python | reverse-proxy
        "application": row["application"],
        "user": row["user"],
        "root": f"/home/{row['user']}/htdocs/{row['root_directory']}",
        "ssl": {
            "type": "letsencrypt" if str(row["cert_type"]) == LE_CERT_TYPE else ("self-signed" if row["cert_type"] else "none"),
            "expires_at": row["cert_expires"],
        },
    }


def get_site(domain: str) -> dict | None:
    rows = clp_query(SITE_SQL + " where s.domain_name = ?", (domain,))
    return site_view(rows[0]) if rows else None


def require_domain(raw: str) -> str:
    domain = (raw or "").strip().lower().rstrip(".")
    if domain.startswith("www."):
        domain = domain[4:]
    if not HOSTNAME.match(domain):
        raise ApiError(422, f"not a domain name: {raw!r}")
    if domain in PROTECTED:
        raise ApiError(403, f"{domain} is protected on this server")
    return domain


def require_site(domain: str, writable_types=("static",)) -> dict:
    site = get_site(domain)
    if not site:
        raise ApiError(404, f"{domain} is not hosted on this server")
    if writable_types and site["type"] not in writable_types:
        raise ApiError(409, f"{domain} is a {site['type']} site; only {', '.join(writable_types)} sites are handled here")
    return site


def run(cmd: list[str], timeout: int = 300) -> tuple[int, str]:
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    out = (p.stdout + "\n" + p.stderr).strip()
    return p.returncode, out[-2000:]


def new_site_user(domain: str) -> str:
    base = re.sub(r"[^a-z0-9]", "", domain.split(".")[0])[:24] or "site"
    if base[0].isdigit():
        base = "s" + base[:23]
    taken = {r["user"] for r in clp_query("select user from site")}
    candidate = base
    while candidate in taken or user_exists(candidate):
        candidate = f"{base[:20]}{secrets.randbelow(9000) + 1000}"
    return candidate


def user_exists(name: str) -> bool:
    return subprocess.run(["id", name], capture_output=True).returncode == 0


def create_static_site(domain: str) -> dict:
    user = new_site_user(domain)
    password = secrets.token_urlsafe(24).replace("-", "a").replace("_", "b")
    code, out = run(["clpctl", "site:add:static", f"--domainName={domain}", f"--siteUser={user}", f"--siteUserPassword={password}"])
    if code != 0 or not get_site(domain):
        raise ApiError(502, f"CloudPanel could not create {domain}: {out[-300:]}")
    fd = os.open(CREDENTIALS, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(fd, "a") as fh:
        fh.write(f"{domain} site_user={user} site_user_password={password} (created by sed-agent {time.strftime('%Y-%m-%d %H:%M:%S')})\n")
    site = get_site(domain)
    # CloudPanel puts a placeholder index.html in a new site; the LMS reads an
    # index page as "a site is already on this domain", so a new site starts empty
    root = site["root"]
    for name in os.listdir(root):
        p = os.path.join(root, name)
        if os.path.isdir(p) and not os.path.islink(p):
            shutil.rmtree(p)
        else:
            os.remove(p)
    return site


# --------------------------------------------------------------------------- paths

def rel_path(raw: str) -> str:
    """A clean path relative to the web root, or ApiError."""
    rel = unquote(raw or "").replace("\\", "/").strip()
    if "\x00" in rel or rel.startswith("/"):
        raise ApiError(422, "absolute or invalid path")
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    if any(p == ".." for p in parts):
        raise ApiError(422, "path may not contain ..")
    return "/".join(parts)


def tmp_dir(site: dict) -> str:
    d = f"/home/{site['user']}/.sed-tmp"
    if not os.path.isdir(d):
        os.makedirs(d, mode=0o700, exist_ok=True)
        shutil.chown(d, site["user"], site["user"])
    return d


def resolve(site: dict, raw: str, allow_root: bool = False) -> str:
    """Absolute path for a site path; "~tmp/<name>" is the private temp folder.
    Every existing component is checked not to be a symlink."""
    if (raw or "").startswith(TMP_PREFIX):
        name = raw[len(TMP_PREFIX):]
        if not TMP_NAME.match(name):
            raise ApiError(422, "invalid temp name")
        return os.path.join(tmp_dir(site), name)
    rel = rel_path(raw)
    if not rel and not allow_root:
        raise ApiError(422, "a path inside the site is required")
    root = site["root"]
    path = root
    for part in rel.split("/") if rel else []:
        path = os.path.join(path, part)
        if os.path.islink(path):
            raise ApiError(403, "links are not followed")
    return path


def fix_owner(site: dict, path: str) -> None:
    u = site["user"]
    if os.path.isdir(path) and not os.path.islink(path):
        for dirpath, dirnames, filenames in os.walk(path):
            shutil.chown(dirpath, u, u)
            os.chmod(dirpath, 0o755)
            for n in filenames:
                p = os.path.join(dirpath, n)
                if not os.path.islink(p):
                    shutil.chown(p, u, u)
                    os.chmod(p, 0o644)
    elif os.path.exists(path):
        shutil.chown(path, u, u)
        os.chmod(path, 0o644)


def entry_of(dirpath: str, name: str) -> dict:
    st = os.lstat(os.path.join(dirpath, name))
    kind = "dir" if S.S_ISDIR(st.st_mode) else "file" if S.S_ISREG(st.st_mode) else "other"
    return {"name": name, "kind": kind, "size": st.st_size if kind == "file" else None, "mtime": int(st.st_mtime)}


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# --------------------------------------------------------------------------- archives

def backup_docroot(site: dict) -> str | None:
    root = site["root"]
    if not os.path.isdir(root) or not os.listdir(root):
        return None
    d = os.path.join(BACKUP_DIR, site["domain"])
    os.makedirs(d, mode=0o700, exist_ok=True)
    dest = os.path.join(d, time.strftime("%Y%m%d-%H%M%S") + ".tar.gz")
    with tarfile.open(dest, "w:gz") as tar:
        tar.add(root, arcname=".")
    old = sorted(f for f in os.listdir(d) if f.endswith(".tar.gz"))
    for f in old[:-KEEP_BACKUPS]:
        os.remove(os.path.join(d, f))
    return dest


def safe_members(zf: zipfile.ZipFile) -> list[zipfile.ZipInfo]:
    members = []
    for info in zf.infolist():
        name = info.filename.replace("\\", "/")
        if name.startswith("/") or "\x00" in name or any(p == ".." for p in name.split("/")):
            raise ApiError(422, f"unsafe path in the zip: {info.filename!r}")
        if (info.external_attr >> 16) & 0o170000 == 0o120000:
            raise ApiError(422, f"the zip contains a symlink: {info.filename!r}")
        members.append(info)
    if not any(not m.is_dir() for m in members):
        raise ApiError(422, "the zip has no files")
    return members


def member_name(m: zipfile.ZipInfo) -> str:
    """The zip entry's path with "/" separators and no leading "./"."""
    name = m.filename.replace("\\", "/")
    while name.startswith("./"):
        name = name[2:]
    return name


def wrapper_prefix(members: list[zipfile.ZipInfo]) -> str:
    """ "public_html/" when every file of the zip sits in that one folder (how
    DirectAdmin and most hosts pack a web root): the site is that folder's
    contents. "" when anything sits at the top, as a site's index.html does."""
    names = [member_name(m) for m in members if not m.is_dir()]
    tops = {n.split("/", 1)[0] for n in names}
    if len(tops) != 1 or any("/" not in n for n in names):
        return ""
    return tops.pop() + "/"


def deploy_archive(site: dict, zip_path: str) -> dict:
    """Replace the web root with the zip's contents; the old files are backed up first.
    A zip that wraps the site in one top folder ("public_html/…") is unwrapped."""
    root = site["root"]
    parent = os.path.dirname(root)
    stamp = time.strftime("%Y%m%d%H%M%S")
    staging = os.path.join(parent, f".{os.path.basename(root)}.new-{stamp}")
    retired = os.path.join(parent, f".{os.path.basename(root)}.old-{stamp}")
    try:
        with zipfile.ZipFile(zip_path) as zf:
            members = safe_members(zf)
            prefix = wrapper_prefix(members)
            os.makedirs(staging, mode=0o755)
            files = 0
            for m in members:
                name = member_name(m)
                if prefix:
                    if not name.startswith(prefix) or name == prefix:
                        continue
                    name = name[len(prefix):]
                target = os.path.join(staging, name)
                if m.is_dir():
                    os.makedirs(target, exist_ok=True)
                    continue
                os.makedirs(os.path.dirname(target), exist_ok=True)
                with zf.open(m) as src, open(target, "wb") as dst:
                    shutil.copyfileobj(src, dst, 1 << 20)
                files += 1
        fix_owner(site, staging)
        backup = backup_docroot(site)
        if os.path.isdir(root):
            os.rename(root, retired)
        os.rename(staging, root)
        shutil.chown(root, site["user"], site["user"])
        shutil.rmtree(retired, ignore_errors=True)
        return {"files": files, "backup": os.path.basename(backup) if backup else None, "unwrapped": prefix.rstrip("/") or None}
    except ApiError:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    except zipfile.BadZipFile:
        shutil.rmtree(staging, ignore_errors=True)
        raise ApiError(422, "not a readable zip")
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        if not os.path.isdir(root) and os.path.isdir(retired):
            os.rename(retired, root)  # put the old site back
        raise


def zip_docroot(site: dict) -> str:
    fd, path = tempfile.mkstemp(prefix="sed-agent-", suffix=".zip")
    os.close(fd)
    root = site["root"]
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if not os.path.islink(os.path.join(dirpath, d)) and not (dirpath == root and d == ".well-known")]
            for n in filenames:
                p = os.path.join(dirpath, n)
                if os.path.islink(p) or not os.path.isfile(p):
                    continue
                zf.write(p, os.path.relpath(p, root))
    return path


# --------------------------------------------------------------------------- SSL

def _ip(text: str) -> str | None:
    try:
        return ipaddress.ip_address(text).compressed
    except ValueError:
        return None


OUR_IPS = {ip for ip in (_ip(a) for a in SERVER_IPS) if ip}
RR_LINE = re.compile(r"^(\S+?)\.?\s+\d+\s+IN\s+(A|AAAA|CNAME)\s+(\S+?)\.?$")
PUBLIC_RESOLVERS = ("1.1.1.1", "8.8.8.8")


def _dig(args: list[str]) -> str | None:
    """dig's output, or None when DNS couldn't be asked."""
    try:
        p = subprocess.run(["dig", "+nodnssec", "+time=2", "+tries=1", *args], capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return p.stdout if p.returncode == 0 else None


def _answer(out: str, host: str) -> set[str] | None:
    """The addresses dig's output gives for host (following CNAMEs); None = no
    answer at all (not even a "no such record"), so the lookup didn't finish."""
    recs = [m.groups() for m in (RR_LINE.match(line.strip()) for line in out.splitlines()) if m]
    names = {host.lower().rstrip(".")}
    grew = True
    while grew:
        grew = False
        for owner, typ, value in recs:
            if typ == "CNAME" and owner.lower() in names and value.lower() not in names:
                names.add(value.lower())
                grew = True
    addrs = {ip for owner, typ, value in recs if typ in ("A", "AAAA") and owner.lower() in names for ip in [_ip(value)] if ip}
    if addrs or any(owner.lower() in names for owner, _, _ in recs) or "\tSOA\t" in out or "status: NXDOMAIN" in out or "status: NOERROR" in out:
        return addrs
    return None


def public_addresses(host: str) -> set[str] | None:
    """Where the internet sends host right now (A + AAAA). Asked from the root
    down to the domain's own nameservers (dig +trace), the way Let's Encrypt
    looks: no resolver cache can still hold an "it doesn't exist" from before
    the domain was registered or pointed here. Falls back to public resolvers.
    None = DNS couldn't be asked at all."""
    a, aaaa = _dig(["+trace", "-4", "A", host]), _dig(["+trace", "-4", "AAAA", host])
    if a is not None and aaaa is not None:
        got_a, got_aaaa = _answer(a, host), _answer(aaaa, host)
        if got_a is not None and got_aaaa is not None:
            return got_a | got_aaaa
    for server in PUBLIC_RESOLVERS:
        a, aaaa = _dig([f"@{server}", "A", host]), _dig([f"@{server}", "AAAA", host])
        if a is not None and aaaa is not None:
            got_a, got_aaaa = _answer(a, host), _answer(aaaa, host)
            if got_a is not None and got_aaaa is not None:
                return got_a | got_aaaa
    return None


def resolves_here(host: str) -> bool:
    addrs = public_addresses(host)
    if addrs is None:  # no public DNS answer: the system resolver is all there is
        try:
            addrs = {ip for ai in socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP) for ip in [_ip(ai[4][0])] if ip}
        except socket.gaierror:
            return False
    # every address must be ours: an old AAAA left at another host would make
    # Let's Encrypt validate over IPv6 there and fail
    return bool(addrs) and addrs <= OUR_IPS


# Let's Encrypt allows 5 failed validations per host name per hour, so a
# refused issuance waits before the next try: 2, 5, 15, then 30 minutes.
SSL_BACKOFF = (120, 300, 900, 1800)
SSL_STATE_DIR = "/var/lib/sed-agent"
SSL_STATE = os.path.join(SSL_STATE_DIR, "ssl-failures.json")
_ssl_state_guard = threading.Lock()


def _ssl_failures() -> dict:
    try:
        with open(SSL_STATE, encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _set_ssl_failure(domain: str, entry: dict | None) -> None:
    with _ssl_state_guard:
        data = _ssl_failures()
        if entry is None:
            if domain not in data:
                return
            data.pop(domain, None)
        else:
            data[domain] = entry
        os.makedirs(SSL_STATE_DIR, mode=0o700, exist_ok=True)
        tmp = SSL_STATE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        os.replace(tmp, SSL_STATE)


def _ssl_retry_in(domain: str) -> int:
    f = _ssl_failures().get(domain)
    if not f:
        return 0
    wait = SSL_BACKOFF[min(int(f.get("fails", 1)), len(SSL_BACKOFF)) - 1]
    return max(0, int(float(f.get("last", 0)) + wait - time.time()))


def ensure_ssl(site: dict, wait_s: int = 0) -> dict:
    """Issue the Let's Encrypt certificate once the domain points here. With
    wait_s, a domain whose DNS was only just pointed is watched that long
    before answering "waiting_for_dns" (a fresh record shows up in seconds)."""
    domain = site["domain"]
    if site["ssl"]["type"] == "letsencrypt":
        _set_ssl_failure(domain, None)
        return {"status": "active", "expires_at": site["ssl"]["expires_at"]}
    retry_in = _ssl_retry_in(domain)
    if retry_in:
        last = _ssl_failures().get(domain, {})
        return {"status": "failed", "retry_in": retry_in, "message": f"retrying in {retry_in}s — last attempt: {last.get('message', '')}"[-400:]}

    # one issuance per domain at a time, across the API and the timer process
    os.makedirs(SSL_STATE_DIR, mode=0o700, exist_ok=True)
    with open(os.path.join(SSL_STATE_DIR, f"ssl-{domain}.lock"), "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {"status": "waiting_for_dns", "message": "a certificate is being issued right now", "retry_in": 15}
        deadline = time.time() + max(0, wait_s)
        apex = resolves_here(domain)
        www = apex and resolves_here(f"www.{domain}")
        while not (apex and www) and time.time() < deadline:
            time.sleep(3)
            apex = apex or resolves_here(domain)
            www = apex and resolves_here(f"www.{domain}")
        if not apex:
            return {"status": "waiting_for_dns", "message": f"{domain} does not point at this server yet"}
        current = get_site(domain)  # issued meanwhile by the other process?
        if current and current["ssl"]["type"] == "letsencrypt":
            return {"status": "active", "expires_at": current["ssl"]["expires_at"]}
        cmd = ["clpctl", "lets-encrypt:install:certificate", f"--domainName={domain}"]
        if www:
            cmd.append(f"--subjectAlternativeName=www.{domain}")
        code, out = run(cmd, timeout=240)
        after = get_site(domain)
        if code == 0 and after and after["ssl"]["type"] == "letsencrypt":
            _set_ssl_failure(domain, None)
            return {"status": "active", "expires_at": after["ssl"]["expires_at"]}
        fails = int(_ssl_failures().get(domain, {}).get("fails", 0)) + 1
        _set_ssl_failure(domain, {"fails": fails, "last": time.time(), "message": out[-300:]})
        return {"status": "failed", "message": out[-400:], "retry_in": SSL_BACKOFF[min(fails, len(SSL_BACKOFF)) - 1]}


def ensure_ssl_all() -> None:
    for row in clp_query(SITE_SQL + " where s.type in ('static','php')"):
        site = site_view(row)
        if site["domain"] in PROTECTED or site["ssl"]["type"] == "letsencrypt":
            continue
        result = ensure_ssl(site)
        log({"action": "ensure_ssl_timer", "domain": site["domain"], **{k: v for k, v in result.items() if k != "message"}})


# --------------------------------------------------------------------------- HTTP

def log(entry: dict) -> None:
    os.makedirs(LOG_DIR, mode=0o700, exist_ok=True)
    entry = {"t": time.strftime("%Y-%m-%dT%H:%M:%S"), **entry}
    with open(os.path.join(LOG_DIR, "agent.log"), "a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry) + "\n")


ROUTE = re.compile(r"^/v1/sites(?:/([^/]+)(?:/(archive|file|dir|stat|mkdir|move|ssl))?)?/?$")
MONITOR_ROUTE = re.compile(r"^/v1/(system|metrics|services|logs|log-sources|security|site-stats|actions)/?$")


def listed_sites() -> list[dict]:
    return [site_view(r) for r in clp_query(SITE_SQL) if r["domain_name"] not in PROTECTED]


def monitor_get(what: str, q: dict) -> dict:
    if what == "system":
        return {"system": sed_monitor.system_info()}
    if what == "metrics":
        return sed_monitor.metrics(q.get("range", "24h"))
    if what == "services":
        return {"services": sed_monitor.services()}
    if what == "log-sources":
        return {"sources": sed_monitor.log_sources()}
    if what == "logs":
        source = q.get("source", "")
        user = None
        if source.startswith("site-"):
            user = require_site(require_domain(q.get("site", "")), writable_types=None)["user"]
        try:
            lines = int(q.get("lines") or 200)
        except ValueError:
            raise ApiError(400, "lines must be a number")
        return sed_monitor.logs(source, user, lines, q.get("q"))
    if what == "security":
        return {"security": sed_monitor.security()}
    if what == "site-stats":
        return {"sites": sed_monitor.site_stats(listed_sites())}
    raise ApiError(405, "method not allowed")


def monitor_action(body: dict) -> dict:
    action = str(body.get("action", ""))
    target = body.get("target")
    target = str(target).strip() if target is not None else None
    actor = str(body.get("actor", ""))[:160]
    try:
        if action == "ssl.issue":
            site = require_site(require_domain(target or ""), writable_types=("static", "php"))
            with site_lock(site["domain"]):
                res = ensure_ssl(site)
            messages = {
                "active": "The site has a Let's Encrypt certificate.",
                "waiting_for_dns": "The domain doesn't point at this server yet, so no certificate can be issued.",
            }
            result = {"ok": res["status"] == "active", "message": messages.get(res["status"], res.get("message", "failed")), **res}
        else:
            result = sed_monitor.run_action(action, target)
    except (ApiError, sed_monitor.MonitorError) as e:
        log({"action": "vps_action", "name": action, "target": target, "actor": actor, "ok": False, "message": e.message[:300]})
        raise ApiError(e.status, e.message)
    log({"action": "vps_action", "name": action, "target": target, "actor": actor, "ok": bool(result.get("ok")),
         "message": str(result.get("message", ""))[:300]})
    return {"result": result}


class Handler(BaseHTTPRequestHandler):
    server_version = f"sed-agent/{VERSION}"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # quiet stderr; we keep our own log
        pass

    # -- plumbing
    def client_ip(self) -> str:
        # nginx sets X-Real-IP to the real peer; X-Forwarded-For can carry a client-made value
        real = self.headers.get("X-Real-IP", "").strip()
        return real if real and self.client_address[0] == "127.0.0.1" else self.client_address[0]

    # One request per connection: an error can leave a request body unread, and
    # nginx opens a fresh upstream connection per request anyway.
    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.close_connection = True
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def send_file(self, path: str, content_type: str, filename: str | None = None) -> None:
        size = os.path.getsize(path)
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(size))
        self.send_header("Connection", "close")
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        with open(path, "rb") as fh:
            shutil.copyfileobj(fh, self.wfile, 1 << 20)

    def body_to_file(self, limit: int) -> str:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            raise ApiError(411, "a request body with Content-Length is required")
        if length > limit:
            raise ApiError(413, f"body larger than {limit} bytes")
        fd, path = tempfile.mkstemp(prefix="sed-agent-up-")
        remaining = length
        with os.fdopen(fd, "wb") as out:
            while remaining:
                chunk = self.rfile.read(min(remaining, 1 << 20))
                if not chunk:
                    break
                out.write(chunk)
                remaining -= len(chunk)
        if remaining:
            os.remove(path)
            raise ApiError(400, "request body ended early")
        return path

    def json_body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length > 1 << 20:
            raise ApiError(413, "JSON body too large")
        raw = self.rfile.read(length) if length else b"{}"
        try:
            data = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            raise ApiError(400, "invalid JSON")
        if not isinstance(data, dict):
            raise ApiError(400, "JSON object expected")
        return data

    def authorized(self) -> bool:
        auth = self.headers.get("Authorization", "")
        return auth.startswith("Bearer ") and hmac.compare_digest(auth[7:].strip().encode(), TOKEN)

    def handle_any(self, method: str) -> None:
        started = time.time()
        url = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(url.query).items()}
        status, domain = 500, None
        try:
            if url.path == "/v1/health":
                status = 200
                return self.send_json(200, {"ok": True, "version": VERSION, "server_ips": sorted(SERVER_IPS)})
            if not self.authorized():
                status = 401
                return self.send_json(401, {"ok": False, "error": "unauthorized"})
            mm = MONITOR_ROUTE.match(url.path)
            if mm:
                what = mm.group(1)
                try:
                    if method == "GET" and what != "actions":
                        payload = monitor_get(what, q)
                    elif method == "POST" and what == "actions":
                        payload = monitor_action(self.json_body())
                    else:
                        raise ApiError(405, "method not allowed")
                except sed_monitor.MonitorError as e:
                    raise ApiError(e.status, e.message)
                status = 200
                return self.send_json(200, {"ok": True, **payload})
            m = ROUTE.match(url.path)
            if not m:
                raise ApiError(404, "no such endpoint")
            raw_domain, action = m.group(1), m.group(2)
            if raw_domain is None:
                if method == "GET":
                    rows = clp_query(SITE_SQL)
                    sites = [site_view(r) for r in rows if r["domain_name"] not in PROTECTED]
                    status = 200
                    return self.send_json(200, {"ok": True, "sites": sites})
                if method == "POST":
                    body = self.json_body()
                    domain = require_domain(body.get("domain", ""))
                    with site_lock(domain):
                        site = get_site(domain)
                        created = False
                        if not site:
                            if body.get("type", "static") != "static":
                                raise ApiError(422, "only static sites can be created")
                            site = create_static_site(domain)
                            created = True
                    status = 201 if created else 200
                    return self.send_json(status, {"ok": True, "created": created, "site": site})
                raise ApiError(405, "method not allowed")

            domain = require_domain(raw_domain)
            if action is None:
                if method == "GET":
                    site = get_site(domain)
                    if not site:
                        raise ApiError(404, f"{domain} is not hosted on this server")
                    status = 200
                    return self.send_json(200, {"ok": True, "site": site})
                if method == "DELETE":
                    site = require_site(domain)
                    with site_lock(domain):
                        backup = backup_docroot(site)
                        code, out = run(["clpctl", "site:delete", f"--domainName={domain}", "--force"])
                        if get_site(domain):
                            raise ApiError(502, f"CloudPanel could not delete {domain}: {out[-300:]}")
                    status = 200
                    return self.send_json(200, {"ok": True, "deleted": domain, "backup": os.path.basename(backup) if backup else None})
                raise ApiError(405, "method not allowed")

            if action == "ssl":
                site = require_site(domain, writable_types=("static", "php"))
                if method == "GET":
                    status = 200
                    return self.send_json(200, {"ok": True, "ssl": site["ssl"]})
                if method == "POST":
                    try:
                        wait_s = min(max(int(q.get("wait", "0")), 0), 60)
                    except ValueError:
                        wait_s = 0
                    with site_lock(domain):
                        result = ensure_ssl(site, wait_s)
                    status = 200
                    return self.send_json(200, {"ok": True, **result})
                raise ApiError(405, "method not allowed")

            site = require_site(domain)
            if action == "archive":
                if method == "GET":
                    path = zip_docroot(site)
                    try:
                        status = 200
                        return self.send_file(path, "application/zip", f"{domain}.zip")
                    finally:
                        os.remove(path)
                if method == "PUT":
                    upload = self.body_to_file(MAX_ARCHIVE)
                    try:
                        with site_lock(domain):
                            result = deploy_archive(site, upload)
                    finally:
                        os.remove(upload)
                    status = 200
                    return self.send_json(200, {"ok": True, **result})
                raise ApiError(405, "method not allowed")

            if action == "dir" and method == "GET":
                path = resolve(site, q.get("path", ""), allow_root=True)
                if not os.path.isdir(path) or os.path.islink(path):
                    raise ApiError(404, "no such folder")
                entries = [entry_of(path, n) for n in sorted(os.listdir(path))]
                status = 200
                return self.send_json(200, {"ok": True, "entries": entries})

            if action == "stat" and method == "GET":
                path = resolve(site, q.get("path", ""))
                if not os.path.lexists(path):
                    raise ApiError(404, "not found")
                e = entry_of(os.path.dirname(path), os.path.basename(path))
                if e["kind"] == "file" and q.get("sha256") == "1":
                    e["sha256"] = sha256_file(path)
                status = 200
                return self.send_json(200, {"ok": True, **e})

            if action == "file":
                path = resolve(site, q.get("path", ""))
                if method == "GET":
                    max_bytes = min(int(q.get("max", MAX_FILE)), MAX_FILE)
                    if not os.path.lexists(path):
                        raise ApiError(404, "not found")
                    if os.path.islink(path) or not os.path.isfile(path):
                        raise ApiError(409, "not a plain file")
                    if os.path.getsize(path) > max_bytes:
                        raise ApiError(413, f"larger than {max_bytes} bytes")
                    status = 200
                    return self.send_file(path, "application/octet-stream")
                if method == "PUT":
                    upload = self.body_to_file(MAX_FILE)
                    try:
                        with site_lock(domain):
                            parent = os.path.dirname(path)
                            if not os.path.isdir(parent):
                                raise ApiError(409, "the folder does not exist (mkdir first)")
                            if os.path.lexists(path) and (os.path.islink(path) or not os.path.isfile(path)):
                                raise ApiError(409, "something other than a file is there")
                            fd, tmp = tempfile.mkstemp(prefix=".sed-up-", dir=parent)
                            os.close(fd)
                            shutil.copyfile(upload, tmp)
                            shutil.chown(tmp, site["user"], site["user"])
                            os.chmod(tmp, 0o644 if not path.startswith(tmp_dir(site)) else 0o600)
                            os.replace(tmp, path)
                    finally:
                        os.remove(upload)
                    status = 200
                    return self.send_json(200, {"ok": True, "size": os.path.getsize(path), "sha256": sha256_file(path)})
                if method == "DELETE":
                    with site_lock(domain):
                        if os.path.islink(path) or (os.path.lexists(path) and not os.path.isfile(path)):
                            raise ApiError(409, "not a plain file")
                        if os.path.exists(path):
                            os.remove(path)
                    status = 200
                    return self.send_json(200, {"ok": True})
                raise ApiError(405, "method not allowed")

            if action == "mkdir" and method == "POST":
                path = resolve(site, q.get("path", ""))
                with site_lock(domain):
                    if os.path.lexists(path) and not os.path.isdir(path):
                        raise ApiError(409, "something other than a folder is there")
                    os.makedirs(path, exist_ok=True)
                    cur = path
                    while cur.startswith(site["root"] + "/") or cur == site["root"]:
                        shutil.chown(cur, site["user"], site["user"])
                        if cur == site["root"]:
                            break
                        cur = os.path.dirname(cur)
                status = 200
                return self.send_json(200, {"ok": True})

            if action == "move" and method == "POST":
                body = self.json_body()
                src = resolve(site, body.get("from", ""))
                dst = resolve(site, body.get("to", ""))
                with site_lock(domain):
                    if os.path.islink(src) or not os.path.isfile(src):
                        raise ApiError(409, "the source is not a plain file")
                    if os.path.lexists(dst) and (os.path.islink(dst) or not os.path.isfile(dst)):
                        raise ApiError(409, "something other than a file is at the destination")
                    if not os.path.isdir(os.path.dirname(dst)):
                        raise ApiError(409, "the destination folder does not exist")
                    shutil.chown(src, site["user"], site["user"])
                    if not dst.startswith(tmp_dir(site)):
                        os.chmod(src, 0o644)
                    if os.stat(src).st_dev == os.stat(os.path.dirname(dst)).st_dev:
                        os.replace(src, dst)
                    else:
                        shutil.move(src, dst)
                status = 200
                return self.send_json(200, {"ok": True})

            raise ApiError(405, "method not allowed")
        except ApiError as e:
            status = e.status
            return self.send_json(e.status, {"ok": False, "error": e.message})
        except Exception as e:  # never leak a traceback to the caller
            status = 500
            log({"action": "error", "path": url.path, "error": repr(e)[:500]})
            return self.send_json(500, {"ok": False, "error": "internal error"})
        finally:
            log({"ip": self.client_ip(), "method": method, "path": url.path, "query": {k: v for k, v in q.items() if k != "token"},
                 "status": status, "ms": int((time.time() - started) * 1000)})

    def do_GET(self):
        self.handle_any("GET")

    def do_POST(self):
        self.handle_any("POST")

    def do_PUT(self):
        self.handle_any("PUT")

    def do_DELETE(self):
        self.handle_any("DELETE")


def main() -> None:
    if "--ensure-ssl" in sys.argv:
        ensure_ssl_all()
        return
    host, port = CONFIG.get("listen", "127.0.0.1:8721").rsplit(":", 1)
    server = ThreadingHTTPServer((host, int(port)), Handler)
    server.daemon_threads = True
    log({"action": "start", "version": VERSION, "listen": f"{host}:{port}"})
    server.serve_forever()


if __name__ == "__main__":
    main()
