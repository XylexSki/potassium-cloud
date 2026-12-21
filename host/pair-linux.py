#!/usr/bin/env python3
"""Link this Linux PC to your Potassium Cloud account and start the tunnel.

Run as root on the PC that has Sunshine and moonlight-web-stream:
    sudo python3 pair-linux.py --site https://cloud.example.com --moonlight-dir /opt/moonlight-web

It makes a new SSH key, asks for the one-time code from the website, shows which account the
code belongs to, and only links after you type YES. Then it sets moonlight-web-stream to listen
on 127.0.0.1 only and starts an outbound SSH tunnel. No inbound port is opened on this PC.
"""
import argparse, json, os, re, subprocess, sys, urllib.request, urllib.error

ap = argparse.ArgumentParser()
ap.add_argument("--site", required=True, help="the website, e.g. https://cloud.example.com")
ap.add_argument("--moonlight-dir", required=True, help="folder that contains web-server")
ap.add_argument("--dir", default="/etc/potassium-cloud-host", help="where the key and settings are kept")
ap.add_argument("--no-systemd", action="store_true", help="don't install services; print the tunnel command")
ap.add_argument("--allow-http", action="store_true", help="development only")
args = ap.parse_args()

site = args.site.rstrip("/")
if not (site.startswith("https://") or args.allow_http):
    sys.exit("The website must start with https://")
if not args.no_systemd and os.geteuid() != 0:
    sys.exit("Run this with sudo.")
web_server = os.path.join(args.moonlight_dir, "web-server")
if not os.access(web_server, os.X_OK):
    sys.exit(f"web-server not found in {args.moonlight_dir}")


def post(path, body):
    req = urllib.request.Request(site + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:  # certificate is checked by default
            return json.load(r)
    except urllib.error.HTTPError as e:
        try:
            msg = json.load(e).get("error")
        except Exception:
            msg = None
        sys.exit(f"The website said: {msg or e}")


os.makedirs(args.dir, mode=0o700, exist_ok=True)
os.chmod(args.dir, 0o700)
key = os.path.join(args.dir, "tunnel_key")
for f in (key, key + ".pub"):
    if os.path.exists(f):
        os.remove(f)  # a fresh key for every link, so an old link's key never works again
subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "potassium-cloud", "-f", key], check=True)
public_key = open(key + ".pub").read().strip()

code = input("Pairing code from the website: ").strip()
name = re.sub(r"[^A-Za-z0-9._-]", "", os.uname().nodename)[:64] or "linux-pc"
claim = post("/api/pair/claim", {"code": code, "name": name, "publicKey": public_key})
print(f"\nThis PC ({claim['name']}) will be linked to the account: {claim['account']}")
print(f"Key fingerprint: {claim['fingerprint']}")
if input("Is that your account? Type YES to link: ").strip() != "YES":
    sys.exit("Not linked. The code can't be used again; make a new one if you want to retry.")
cfg = post("/api/pair/confirm", {"claimToken": claim["claimToken"]})

t = cfg["tunnel"]
checks = [
    re.fullmatch(r"[a-z2-7]{24}", cfg["machineId"]),
    re.fullmatch(r"[A-Za-z0-9.-]{1,253}", t["host"]),
    re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", t["user"]),
    re.fullmatch(r"ssh-ed25519 [A-Za-z0-9+/]{68}", t["hostKey"] or ""),
    isinstance(t["port"], int) and isinstance(t["remotePort"], int),
]
if not all(checks):
    sys.exit("The website sent settings this script doesn't trust (is TUNNEL_HOST_KEY set on the server?).")

known = os.path.join(args.dir, "known_hosts")
with open(known, "w") as f:  # pin the server's key: the tunnel refuses any other server
    f.write(f"{t['host'] if t['port'] == 22 else '[%s]:%d' % (t['host'], t['port'])} {t['hostKey']}\n")

# moonlight-web-stream: only reachable from this PC, under this PC's path, trusting the user name the website sends.
conf_path = os.path.join(args.moonlight_dir, "server", "config.json")
if not os.path.exists(conf_path):
    subprocess.run([web_server, "config", "generate"], cwd=args.moonlight_dir, check=True, stdout=subprocess.DEVNULL)
conf = json.load(open(conf_path))
ws = conf.setdefault("web_server", {})
ws["bind_address"] = "127.0.0.1:8080"
ws["url_path_prefix"] = cfg["pathPrefix"]
ws["session_cookie_secure"] = True
ws["first_login_create_admin"] = False
ws["forwarded_header"] = {"username_header": cfg["forwardedUserHeader"], "auto_create_missing_user": True, "ignore_case": False}
with open(conf_path, "w") as f:
    json.dump(conf, f, indent=2)

ssh_cmd = ["/usr/bin/ssh", "-N", "-T", "-i", key, "-p", str(t["port"]),
           "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes",
           "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
           "-o", "StrictHostKeyChecking=yes", "-o", f"UserKnownHostsFile={known}",
           "-R", f"127.0.0.1:{t['remotePort']}:127.0.0.1:8080", f"{t['user']}@{t['host']}"]

if args.no_systemd:
    print("\nLinked. Start moonlight-web-stream, then run the tunnel:\n" + " ".join(ssh_cmd))
    sys.exit(0)

run_as = os.environ.get("SUDO_USER") or "root"
units = {
    "potassium-moonlight.service": f"""[Unit]
Description=moonlight-web-stream for Potassium Cloud
After=network-online.target
[Service]
User={run_as}
WorkingDirectory={args.moonlight_dir}
ExecStart={web_server}
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
""",
    "potassium-tunnel.service": f"""[Unit]
Description=Potassium Cloud outbound tunnel
After=network-online.target
Wants=network-online.target
[Service]
ExecStart={" ".join(ssh_cmd)}
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
""",
}
for unit, text in units.items():
    with open(f"/etc/systemd/system/{unit}", "w") as f:
        f.write(text)
subprocess.run(["systemctl", "daemon-reload"], check=True)
subprocess.run(["systemctl", "enable", "--now", *units], check=True)
subprocess.run(["systemctl", "restart", *units], check=True)
print("\nDone. This PC should show as Online on the website within a minute.")
print("First time only: open the PC from the website on this machine, click it, and enter the PIN in Sunshine (https://localhost:47990).")
