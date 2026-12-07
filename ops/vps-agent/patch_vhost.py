import sqlite3, sys
DOMAIN = "vpsapi.dmviral.com"
ALLOW = ("  # SED: agent API only from the LMS server (Hostinger), this VPS and the office\n"
         "  allow 76.13.203.71;\n  allow 162.35.104.34;\n  allow 153.117.33.27;\n  deny all;\n"
         "  client_max_body_size 1600m;\n")
def patch(text):
    if "# SED: agent API" in text:
        return text
    anchor = f"server_name {DOMAIN};\n"
    assert anchor in text, "server_name line not found"
    text = text.replace(anchor, anchor + ALLOW, 1)
    old = "proxy_http_version 1.1;\n"
    assert old in text, "proxy block not found"
    return text.replace(old, old + "    proxy_request_buffering off;\n", 1)
conf = f"/etc/nginx/sites-enabled/{DOMAIN}.conf"
with open(conf) as fh: c = fh.read()
with open(conf, "w") as fh: fh.write(patch(c))
db = sqlite3.connect("/home/clp/htdocs/app/data/db.sq3")
(t,) = db.execute("select vhost_template from site where domain_name=?", (DOMAIN,)).fetchone()
db.execute("update site set vhost_template=? where domain_name=?", (patch(t), DOMAIN)); db.commit()
print("patched")
