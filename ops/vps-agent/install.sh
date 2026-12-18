#!/bin/bash
# Install or update the SED VPS agent on the CloudPanel VPS. Run as root from this folder.
# Idempotent: keeps the existing token. Prints no secrets.
set -euo pipefail
cd "$(dirname "$0")"
install -d -m 755 /opt/sed-agent
install -m 755 sed_agent.py /opt/sed-agent/sed_agent.py
install -m 644 sed_monitor.py /opt/sed-agent/sed_monitor.py
install -d -m 700 /etc/sed-agent /var/log/sed-agent /var/backups/sed-agent
if [ ! -f /etc/sed-agent/config.json ]; then
  # the server's public addresses: a site gets SSL once its DNS points only at these
  umask 077
  python3 - <<'PY'
import json, secrets, subprocess
ips = [l.split()[3].split("/")[0] for l in subprocess.run(["ip", "-o", "addr", "show", "scope", "global"],
       capture_output=True, text=True, check=True).stdout.splitlines()]
cfg = {"token": secrets.token_urlsafe(48), "listen": "127.0.0.1:8721", "server_ips": ips,
       "protected": ["web.dmviral.com", "vpsapi.dmviral.com"]}
with open("/etc/sed-agent/config.json", "w") as fh:
    json.dump(cfg, fh, indent=1)
print("config created (token generated); server_ips:", ", ".join(ips))
PY
fi
install -m 644 sed-agent.service /etc/systemd/system/sed-agent.service
install -m 644 sed-agent-ssl.service /etc/systemd/system/sed-agent-ssl.service
install -m 644 sed-agent-ssl.timer /etc/systemd/system/sed-agent-ssl.timer
python3 -m py_compile /opt/sed-agent/sed_agent.py /opt/sed-agent/sed_monitor.py
systemctl daemon-reload
systemctl enable --now sed-agent.service sed-agent-ssl.timer >/dev/null
systemctl restart sed-agent.service
sleep 1
curl -fsS http://127.0.0.1:8721/v1/health && echo
