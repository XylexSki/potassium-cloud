# Potassium Cloud

A multi-user website for reaching **your own** gaming PC from a browser, including Chrome on a Chromebook. It runs on your own server and domain, in the black style of [Potassium](https://github.com/XylexSki/potassium).

1. Create an account, confirm your email and turn on two-step sign-in.
2. Link your PC (with [Sunshine](https://github.com/LizardByte/Sunshine)) using a one-time code typed into a script on that PC.
3. Sign in from a Chromebook and open the PC in the browser.
4. You only ever see and open PCs linked to your own account.

Streaming itself is done by [moonlight-web-stream](https://github.com/MrCreativ3001/moonlight-web-stream), an existing browser Moonlight client. This project adds the accounts, secure linking, the network path and access control around it. It doesn't invent its own streaming protocol.

## How it connects

```
Chromebook ──HTTPS──► VPS: Caddy ► Potassium Cloud ──► 127.0.0.1:<port> ══SSH tunnel══► home PC: moonlight-web-stream ► Sunshine
                                                                           (started by the PC, outbound)
```

- The home PC opens an **outbound** SSH connection to your VPS. Your router needs no open ports, and Sunshine's admin page stays private.
- Each PC's key may only open its own port on the VPS's 127.0.0.1. There's no shell and no other forwarding (enforced by sshd).
- The website (`APP_ORIGIN`) and the stream (`STREAM_ORIGIN`) use different host names, so the stream page can't touch account pages.
- Every stream request is checked against the database: valid sign-in, two-step done, PC owned by this user and not unlinked.

Signing in or linking alone doesn't make a PC reachable. The tunnel does, and it needs a server with a public address (a small VPS).

## Stack

Node.js 22 with Express, server-rendered HTML (no client framework), SQLite through Node's built-in `node:sqlite`, nodemailer for email, and qrcode for the two-step setup QR. There's no build step. Caddy provides HTTPS, OpenSSH provides the tunnel, and systemd runs the services.

| Path | What it is |
|---|---|
| `src/` | The app: `server.js` (entry), `app.js` (website and pairing API), `stream.js` (launch handoff and stream proxy), `security.js`, `views.js`, `migrations/` |
| `host/` | Scripts run on the home PC: `pair-windows.ps1`, `pair-linux.py` (also served at `/host/...`) |
| `bin/` | `authorized-keys.js` (called by sshd), `admin.js` (operator commands) |
| `deploy/` | `Caddyfile`, `potassium-cloud.service` (systemd), `sshd-potassium-tunnel.conf` |
| `test/` | `node --test` suites |

## Docs

- **[docs/SETUP.md](docs/SETUP.md)**: step-by-step setup: local development, VPS, domain and TLS, firewall, host PC, linking, Chromebook, backups, updates, revocation, troubleshooting.
- **[docs/SECURITY.md](docs/SECURITY.md)**: threat model, controls and remaining risks.

## Quick start (development)

```bash
npm install
```

```bash
cp .env.example .env
```

Put the output of `openssl rand -base64 32` into `.env` as `APP_SECRET`, then:

```bash
npm run dev
```

Open http://localhost:3000. Emails are printed in the terminal.

## Checks

```bash
npm run check
```

This runs ESLint, the tests (`node --test`) and `npm audit --omit=dev`. The tests cover account isolation, pairing authorization, CSRF, session revocation, two-step sign-in, brute-force limits, stream-proxy header stripping, ticket reuse, revoked access closing open streams, and the sshd key lookup.

## What was verified, and what wasn't

Verified while building this, in a Linux container:

- The test suite passes (19 tests).
- **End to end with real components:** the real `host/pair-linux.py` linked a PC through the real API. Real OpenSSH (9.6) ran with the `deploy/` sshd config and `bin/authorized-keys.js`, and the real moonlight-web-stream release binary sat behind the tunnel. Headless Chromium (1366×768) signed in with a TOTP code, saw the PC as Online, clicked Open, and loaded the moonlight-web-stream UI through the stream origin, signed in there as the proxied user. After unlinking, the stream returned 403 and the tunnel's key was refused. The same key couldn't listen on another port or get a shell.
- The Caddyfile was checked with Caddy 2.6.2, the systemd unit with `systemd-analyze verify`, and `host/pair-windows.ps1` with the PowerShell 7 parser.

**Not** verified:

- A real Sunshine host and actual video streaming. No GPU or Sunshine was available.
- A real Chromebook. moonlight-web-stream's WebSocket path needs WebCodecs `VideoDecoder` over HTTPS, which Chrome has supported since version 94, but H.264 hardware decoding on a given Chromebook wasn't tested. Use the **Browser check** page on the device.
- `host/pair-windows.ps1` on real Windows. It was only syntax-checked.
- A production VPS deployment, real Let's Encrypt certificates and real SMTP delivery.

## Upgrading from v1

The first version (commit `5cbedcc`) was a single-user site that opened ports 80/443 on the home PC. Section 6.6 of the setup guide shows how to remove that exposure.
