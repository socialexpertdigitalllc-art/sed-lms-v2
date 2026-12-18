# SED VPS agent

The small API the LMS uses to host live client sites on the CloudPanel VPS
(InterServer KVM, `162.35.104.34`). It does for the VPS what the Hostinger and
DirectAdmin APIs already do for the LMS.

| Where a site lives | Who serves it | How the LMS reaches it |
|---|---|---|
| Staging: `*.dmviral.com` | InterServer DirectAdmin | DirectAdmin API (unchanged) |
| Live domains on the VPS | CloudPanel on the VPS | this agent, at `https://vpsapi.dmviral.com` |
| Live domains still on Hostinger | Hostinger | Hostinger API (unchanged) |

New live sites go to the VPS (`LIVE_HOSTING_TARGET`, default `vps` once the
agent is configured). Sites already on Hostinger keep working there with every
LMS feature. A domain that is on **both** hosts while it moves is handled on
whichever server its DNS points at. See `lib/vps/route.ts`.

## What the LMS does through it

- **Go-live** (deployments board Transfer button, the v2 generation transfer,
  the domain pipeline):
  1. creates a static CloudPanel site;
  2. deploys the staging files;
  3. points the domain's DNS at the VPS. On Cloudflare that is an apex A record
     plus a `www` CNAME, unproxied; on Hostinger DNS it is the same records.
     MX and TXT records are left alone.
  4. issues a Let's Encrypt certificate.
- **AI Developer, upload, restore and download**: whole-site zips (`archive`).
- **SED CMS**: single files with the same atomic write as on Hostinger. The CMS
  uploads to a temp file outside the web root (`~tmp/…`), checks its size and
  sha256, then renames it over the live file in one call.
- **Deployments board**: lists the VPS's sites in the Live tab, and takes
  static sites down.

Only **static** sites are written or deleted. WordPress, PHP and Node sites on
the VPS are refused and managed in CloudPanel.

## Safety

- **Network:** the agent listens on `127.0.0.1:8721` only. nginx (the
  CloudPanel reverse-proxy site `vpsapi.dmviral.com`, with a Let's Encrypt
  certificate) admits only these IPs:
  - `76.13.203.71` (the LMS server on Hostinger);
  - `162.35.104.34` (the VPS itself);
  - `153.117.33.27` (the office).
- **Token:** every call needs `Authorization: Bearer <token>`. The token lives in
  `/etc/sed-agent/config.json` (root only). Copy it server to server into the
  LMS's `VPS_AGENT_TOKEN`.
- **Paths:** they never leave a site's web root. `..`, absolute paths, symlinks,
  and zip entries that escape the root are all refused.
- **Backups:** a site is backed up to `/var/backups/sed-agent/<domain>/` before it
  is replaced or deleted. The last 5 backups are kept.
- **Protected sites:** `web.dmviral.com` (the CloudPanel login) and
  `vpsapi.dmviral.com` can't be touched.
- **New site users:** their passwords go only to `/root/clp-credentials.txt`.
- **Log:** every request is logged as JSON lines in `/var/log/sed-agent/agent.log`.

## Install or update (as root on the VPS)

```bash
# from this folder, copied to the VPS (e.g. /root/sed-agent-src)
bash install.sh          # idempotent; keeps the existing token
```

It installs `/opt/sed-agent/sed_agent.py` and creates the config with a new
token the first time. It also installs and enables two systemd units:

- `sed-agent.service`, the API;
- `sed-agent-ssl.timer`, which runs every 2 minutes. It issues Let's Encrypt
  certificates for sites whose DNS now points at the VPS.

### How SSL is issued (1.2.0)

- **DNS check:** "does it point here" walks the DNS from the root (`dig +trace`), the way Let's Encrypt does.
  - It never asks the VPS's own resolver first, because that resolver caches "no such domain" for a just-bought domain for up to 30 minutes. This is what left reliableadjustersllc.com and ahomeformellc.com waiting.
  - If the trace fails, it falls back to 1.1.1.1/8.8.8.8, then to the system resolver.
- **Waiting:** `POST /v1/sites/{d}/ssl?wait=N` (max 60) watches for the DNS for up to N seconds before answering `waiting_for_dns`. A record the LMS has just created shows up in seconds.
- **Locking:** one issuance per domain at a time across the API and the timer (`/var/lib/sed-agent/ssl-<domain>.lock`).
- **After a refusal:** the next try waits 2, 5, 15, then 30 minutes (`/var/lib/sed-agent/ssl-failures.json`). Let's Encrypt allows 5 failed validations per name per hour.
- **Uploads:** an uploaded zip whose files all sit in one top folder (DirectAdmin's `public_html/…`) is unwrapped, so the site lands in the web root.

### The nginx front (done once, 2026-12-08)

1. Cloudflare record: `vpsapi.dmviral.com A 162.35.104.34`, DNS only.
2. Create the site:
   `clpctl site:add:reverse-proxy --domainName=vpsapi.dmviral.com --reverseProxyUrl=http://127.0.0.1:8721 --siteUser=vpsapi --siteUserPassword=…`
3. Add the allowlist, `client_max_body_size 1600m;` and
   `proxy_request_buffering off;`. They must go in **both** files:
   - `/etc/nginx/sites-enabled/vpsapi.dmviral.com.conf`;
   - CloudPanel's sqlite `site.vhost_template`, otherwise CloudPanel would drop
     them when it rewrites the vhost.

   This was done by `patch_vhost.py` in `/root/sed-agent-src`.
4. Issue the certificate:
   `clpctl lets-encrypt:install:certificate --domainName=vpsapi.dmviral.com`.

## Check it

```bash
SED_AGENT_TOKEN=… python3 selftest.py
```

`selftest.py` creates a throwaway site, then:

- checks every endpoint;
- checks that nginx serves the deployed files;
- checks that path tricks and zip-slip are refused;
- deletes the site.

There are two LMS-side checks:

- `tests/_vpsLiveVerify.test.ts`, the same flow through the LMS code. Run it with
  `VPS_LIVE=1`, `VPS_AGENT_URL` and `VPS_AGENT_TOKEN` set.
- `tests/vpsHosting.test.ts` and `tests/vpsPipeline.test.ts`, offline with fakes.

## LMS settings

```
VPS_AGENT_URL=https://vpsapi.dmviral.com
VPS_AGENT_TOKEN=<from /etc/sed-agent/config.json>
# VPS_SERVER_IP=162.35.104.34
# LIVE_HOSTING_TARGET=vps            # or hostinger to keep new sites on Hostinger
```

## If the office or LMS IP changes

Edit the `allow` lines in both places listed under "The nginx front" (step 3),
then run `nginx -t && systemctl reload nginx`.
