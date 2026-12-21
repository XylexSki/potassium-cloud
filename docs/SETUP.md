# Setup guide

Values in **CAPITALS** like `CLOUD.EXAMPLE.COM` or `YOUR-GITHUB-USER` are placeholders. Only you can supply them (**OPERATOR** values). Nothing here is a real credential or domain.

Contents:
1. [How it works](#1-how-it-works)
2. [Prerequisites](#2-prerequisites)
3. [Local development](#3-local-development)
4. [Production server (VPS)](#4-production-server-vps): domain and TLS, firewall, install, environment, database, sshd tunnel, Caddy
5. [Create your account](#5-create-your-account)
6. [Host PC: Sunshine + moonlight-web-stream + secure linking](#6-host-pc)
7. [Play from a Chromebook](#7-play-from-a-chromebook)
8. [Backups](#8-backups)
9. [Updates](#9-updates)
10. [Unlinking PCs and disabling accounts](#10-unlinking-pcs-and-disabling-accounts)
11. [Troubleshooting](#11-troubleshooting)

---

## 1. How it works

```
Chromebook ──HTTPS──► your VPS (Caddy ► Potassium Cloud) ──► SSH tunnel ──► home PC (moonlight-web-stream ► Sunshine)
```

- Signing in and linking a PC **don't** make the PC reachable on their own. The tunnel does. The home PC opens an **outbound** SSH connection to your VPS and keeps it open. The VPS sends stream traffic back through it.
- Your home router needs **no open ports**, and Sunshine's admin page stays private on the PC.
- You need a server with a public IP address (a small Linux VPS) and a domain name with **two** host names pointing to it: one for the website (e.g. `CLOUD.EXAMPLE.COM`) and one for streams (e.g. `STREAM.EXAMPLE.COM`).
- Latency: video goes home PC → VPS → Chromebook. Pick a VPS close to home. The WebSocket transport (TCP) adds some delay compared with Moonlight's native apps. See [section 7](#7-play-from-a-chromebook) for the WebRTC option.

What was tested and what wasn't is listed in the README under "What was verified".

## 2. Prerequisites

| Where | What |
|---|---|
| VPS | Ubuntu 24.04 (other Linux works, but the commands below are for Ubuntu). 1 vCPU and 1 GB RAM are enough. A public IPv4 address. |
| Domain | A domain you control (OPERATOR). Two DNS **A** records → the VPS's IP. |
| Email | An SMTP account that can send mail (OPERATOR), for verification and reset links. |
| Home PC | Windows 10 (1809+) or 11 with the built-in OpenSSH Client, or Linux with `ssh`, `python3`, systemd. A GPU that Sunshine supports. |
| Chromebook | Current Chrome (ChromeOS keeps it updated). |
| Your phone | An authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Bitwarden…). |

## 3. Local development

Needs Node.js **22.13 or newer** (`node --version`).

```bash
git clone https://github.com/YOUR-GITHUB-USER/potassium-cloud.git
```

```bash
cd potassium-cloud
```

```bash
npm install
```

```bash
cp .env.example .env
```

Generate a secret and put it in `.env` as `APP_SECRET=...`:

```bash
openssl rand -base64 32
```

Start the server:

```bash
npm run dev
```

Open http://localhost:3000. Chrome sends `*.localhost` to your own computer, so the stream site works at http://stream.localhost:3000 without any setup. Emails (verification links) are printed in the terminal because `SMTP_URL` is empty.

Checks to run before every commit:

```bash
npm run check
```

That runs ESLint, the test suite (`node --test`) and `npm audit` on runtime dependencies. There's no build step: the code is plain JavaScript that Node runs directly.

**Database setup:** none by hand. The SQLite file is created at `DATABASE_PATH` (default `data/potassium.db`), and the numbered SQL files in `src/migrations/` are applied automatically at start. `npm run migrate` applies them without starting the server.

## 4. Production server (VPS)

Run these as a user with `sudo`.

### 4.1 Domain and TLS

At your DNS provider, create two **A** records pointing to the VPS's public IP:

- `CLOUD.EXAMPLE.COM` → `YOUR-VPS-IP`
- `STREAM.EXAMPLE.COM` → `YOUR-VPS-IP`

Caddy (step 4.7) gets free TLS certificates from Let's Encrypt and renews them automatically. Ports 80 and 443 must be reachable for that.

### 4.2 Firewall

Only SSH, HTTP and HTTPS are opened. Nothing else gets an inbound rule.

```bash
sudo ufw allow OpenSSH
```

```bash
sudo ufw allow 80/tcp
```

```bash
sudo ufw allow 443/tcp
```

```bash
sudo ufw enable
```

Cloud providers also have their own firewall (Oracle "Security List", AWS "Security Group", etc.). Allow TCP 22, 80 and 443 there too. Oracle's Ubuntu images also ship iptables rules that block 80/443 even after `ufw allow`. See Oracle's docs for opening them.

Admin SSH: use key login only. In `/etc/ssh/sshd_config`, set `PasswordAuthentication no` once your key works.

### 4.3 Install software

```bash
sudo apt update
```

```bash
sudo apt install -y caddy git sqlite3 unattended-upgrades
```

Node.js 22 from NodeSource (Ubuntu's own `nodejs` package is too old). Download the script, read it, then run it:

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource_setup.sh
```

```bash
less /tmp/nodesource_setup.sh
```

```bash
sudo bash /tmp/nodesource_setup.sh
```

```bash
sudo apt install -y nodejs
```

```bash
node --version
```

It must print `v22.13.0` or newer.

### 4.4 Users, folders and code

Two system accounts: `potassium` runs the app, and `potassium-tunnel` is the SSH account the home PCs connect to (no shell, no password).

```bash
sudo useradd --system --home-dir /var/lib/potassium-cloud --shell /usr/sbin/nologin potassium
```

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin potassium-tunnel
```

```bash
sudo usermod -p '*' potassium-tunnel
```

```bash
sudo install -d -o potassium -g potassium -m 700 /var/lib/potassium-cloud
```

```bash
sudo install -d -o root -g potassium -m 750 /etc/potassium-cloud
```

The code must be owned by root, because sshd refuses to run a key-lookup script that other users can change:

```bash
sudo git clone https://github.com/YOUR-GITHUB-USER/potassium-cloud.git /opt/potassium-cloud
```

```bash
cd /opt/potassium-cloud && sudo npm ci --omit=dev
```

### 4.5 Environment configuration

```bash
sudo cp /opt/potassium-cloud/.env.example /etc/potassium-cloud/env
```

```bash
sudo chown root:potassium /etc/potassium-cloud/env && sudo chmod 640 /etc/potassium-cloud/env
```

Get the two generated values first.

The secret:

```bash
openssl rand -base64 32
```

The VPS's SSH host key, which PCs will pin:

```bash
cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub
```

Then edit the file:

```bash
sudo nano /etc/potassium-cloud/env
```

Set these lines (everything in capitals is yours):

```ini
NODE_ENV=production
APP_ORIGIN=https://CLOUD.EXAMPLE.COM
STREAM_ORIGIN=https://STREAM.EXAMPLE.COM
APP_SECRET=OUTPUT-OF-OPENSSL-RAND
PORT=3000
BIND_ADDRESS=127.0.0.1
TRUST_PROXY=1
DATABASE_PATH=/var/lib/potassium-cloud/potassium.db
SMTP_URL=smtps://SMTP-USER:SMTP-PASSWORD@SMTP.EXAMPLE.COM:465
MAIL_FROM=Potassium Cloud <NO-REPLY@EXAMPLE.COM>
TUNNEL_SSH_HOST=CLOUD.EXAMPLE.COM
TUNNEL_SSH_PORT=22
TUNNEL_SSH_USER=potassium-tunnel
TUNNEL_HOST_KEY=ssh-ed25519 OUTPUT-OF-THE-CUT-COMMAND
TUNNEL_PORT_BASE=20000
TUNNEL_PORT_MAX=29999
```

Keep a copy of `APP_SECRET` in a password manager. If it's lost, two-step secrets can't be decrypted and every user has to be reset with `reset-mfa`.

In production the app refuses to start if a setting is unsafe: http origins, a short secret, the same host name for both origins, a missing SMTP_URL or a missing TUNNEL_HOST_KEY.

### 4.6 Database and app service

Create the database now (the service would also do it at start):

```bash
cd /opt/potassium-cloud && sudo -u potassium node --disable-warning=ExperimentalWarning --env-file=/etc/potassium-cloud/env src/db.js
```

```bash
sudo cp /opt/potassium-cloud/deploy/potassium-cloud.service /etc/systemd/system/
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now potassium-cloud
```

```bash
systemctl status potassium-cloud --no-pager
```

### 4.7 The SSH tunnel endpoint (sshd)

This makes sshd look up the `potassium-tunnel` account's keys in the app database. Each linked PC's key may only open **its own** port on the VPS's 127.0.0.1. No shell and no other forwarding are allowed. Other SSH users aren't affected.

If you changed `DATABASE_PATH` or `TUNNEL_PORT_BASE`, edit the `AuthorizedKeysCommand` line in the file first so the two values match.

```bash
sudo cp /opt/potassium-cloud/deploy/sshd-potassium-tunnel.conf /etc/ssh/sshd_config.d/potassium-tunnel.conf
```

```bash
sudo sshd -t && sudo systemctl reload ssh
```

Check that it applies only to the tunnel account:

```bash
sudo sshd -T -C user=potassium-tunnel,host=x,addr=127.0.0.1 | grep -iE "authorizedkeyscommand |allowtcpforwarding|forcecommand"
```

### 4.8 Caddy (HTTPS)

```bash
sudo cp /opt/potassium-cloud/deploy/Caddyfile /etc/caddy/Caddyfile
```

```bash
sudo nano /etc/caddy/Caddyfile
```

Replace `cloud.example.com, stream.example.com` with your two names, then:

```bash
sudo systemctl reload caddy
```

```bash
curl https://CLOUD.EXAMPLE.COM/healthz
```

It prints `ok`. The first request can take a few seconds while the certificate is issued.

## 5. Create your account

1. Open `https://CLOUD.EXAMPLE.COM` → **Create account**. Use a password of 12 characters or more (a password manager helps).
2. Open the link in the email → **Confirm email** → sign in.
3. Go to **Security** → enter your password → **Turn on**. Scan the QR code with your authenticator app, type the 6-digit code, and **save the 10 recovery codes** somewhere safe.

You can't link or open PCs until two-step sign-in is on.

## 6. Host PC

### 6.1 Sunshine

1. Install Sunshine from https://github.com/LizardByte/Sunshine/releases.
2. On that PC, open https://localhost:47990 and create Sunshine's admin user name and password (OPERATOR values, kept on this PC only).
3. Don't forward any ports for Sunshine on your router, and don't open its ports in the firewall for this setup.

### 6.2 moonlight-web-stream

Windows: download `moonlight-web-x86_64-pc-windows-gnu.zip` from https://github.com/MrCreativ3001/moonlight-web-stream/releases/latest and unzip it to, for example, `C:\moonlight-web`. The folder that holds `web-server.exe` is then `C:\moonlight-web\package`.

Linux: download `moonlight-web-x86_64-unknown-linux-gnu.tar.gz` from the same page and extract it, for example to `/opt/moonlight-web`.

You don't need to configure it. The link script does that.

### 6.3 Check the OpenSSH Client (Windows)

In PowerShell:

```powershell
Get-WindowsCapability -Online -Name OpenSSH.Client*
```

If it shows `NotPresent`, install it (as administrator):

```powershell
Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0
```

### 6.4 Link the PC to your account (secure pairing)

1. On the website: **My PCs** → **Link a PC**. A one-time code appears. It works once and expires in 10 minutes.
2. On the home PC, open **PowerShell as administrator** and run the two lines the page shows. They look like this:

```powershell
Invoke-WebRequest https://CLOUD.EXAMPLE.COM/host/pair-windows.ps1 -OutFile $env:TEMP\pair-windows.ps1
```

```powershell
powershell -ExecutionPolicy Bypass -File $env:TEMP\pair-windows.ps1 -Site https://CLOUD.EXAMPLE.COM -MoonlightDir "C:\moonlight-web\package"
```

You can read the script first: open `https://CLOUD.EXAMPLE.COM/host/pair-windows.ps1` in a browser. It's the same file as `host/pair-windows.ps1` in this repository.

3. Type the code when asked. The script shows the account it will join (like `y***@example.com`) and the key fingerprint. Type `YES` only if it's your account.
4. The script then:
   - makes a new SSH key in `C:\ProgramData\PotassiumCloud` (readable only by SYSTEM and Administrators)
   - pins your VPS's SSH host key
   - sets moonlight-web-stream to listen on `127.0.0.1:8080` only, under the path `/m/<PC id>`, trusting the user name the website sends (`X-Potassium-User`)
   - creates two startup tasks running as SYSTEM: **Potassium Cloud moonlight** and **Potassium Cloud tunnel** (reconnects every 10 s)

It opens no firewall port and doesn't change Sunshine.

Linux PC (as root, adjust the folder):

```bash
curl -fsSLo pair-linux.py https://CLOUD.EXAMPLE.COM/host/pair-linux.py
```

```bash
sudo python3 pair-linux.py --site https://CLOUD.EXAMPLE.COM --moonlight-dir /opt/moonlight-web
```

This installs the systemd services `potassium-moonlight` and `potassium-tunnel`.

Within a minute the PC shows **Online** on **My PCs**.

### 6.5 First stream: pair moonlight-web-stream with Sunshine (once, on the home PC)

This is Moonlight's normal PIN pairing. It proves to Sunshine that moonlight-web-stream may connect. Do it on the home PC itself, because Sunshine's page is only available there.

1. On the home PC, sign in to the website → **My PCs** → **Open**.
2. In the Moonlight Web page, click the **add host** icon (monitor with +), type `127.0.0.1` (not `localhost`), and confirm.
3. Click the new host. A **PIN** appears.
4. In another tab, open https://localhost:47990 → **PIN**, enter that PIN and any device name → **Send**.
5. The host's apps appear (e.g. **Desktop**). Pairing is done and doesn't need repeating.

### 6.6 Upgrading from the old single-PC setup (v1)

The earlier `setup-windows.ps1` (commit `5cbedcc`) opened ports 80/443 on the PC and the router. Remove that so the PC has no inbound exposure. As administrator:

```powershell
Stop-Service caddy; sc.exe delete caddy
```

```powershell
Remove-NetFirewallRule -DisplayName "Potassium Cloud (Caddy)"
```

```powershell
Unregister-ScheduledTask -TaskName "Potassium Cloud" -Confirm:$false
```

Then delete the TCP 80/443 port forwards in your router's app. The new link script already replaces the old `moonlight-web-stream` task.

## 7. Play from a Chromebook

1. Open Chrome → `https://CLOUD.EXAMPLE.COM` → sign in → enter the 6-digit code.
2. **Browser check** (left menu): confirms HTTPS, WebSocket, the WebCodecs video decoder and H.264 support on this Chromebook.
3. **My PCs** → **Open** on an Online PC. The stream opens on `https://STREAM.EXAMPLE.COM/m/...`.
4. Click your PC → an app (e.g. Desktop).
5. Settings (gear icon in Moonlight Web):
   - **Data Transport:** *Auto* tries a direct WebRTC connection first and falls back to *WebSocket* through the tunnel. *WebSocket* always works through the tunnel and keeps all traffic on your VPS (best for privacy, skips the WebRTC wait). *WebRTC* only works when a direct UDP path exists.
   - **Codec:** pick **H264** if unsure. It's the most widely decoded.
   - Use fullscreen. Keyboard capture and game controllers work in fullscreen on HTTPS.
6. Keyboard: every website page works with Tab/Enter. The first Tab gives a "Skip to content" link.

## 8. Backups

Back up the database (accounts, PC links, audit log) and, **separately**, `/etc/potassium-cloud/env`, which holds `APP_SECRET`. Backups contain password hashes and encrypted two-step secrets, so keep them private.

Online backup with SQLite (safe while the app is running):

```bash
sudo install -d -o potassium -g potassium -m 700 /var/backups/potassium-cloud
```

```bash
sudo -u potassium sqlite3 /var/lib/potassium-cloud/potassium.db ".backup '/var/backups/potassium-cloud/potassium-$(date +%F).db'"
```

Daily at 03:17, keeping 14 days:

```bash
echo "17 3 * * * potassium sqlite3 /var/lib/potassium-cloud/potassium.db \".backup '/var/backups/potassium-cloud/potassium-\$(date +\\%F).db'\" && find /var/backups/potassium-cloud -name '*.db' -mtime +14 -delete" | sudo tee /etc/cron.d/potassium-cloud-backup
```

Copy backups off the VPS too.

Restore:

```bash
sudo systemctl stop potassium-cloud
```

```bash
sudo -u potassium cp /var/backups/potassium-cloud/potassium-YYYY-MM-DD.db /var/lib/potassium-cloud/potassium.db
```

```bash
sudo rm -f /var/lib/potassium-cloud/potassium.db-wal /var/lib/potassium-cloud/potassium.db-shm
```

```bash
sudo systemctl start potassium-cloud
```

On the home PC, back up the moonlight-web-stream `server` folder (`config.json`, `data.json`). It holds Sunshine pairing data.

## 9. Updates

App (migrations run automatically at start):

```bash
cd /opt/potassium-cloud && sudo git pull && sudo npm ci --omit=dev && sudo systemctl restart potassium-cloud
```

Server OS: `unattended-upgrades` installs security updates. Also run this now and then:

```bash
sudo apt update && sudo apt upgrade
```

Home PC: update Sunshine and moonlight-web-stream from their release pages. When replacing moonlight-web-stream, keep its `server` folder (or re-run the link script, which writes the config again).

## 10. Unlinking PCs and disabling accounts

**User, on the website:**

- **My PCs → Unlink.** The PC's key stops working for new tunnel logins right away, open streams close, and the PC can't be opened.
- **Security → Sign out** a device, or **Sign out all other devices**.
- **Security → Change password** signs out other devices.

**Operator, on the VPS** (`list-users`, `list-machines`, `revoke-machine`, `disable-user`, `enable-user`, `sign-out-user`, `reset-mfa`):

```bash
cd /opt/potassium-cloud && sudo -u potassium node --disable-warning=ExperimentalWarning --env-file=/etc/potassium-cloud/env bin/admin.js list-machines
```

```bash
cd /opt/potassium-cloud && sudo -u potassium node --disable-warning=ExperimentalWarning --env-file=/etc/potassium-cloud/env bin/admin.js revoke-machine PC-ID-FROM-THE-LIST
```

```bash
cd /opt/potassium-cloud && sudo -u potassium node --disable-warning=ExperimentalWarning --env-file=/etc/potassium-cloud/env bin/admin.js disable-user USER@EXAMPLE.COM
```

Use `reset-mfa USER@EXAMPLE.COM` only after you've checked the person's identity another way.

Stream traffic is blocked as soon as a PC is unlinked. A tunnel SSH connection that's already open stays connected (and carries nothing) until it drops. To cut all tunnels now (valid PCs reconnect within seconds):

```bash
sudo pkill -u potassium-tunnel
```

**On the home PC, to remove everything** (as administrator):

```powershell
Unregister-ScheduledTask -TaskName "Potassium Cloud tunnel" -Confirm:$false
```

```powershell
Unregister-ScheduledTask -TaskName "Potassium Cloud moonlight" -Confirm:$false
```

```powershell
Remove-Item -Recurse -Force C:\ProgramData\PotassiumCloud
```

In Sunshine (https://localhost:47990 → Troubleshooting), use **Unpair All** to revoke moonlight-web-stream's pairing with Sunshine.

Linux: `sudo systemctl disable --now potassium-tunnel potassium-moonlight` and `sudo rm -r /etc/potassium-cloud-host`.

## 11. Troubleshooting

| Problem | What to check |
|---|---|
| PC shows **Offline** | On the PC, check the task is running: `Get-ScheduledTask "Potassium Cloud tunnel"`. To see the error, run the `ssh.exe ...` line from `C:\ProgramData\PotassiumCloud\tunnel.ps1` by hand in an admin PowerShell. On the VPS, look at `sudo journalctl -u ssh -n 50`. |
| `Permission denied (publickey)` | The PC was unlinked, the sshd file from 4.7 isn't installed, or its database path or port base doesn't match the env file. Re-run the link script to get a new key. |
| `Host key verification failed` | `TUNNEL_HOST_KEY` doesn't match the VPS's real key. Fix it (4.5), restart the app, and link the PC again. |
| `remote port forwarding failed` | An old connection still holds the port. Wait a minute, or run `sudo pkill -u potassium-tunnel` on the VPS. |
| "Your PC isn't connected right now" (502) | The tunnel is up but moonlight-web-stream isn't running. On the PC: `Start-ScheduledTask "Potassium Cloud moonlight"`. Check `server\config.json` exists in the moonlight folder. |
| Moonlight Web shows no PC | Do the one-time step 6.5 (add `127.0.0.1`, enter the PIN in Sunshine). |
| Adding host `localhost` gives a 500 error | Use `127.0.0.1` instead. |
| "This form expired" | The page was open too long, or cookies are blocked. Reload and try again. |
| No emails | Check `SMTP_URL` and `sudo journalctl -u potassium-cloud -n 50` (errors are logged without addresses). |
| Lost phone | Sign in with a recovery code, then **Security → Replace authenticator app**. No codes left: the operator runs `reset-mfa`. |
| Black screen, stutter or high delay | Run **Browser check**. Choose H264, lower the bitrate or resolution, and choose a VPS closer to home. The WebSocket path through a VPS will always add some delay. |
| App won't start | `sudo journalctl -u potassium-cloud -n 50`. The first line names the setting that's missing or unsafe. |
