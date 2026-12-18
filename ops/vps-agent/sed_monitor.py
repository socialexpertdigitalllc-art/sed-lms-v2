"""
Server monitoring and a fixed set of maintenance actions for the SED VPS
agent (imported by sed_agent.py, same directory). Stdlib only.

Read-only:
  system_info()          CPU, memory, disks, network, load, uptime, updates,
                         reboot needed, busiest processes
  metrics(range)         CloudPanel's own per-minute history (about 2 days)
  services()             systemd state of the server's services
  logs(source, ...)      the tail of one allow-listed log, secrets masked
  security()             fail2ban jails and bans, SSH logins, firewall, sshd
  site_stats(sites)      disk use and today's traffic per site

Actions (run_action): restart/reload an allow-listed service, unban an IP,
reboot, install security updates. Nothing else: there is deliberately no
"run this command" endpoint.
"""
import ipaddress
import os
import re
import socket
import sqlite3
import subprocess
import threading
import time
from datetime import datetime, timedelta, timezone

CLP_DB = "/home/clp/htdocs/app/data/db.sq3"
CLK_TCK = os.sysconf("SC_CLK_TCK") if hasattr(os, "sysconf") else 100

# ----------------------------------------------------------------------------- helpers


class MonitorError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def _run(cmd: list[str], timeout: int = 30) -> tuple[int, str]:
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except FileNotFoundError:
        return 127, f"{cmd[0]}: not installed"
    except subprocess.TimeoutExpired:
        return 124, f"{cmd[0]}: timed out after {timeout}s"
    return p.returncode, (p.stdout + ("\n" + p.stderr if p.stderr else "")).strip()


def _read(path: str, default: str = "") -> str:
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return default


def _clp(sql: str, args: tuple = ()) -> list[dict]:
    con = sqlite3.connect(f"file:{CLP_DB}?mode=ro", uri=True, timeout=10)
    con.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in con.execute(sql, args).fetchall()]
    finally:
        con.close()


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


_SECRET_PATTERNS = [
    (re.compile(r"(?i)\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}"), r"\1 ***"),
    (re.compile(r"(?i)([?&;\s](?:token|access_token|password|passwd|pwd|pass|secret|api_?key|key|auth|signature|sig|code)=)[^&\s\"']+"), r"\1***"),
    (re.compile(r"(?i)(--password[= ])\S+"), r"\1***"),
    (re.compile(r"(?<=\s)-p(?!\s)\S+"), "-p***"),
    (re.compile(r"(?i)(authorization:\s*)\S+(\s+\S+)?"), r"\1***"),
]


def redact(text: str) -> str:
    for rx, repl in _SECRET_PATTERNS:
        text = rx.sub(repl, text)
    return text


# ----------------------------------------------------------------------------- system


def _cpu_times() -> tuple[int, int]:
    """(busy, total) jiffies from the aggregate cpu line of /proc/stat."""
    for line in _read("/proc/stat").splitlines():
        if line.startswith("cpu "):
            vals = [int(v) for v in line.split()[1:]]
            idle = vals[3] + (vals[4] if len(vals) > 4 else 0)  # idle + iowait
            total = sum(vals[:8])  # guest time is already counted in user/nice
            return total - idle, total
    return 0, 0


def _proc_samples() -> dict[int, tuple[int, str, int]]:
    """pid -> (utime+stime jiffies, comm, uid)."""
    out: dict[int, tuple[int, str, int]] = {}
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            raw = _read(f"/proc/{name}/stat")
            rpar = raw.rindex(")")
            comm = raw[raw.index("(") + 1 : rpar]
            fields = raw[rpar + 2 :].split()
            ticks = int(fields[11]) + int(fields[12])
            uid = os.stat(f"/proc/{name}").st_uid
            out[int(name)] = (ticks, comm, uid)
        except (OSError, ValueError, IndexError):
            continue
    return out


def _user_name(uid: int, cache: dict[int, str] = {}) -> str:  # noqa: B006 - deliberate tiny cache
    if uid not in cache:
        try:
            import pwd

            cache[uid] = pwd.getpwuid(uid).pw_name
        except (KeyError, ImportError):
            cache[uid] = str(uid)
    return cache[uid]


def _rss(pid: int) -> int:
    for line in _read(f"/proc/{pid}/status").splitlines():
        if line.startswith("VmRSS:"):
            return int(line.split()[1]) * 1024
    return 0


def _cmdline(pid: int) -> str:
    raw = _read(f"/proc/{pid}/cmdline").replace("\x00", " ").strip()
    return redact(raw)[:160]


def _meminfo() -> dict:
    kv = {}
    for line in _read("/proc/meminfo").splitlines():
        parts = line.split()
        if len(parts) >= 2:
            kv[parts[0].rstrip(":")] = int(parts[1]) * 1024
    total = kv.get("MemTotal", 0)
    available = kv.get("MemAvailable", 0)
    swap_total = kv.get("SwapTotal", 0)
    swap_free = kv.get("SwapFree", 0)
    return {
        "total": total,
        "available": available,
        "used": max(total - available, 0),
        "cached": kv.get("Cached", 0) + kv.get("Buffers", 0),
        "used_pct": round((total - available) * 100 / total, 1) if total else 0,
        "swap_total": swap_total,
        "swap_used": max(swap_total - swap_free, 0),
    }


REAL_FS = {"ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "f2fs", "vfat"}


def _disks() -> list[dict]:
    seen: set[str] = set()
    out = []
    for line in _read("/proc/mounts").splitlines():
        parts = line.split()
        if len(parts) < 3 or parts[2] not in REAL_FS or parts[0] in seen:
            continue
        mount = parts[1].replace("\\040", " ")
        if mount.startswith(("/snap", "/var/lib/docker")):
            continue
        seen.add(parts[0])
        try:
            st = os.statvfs(mount)
        except OSError:
            continue
        total = st.f_blocks * st.f_frsize
        free = st.f_bavail * st.f_frsize
        used = total - st.f_bfree * st.f_frsize
        inodes_pct = round((st.f_files - st.f_ffree) * 100 / st.f_files, 1) if st.f_files else 0
        out.append({
            "mount": mount,
            "device": parts[0],
            "fs": parts[2],
            "total": total,
            "used": used,
            "free": free,
            "used_pct": round(used * 100 / (used + free), 1) if (used + free) else 0,
            "inodes_used_pct": inodes_pct,
        })
    return out


_net_prev: dict = {}
_net_lock = threading.Lock()


def _network() -> list[dict]:
    now = time.time()
    rows = []
    for line in _read("/proc/net/dev").splitlines()[2:]:
        name, _, rest = line.partition(":")
        name = name.strip()
        if name == "lo" or name.startswith(("veth", "docker", "br-")):
            continue
        vals = rest.split()
        if len(vals) < 9:
            continue
        rx, tx = int(vals[0]), int(vals[8])
        rows.append((name, rx, tx))
    out = []
    with _net_lock:
        for name, rx, tx in rows:
            prev = _net_prev.get(name)
            rate_rx = rate_tx = None
            if prev and 0 < now - prev[0] < 900 and rx >= prev[1] and tx >= prev[2]:
                dt = now - prev[0]
                rate_rx, rate_tx = round((rx - prev[1]) / dt), round((tx - prev[2]) / dt)
            _net_prev[name] = (now, rx, tx)
            out.append({"iface": name, "rx_bytes": rx, "tx_bytes": tx, "rx_per_s": rate_rx, "tx_per_s": rate_tx})
    return out


def _updates() -> dict:
    text = _read("/var/lib/update-notifier/updates-available")
    m = re.search(r"(\d+) updates? can be applied immediately", text)
    s = re.search(r"(\d+) of these updates? (?:is|are) (?:a )?(?:standard )?security updates?", text)
    esm = re.search(r"(\d+) additional security updates? can be applied with ESM", text)
    pkgs = [p for p in _read("/var/run/reboot-required.pkgs").split() if p]
    try:
        checked = _iso(os.path.getmtime("/var/lib/update-notifier/updates-available"))
    except OSError:
        checked = None
    return {
        "pending": int(m.group(1)) if m else None,
        "security": int(s.group(1)) if s else (0 if m else None),
        "esm_only": int(esm.group(1)) if esm else 0,
        "checked_at": checked,
        "reboot_required": os.path.exists("/var/run/reboot-required"),
        "reboot_packages": sorted(set(pkgs)),
    }


def _os_name() -> str:
    for line in _read("/etc/os-release").splitlines():
        if line.startswith("PRETTY_NAME="):
            return line.split("=", 1)[1].strip().strip('"')
    return "Linux"


def _cpu_model() -> str:
    for line in _read("/proc/cpuinfo").splitlines():
        if line.lower().startswith("model name"):
            return line.split(":", 1)[1].strip()
    return ""


def system_info() -> dict:
    # one 0.5 s window for the whole-CPU figure and every process's share
    busy0, total0 = _cpu_times()
    procs0 = _proc_samples()
    t0 = time.time()
    time.sleep(0.5)
    busy1, total1 = _cpu_times()
    procs1 = _proc_samples()
    dt = time.time() - t0
    cpu_pct = round((busy1 - busy0) * 100 / (total1 - total0), 1) if total1 > total0 else 0.0

    procs = []
    for pid, (ticks, comm, uid) in procs1.items():
        before = procs0.get(pid)
        share = ((ticks - before[0]) / CLK_TCK / dt * 100) if before and ticks >= before[0] else 0.0
        procs.append({"pid": pid, "name": comm, "user": uid, "cpu_pct": round(share, 1)})
    for p in procs:
        p["rss"] = _rss(p["pid"])
    by_cpu = sorted(procs, key=lambda p: (p["cpu_pct"], p["rss"]), reverse=True)[:8]
    by_mem = sorted(procs, key=lambda p: p["rss"], reverse=True)[:8]
    for p in {id(x): x for x in by_cpu + by_mem}.values():
        p["user"] = _user_name(p["user"]) if isinstance(p["user"], int) else p["user"]
        p["cmd"] = _cmdline(p["pid"])

    uptime = float(_read("/proc/uptime", "0").split()[0] or 0)
    load = os.getloadavg()
    return {
        "hostname": socket.gethostname(),
        "os": _os_name(),
        "kernel": os.uname().release,
        "time": _iso(time.time()),
        "uptime_s": int(uptime),
        "boot_time": _iso(time.time() - uptime),
        "cpu": {"cores": os.cpu_count() or 1, "model": _cpu_model(), "used_pct": cpu_pct},
        "load": [round(x, 2) for x in load],
        "memory": _meminfo(),
        "disks": _disks(),
        "network": _network(),
        "updates": _updates(),
        "processes": {"total": len(procs1), "by_cpu": by_cpu, "by_memory": by_mem},
    }


# ----------------------------------------------------------------------------- metrics

RANGES = {"1h": 3600, "6h": 6 * 3600, "24h": 24 * 3600, "48h": 48 * 3600, "7d": 7 * 24 * 3600}
MAX_POINTS = 360


def metrics(range_key: str) -> dict:
    if range_key not in RANGES:
        raise MonitorError(400, f"range must be one of {', '.join(RANGES)}")
    since = (datetime.now(timezone.utc) - timedelta(seconds=RANGES[range_key])).strftime("%Y-%m-%d %H:%M:%S")
    points: dict[str, dict] = {}

    def put(ts: str, key: str, value) -> None:
        points.setdefault(ts, {"t": ts.replace(" ", "T") + "Z"})[key] = float(value)

    for r in _clp("select created_at, value from instance_cpu where created_at >= ?", (since,)):
        put(r["created_at"], "cpu", r["value"])
    for r in _clp("select created_at, value from instance_memory where created_at >= ?", (since,)):
        put(r["created_at"], "memory", r["value"])
    for r in _clp("select created_at, period, value from instance_load_average where created_at >= ?", (since,)):
        put(r["created_at"], f"load{r['period']}", r["value"])
    disks: set[str] = set()
    for r in _clp("select created_at, disk, value from instance_disk_usage where created_at >= ?", (since,)):
        disks.add(r["disk"])
        put(r["created_at"], f"disk:{r['disk']}", r["value"])

    series = [points[k] for k in sorted(points)]
    if len(series) > MAX_POINTS:  # average into evenly sized buckets
        size = -(-len(series) // MAX_POINTS)
        merged = []
        for i in range(0, len(series), size):
            chunk = series[i : i + size]
            row = {"t": chunk[0]["t"]}
            keys = {k for p in chunk for k in p if k != "t"}
            for k in keys:
                vals = [p[k] for p in chunk if k in p]
                row[k] = round(max(vals) if k.startswith("disk:") else sum(vals) / len(vals), 2)
            merged.append(row)
        series = merged
    oldest = _clp("select min(created_at) as m from instance_cpu")
    return {
        "range": range_key,
        "points": series,
        "disks": sorted(disks),
        "history_starts": (oldest[0]["m"].replace(" ", "T") + "Z") if oldest and oldest[0]["m"] else None,
    }


# ----------------------------------------------------------------------------- services

BASE_UNITS = [
    ("nginx", "Web server (nginx)"),
    ("mariadb", "Database (MariaDB)"),
    ("mysql", "Database (MySQL)"),
    ("redis-server", "Redis"),
    ("memcached", "Memcached"),
    ("varnish", "Varnish cache"),
    ("proftpd", "FTP (ProFTPD)"),
    ("fail2ban", "fail2ban (blocks attackers)"),
    ("ufw", "Firewall (ufw)"),
    ("ssh", "SSH"),
    ("cron", "Scheduled jobs (cron)"),
    ("chrony", "Clock sync (chrony)"),
    ("clp-agent", "CloudPanel agent"),
    ("clp-nginx", "CloudPanel web server"),
    ("clp-php-fpm", "CloudPanel PHP"),
    ("sed-agent", "SED agent (this API)"),
    ("sed-agent-ssl.timer", "SED certificate timer"),
    ("unattended-upgrades", "Automatic security updates"),
]
PHP_FPM = re.compile(r"^php\d+\.\d+-fpm$")
RESTARTABLE = {"nginx", "mariadb", "mysql", "redis-server", "memcached", "varnish", "proftpd", "fail2ban", "cron", "clp-agent", "clp-nginx", "clp-php-fpm"}
RELOADABLE = {"nginx", "clp-nginx", "fail2ban"}


def _php_units() -> list[str]:
    code, out = _run(["systemctl", "list-units", "php*-fpm.service", "--all", "--no-legend", "--plain"], 15)
    units = []
    for line in out.splitlines():
        name = line.split()[0] if line.split() else ""
        base = name.removesuffix(".service")
        if PHP_FPM.match(base):
            units.append(base)
    return sorted(units, key=lambda u: [int(x) for x in re.findall(r"\d+", u)])


def _parse_systemd_ts(raw: str) -> str | None:
    raw = raw.strip()
    if not raw or raw in ("n/a", "0"):
        return None
    try:
        # "Wed 2026-12-02 22:22:30 UTC"
        dt = datetime.strptime(" ".join(raw.split()[1:3]), "%Y-%m-%d %H:%M:%S")
        return dt.replace(tzinfo=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (ValueError, IndexError):
        return None


def known_unit(name: str) -> bool:
    return name in RESTARTABLE or name in RELOADABLE or bool(PHP_FPM.match(name))


def services() -> list[dict]:
    labels = dict(BASE_UNITS)
    php = _php_units()
    for u in php:
        labels[u] = f"PHP {u[3:].removesuffix('-fpm')} (FPM)"
    names = [u for u, _ in BASE_UNITS] + php
    unit_ids = [n if "." in n else f"{n}.service" for n in names]
    props = "Id,Description,LoadState,ActiveState,SubState,ActiveEnterTimestamp,MemoryCurrent,UnitFileState,Type"
    code, out = _run(["systemctl", "show", f"--property={props}", *unit_ids], 20)
    blocks, cur = [], {}
    for line in out.splitlines():
        if not line.strip():
            if cur:
                blocks.append(cur)
                cur = {}
            continue
        k, _, v = line.partition("=")
        cur[k] = v
    if cur:
        blocks.append(cur)

    ufw_active = None
    result = []
    seen: set[str] = set()
    for b in blocks:
        uid = b.get("Id", "")
        if b.get("LoadState") != "loaded" or uid in seen:  # mysql.service is an alias of mariadb.service
            continue
        seen.add(uid)
        name = uid.removesuffix(".service")
        active = b.get("ActiveState", "unknown")
        sub = b.get("SubState", "")
        if name == "ufw":  # a oneshot: "active (exited)" says nothing about the rules
            if ufw_active is None:
                c, o = _run(["ufw", "status"], 10)
                ufw_active = "Status: active" in o
            active, sub = ("active", "enforcing") if ufw_active else ("inactive", "disabled")
        mem = b.get("MemoryCurrent", "")
        is_php = bool(PHP_FPM.match(name))
        result.append({
            "unit": name,
            "label": labels.get(name, b.get("Description", name)),
            "description": b.get("Description", ""),
            "active": active,
            "sub": sub,
            "since": _parse_systemd_ts(b.get("ActiveEnterTimestamp", "")),
            "memory": int(mem) if mem.isdigit() else None,
            "enabled": b.get("UnitFileState", ""),
            "restartable": name in RESTARTABLE or is_php,
            "reloadable": name in RELOADABLE or is_php,
        })
    return result


# ----------------------------------------------------------------------------- logs

FILE_SOURCES = {
    "auth": ("/var/log/auth.log", "SSH and sudo logins"),
    "syslog": ("/var/log/syslog", "System log"),
    "fail2ban": ("/var/log/fail2ban.log", "fail2ban bans"),
    "ufw": ("/var/log/ufw.log", "Firewall blocks"),
    "nginx": ("/var/log/nginx/error.log", "nginx errors (server-wide)"),
    "agent": ("/var/log/sed-agent/agent.log", "SED agent requests and actions"),
    "updates": ("/var/log/unattended-upgrades/unattended-upgrades.log", "Security updates"),
}
JOURNAL_SOURCES = {"mariadb": ("mariadb", "Database (MariaDB)"), "php": ("php*-fpm", "PHP-FPM (all versions)")}
SITE_SOURCES = {
    "site-access": ("logs/nginx/access.log", "Site visits"),
    "site-error": ("logs/nginx/error.log", "Site web-server errors"),
    "site-php": ("logs/php/error.log", "Site PHP errors"),
}
TAIL_BYTES = 4 * 1024 * 1024
MAX_LINES = 1000


def log_sources() -> list[dict]:
    out = [{"id": k, "label": v[1], "per_site": False} for k, v in FILE_SOURCES.items()]
    out += [{"id": k, "label": v[1], "per_site": False} for k, v in JOURNAL_SOURCES.items()]
    out += [{"id": k, "label": v[1], "per_site": True} for k, v in SITE_SOURCES.items()]
    return out


def _tail_file(path: str) -> tuple[list[str], bool]:
    size = os.path.getsize(path)
    with open(path, "rb") as fh:
        start = max(0, size - TAIL_BYTES)
        fh.seek(start)
        data = fh.read()
    text = data.decode("utf-8", errors="replace")
    lines = text.splitlines()
    if start > 0 and lines:
        lines = lines[1:]  # the first one is cut
    return lines, start > 0


def _latest_rotated(path: str) -> str | None:
    folder, base = os.path.split(path)
    try:
        names = [n for n in os.listdir(folder) if n.startswith(base) and n != base and not n.endswith((".gz", ".xz", ".zst"))]
    except OSError:
        return None
    if not names:
        return None
    names.sort(key=lambda n: os.path.getmtime(os.path.join(folder, n)), reverse=True)
    return os.path.join(folder, names[0])


def logs(source: str, site_user: str | None, lines: int, query: str | None) -> dict:
    lines = max(10, min(int(lines or 200), MAX_LINES))
    q = (query or "").strip().lower()[:200]
    path = None
    if source in FILE_SOURCES:
        path = FILE_SOURCES[source][0]
    elif source in SITE_SOURCES:
        if not site_user:
            raise MonitorError(400, "this log needs a site")
        path = os.path.join("/home", site_user, SITE_SOURCES[source][0])
    elif source in JOURNAL_SOURCES:
        unit = JOURNAL_SOURCES[source][0]
        code, out = _run(["journalctl", "-u", unit, "-n", str(5000 if q else lines), "--no-pager", "-o", "short-iso"], 30)
        all_lines = [l for l in out.splitlines() if l and not l.startswith("-- ")]
        if q:
            all_lines = [l for l in all_lines if q in l.lower()]
        picked = all_lines[-lines:]
        return {"source": source, "file": f"journal: {unit}", "lines": [redact(l) for l in picked], "matched": len(all_lines), "truncated": False, "rotated_from": None}
    else:
        raise MonitorError(400, "unknown log source")

    rotated_from = None
    if not os.path.isfile(path):
        raise MonitorError(404, "that log file does not exist on the server")
    all_lines, truncated = _tail_file(path)
    if not all_lines:  # rotated a moment ago: show the previous file instead
        prev = _latest_rotated(path)
        if prev:
            all_lines, truncated = _tail_file(prev)
            rotated_from = os.path.basename(prev)
    if q:
        all_lines = [l for l in all_lines if q in l.lower()]
    picked = all_lines[-lines:]
    st = os.stat(path)
    return {
        "source": source,
        "file": path,
        "size": st.st_size,
        "modified": _iso(st.st_mtime),
        "lines": [redact(l)[:2000] for l in picked],
        "matched": len(all_lines),
        "truncated": truncated,
        "rotated_from": rotated_from,
    }


# ----------------------------------------------------------------------------- security

AUTH_TS = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})")
FAILED = re.compile(r"(?:Failed password for (?:invalid user )?(\S+)|Invalid user (\S*)) from (\S+)")
ACCEPTED = re.compile(r"Accepted (\S+) for (\S+) from (\S+)")


def _fail2ban() -> list[dict]:
    code, out = _run(["fail2ban-client", "status"], 15)
    m = re.search(r"Jail list:\s*(.*)", out)
    jails = [j.strip() for j in (m.group(1).split(",") if m else []) if j.strip()]
    result = []
    for jail in jails:
        c, o = _run(["fail2ban-client", "status", jail], 15)

        def num(label: str) -> int:
            mm = re.search(label + r":\s*(\d+)", o)
            return int(mm.group(1)) if mm else 0

        bl = re.search(r"Banned IP list:\s*(.*)", o)
        result.append({
            "jail": jail,
            "currently_failed": num("Currently failed"),
            "total_failed": num("Total failed"),
            "currently_banned": num("Currently banned"),
            "total_banned": num("Total banned"),
            "banned_ips": (bl.group(1).split() if bl else [])[:200],
        })
    return result


def _ssh_activity() -> dict:
    path = "/var/log/auth.log"
    since = datetime.now(timezone.utc) - timedelta(hours=24)
    failed = 0
    by_ip: dict[str, int] = {}
    users: dict[str, int] = {}
    accepted = []
    try:
        lines, _ = _tail_file(path)
    except OSError:
        lines = []
    for line in lines:
        m = AUTH_TS.match(line)
        if not m:
            continue
        try:
            ts = datetime.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        a = ACCEPTED.search(line)
        if a:
            accepted.append({"time": ts.strftime("%Y-%m-%dT%H:%M:%SZ"), "method": a.group(1), "user": a.group(2), "ip": a.group(3)})
            continue
        if ts < since:
            continue
        f = FAILED.search(line)
        if f:
            failed += 1
            ip = f.group(3)
            user = f.group(1) or f.group(2) or "?"
            by_ip[ip] = by_ip.get(ip, 0) + 1
            users[user] = users.get(user, 0) + 1
    top = sorted(by_ip.items(), key=lambda kv: kv[1], reverse=True)[:10]
    top_users = sorted(users.items(), key=lambda kv: kv[1], reverse=True)[:10]
    return {
        "failed_24h": failed,
        "top_ips": [{"ip": ip, "attempts": n} for ip, n in top],
        "top_users": [{"user": u, "attempts": n} for u, n in top_users],
        "recent_logins": accepted[-10:][::-1],
    }


def _sshd_settings() -> dict:
    code, out = _run(["sshd", "-T"], 15)
    kv = {}
    for line in out.splitlines():
        k, _, v = line.partition(" ")
        kv[k] = v.strip()
    return {
        "port": kv.get("port"),
        "permit_root_login": kv.get("permitrootlogin"),
        "password_authentication": kv.get("passwordauthentication"),
    }


def _firewall() -> dict:
    code, out = _run(["ufw", "status", "numbered"], 15)
    active = "Status: active" in out
    rules = []
    for line in out.splitlines():
        m = re.match(r"^\[\s*(\d+)\]\s+(.*)$", line)
        if m:
            rules.append(re.sub(r"\s{2,}", "  ", m.group(2)).strip())
    return {"active": active, "rules": rules}


def security() -> dict:
    sshd = _sshd_settings()
    advice = []
    if sshd.get("password_authentication") == "yes":
        advice.append("SSH accepts passwords. Key-only login (PasswordAuthentication no) stops password guessing.")
    if sshd.get("permit_root_login") == "yes":
        advice.append("root can log in over SSH with a password. Use 'prohibit-password' (keys only) or a separate admin user.")
    return {"fail2ban": _fail2ban(), "ssh": {**_ssh_activity(), "settings": sshd}, "firewall": _firewall(), "advice": advice}


# ----------------------------------------------------------------------------- per-site stats

ACCESS = re.compile(r'^(\S+) \S+ \S+ \[([^\]]+)\] "[^"]*" (\d{3}) (\d+|-)')
_du_cache: dict[str, tuple[float, int | None]] = {}
_stats_cache: dict[str, tuple[float, dict]] = {}
DU_TTL = 1800
STATS_TTL = 60


def _du(path: str) -> int | None:
    hit = _du_cache.get(path)
    if hit and time.time() - hit[0] < DU_TTL:
        return hit[1]
    code, out = _run(["du", "-sb", path], 25)
    size = int(out.split()[0]) if code == 0 and out.split() and out.split()[0].isdigit() else None
    _du_cache[path] = (time.time(), size)
    return size


def _access_stats(path: str) -> dict:
    hit = _stats_cache.get(path)
    if hit and time.time() - hit[0] < STATS_TTL:
        return hit[1]
    stats = {"requests": 0, "status_2xx": 0, "status_3xx": 0, "status_4xx": 0, "status_5xx": 0, "bytes": 0, "visitors": 0, "last_request": None}
    ips: set[str] = set()
    try:
        lines, truncated = _tail_file(path)
    except OSError:
        lines, truncated = [], False
    for line in lines:
        m = ACCESS.match(line)
        if not m:
            continue
        stats["requests"] += 1
        code = m.group(3)[0]
        key = f"status_{code}xx"
        if key in stats:
            stats[key] += 1
        if m.group(4).isdigit():
            stats["bytes"] += int(m.group(4))
        ips.add(m.group(1))
        stats["last_request"] = m.group(2)
    stats["visitors"] = len(ips)
    stats["partial"] = truncated
    _stats_cache[path] = (time.time(), stats)
    return stats


def site_stats(sites: list[dict]) -> list[dict]:
    """sites: the agent's site views (domain, user, root, ssl). Traffic covers the
    current access log, which CloudPanel rotates daily (so: today)."""
    out = []
    for s in sites:
        home = os.path.join("/home", s["user"])
        out.append({
            "domain": s["domain"],
            "disk_bytes": _du(s["root"]),
            "traffic": _access_stats(os.path.join(home, "logs/nginx/access.log")),
        })
    return out


# ----------------------------------------------------------------------------- actions

_action_lock = threading.Lock()


def _unit_state(unit: str) -> dict:
    code, out = _run(["systemctl", "show", "--property=ActiveState,SubState", f"{unit}.service"], 10)
    kv = dict(line.partition("=")[::2] for line in out.splitlines() if "=" in line)
    return {"active": kv.get("ActiveState"), "sub": kv.get("SubState")}


def _nginx_test(unit: str) -> None:
    binary = "/usr/sbin/nginx"
    if unit == "clp-nginx":
        return  # CloudPanel's own nginx: its unit runs its own config test
    code, out = _run([binary, "-t"], 30)
    if code != 0:
        raise MonitorError(409, "nginx's configuration test failed, so it was not touched: " + out[-400:])


def run_action(action: str, target: str | None) -> dict:
    """The fixed maintenance actions. Returns a result dict; raises MonitorError."""
    target = (target or "").strip()
    if not _action_lock.acquire(blocking=False):
        raise MonitorError(409, "another action is still running on the server")
    try:
        if action in ("service.restart", "service.reload"):
            if not known_unit(target):
                raise MonitorError(400, "that service can't be restarted from the LMS")
            reload = action == "service.reload"
            if reload and not (target in RELOADABLE or PHP_FPM.match(target)):
                raise MonitorError(400, "that service can't be reloaded; restart it instead")
            if target in ("nginx", "clp-nginx"):
                _nginx_test(target)
            code, out = _run(["systemctl", "reload" if reload else "restart", f"{target}.service"], 120)
            state = _unit_state(target)
            ok = code == 0 and state.get("active") == "active"
            return {"ok": ok, "message": ("done" if ok else (out[-400:] or "the service did not come back")), "state": state}

        if action == "f2b.unban":
            try:
                ip = str(ipaddress.ip_address(target))
            except ValueError:
                raise MonitorError(400, "not an IP address")
            code, out = _run(["fail2ban-client", "unban", ip], 30)
            return {"ok": code == 0, "message": out[-300:] or "unbanned"}

        if action == "server.reboot":
            code, out = _run(["systemd-run", "--unit=sed-agent-reboot", "--on-active=15", "/bin/systemctl", "reboot"], 15)
            if code != 0:
                raise MonitorError(502, "could not schedule the reboot: " + out[-300:])
            return {"ok": True, "message": "The server reboots in 15 seconds and is usually back within 2 minutes.", "scheduled_in_s": 15}

        if action == "updates.install":
            unit = f"sed-agent-updates-{int(time.time())}"
            script = "apt-get update -q && unattended-upgrade -v"
            code, out = _run(["systemd-run", f"--unit={unit}", "--collect", "/bin/sh", "-c", script], 15)
            if code != 0:
                raise MonitorError(502, "could not start the updates: " + out[-300:])
            return {"ok": True, "message": "Security updates are installing in the background. Follow them in Logs → Security updates.", "job": unit}

        raise MonitorError(400, "unknown action")
    finally:
        _action_lock.release()

