# Security design and threat model

This explains what Potassium Cloud protects, how, and what risk is left. No system is free of risk. The goal is to make the likely attacks fail and limit the damage when something does go wrong.

## What's being protected

1. **Control of each linked PC.** Whoever can stream a PC can use it like they're sitting at it. This matters most.
2. **Accounts:** password hashes, two-step secrets, recovery codes, sessions.
3. **The server**, which can reach every linked PC.

## How the pieces connect (trust boundaries)

```
Chromebook (Chrome)
  │ HTTPS 443
  ▼
VPS: Caddy (TLS) ──► Node app 127.0.0.1:3000 ──┬─ website   (APP_ORIGIN,    e.g. cloud.example.com)
                                               └─ stream    (STREAM_ORIGIN, e.g. stream.example.com)
                                                     │ checks: stream session + PC owner, on every request
                                                     ▼
                                       127.0.0.1:(20000 + PC number)   ← sshd reverse forward, VPS loopback only
                                                     ▲
                                                     │ SSH, started by the home PC (outbound TCP 22)
Home PC: tunnel ──► moonlight-web-stream 127.0.0.1:8080 ──► Sunshine (local only)
```

Boundaries:

- **Internet → VPS.** Only 22 (SSH), 80 and 443 are open.
- **Website ↔ stream site.** These are separate host names, so the browser keeps their cookies apart. The website's sign-in cookie is never sent to the stream site.
- **VPS → home PC.** This runs only through the PC's own outbound SSH tunnel. The home router has no open ports.
- **moonlight-web-stream → Sunshine.** Both run on the same PC, linked once with Sunshine's own PIN.

## Threats and what stops them

| Threat | Controls in this project | What's left |
|---|---|---|
| **Account takeover (password guessing, stuffing)** | scrypt hashing (N=2^15, r=8, p=3, per-user salt). 12-character minimum. 10 failed sign-ins per account per 15 min, and 30 sign-in attempts per IP per 15 min. Unknown emails take the same time as real ones. | Reused passwords still fall to stuffing, but the attacker still needs the second step to reach any PC. Breached passwords aren't checked (that needs an outside service). |
| **Account takeover (stolen email or password)** | Two-step sign-in (TOTP) is **required** before a user can link or open a PC. A password reset doesn't remove the second step. Email alerts go out on password change, reset, new PC, recovery-code use and two-step setup. | Email verification only proves someone can read that inbox. It doesn't stop takeover. TOTP can be phished in real time by a proxy site. Passkeys would resist that but aren't built yet. |
| **Lost phone** | 10 single-use recovery codes, stored hashed. The operator can run `reset-mfa` after checking the person's identity another way. | An operator reset is a social-engineering target. Check identity carefully. |
| **Unauthorized PC pairing** | Linking needs a signed-in user with two-step on, who creates a code. The code is 12 characters (~59 bits), single-use, expires in 10 minutes and is stored only as a hash. Claiming is rate-limited to 10 per IP per 15 min. The PC is bound to the account that made the code, never to anything the PC claims. Every new link triggers an email. | Someone who sees a fresh code (shoulder-surfing, screen share) has 10 minutes to use it. The owner then sees an unknown PC on the list and gets an email. |
| **Malicious pairing (tricking someone into linking their PC to an attacker's account)** | Before anything is saved, the host script shows the masked email of the account the code belongs to and requires typing `YES`. Each link creates a fresh key. | A user who types YES without reading can still be fooled. |
| **Cross-account access** | Every query for a PC includes `user_id = <signed-in user>`. The stream proxy uses one SQL join of stream session, sign-in session, user and PC owner on **every** HTTP request and WebSocket. PC ids are random (120 bits), but access never depends on that. Tests cover listing, opening, unlinking and streaming another user's PC, and all return 403/404. | A bug in a future query that drops the `user_id` filter. Keep the isolation tests. |
| **Tunnel abuse (one PC reaching another, or using SSH for more)** | sshd reads keys from the database (`bin/authorized-keys.js`). Each key gets `restrict,port-forwarding,permitlisten="127.0.0.1:<its own port>"` and `ForceCommand nologin`. No shell, no other forwards, no TTY. Ports are never reused (the PC number only goes up). Unlinked PCs and disabled users get no key line. Tested with real sshd: a different port is denied, a shell is denied, an unlinked key is denied. | An SSH connection that's already open survives an unlink until it drops. The proxy refuses all traffic to the PC right away. `sudo pkill -u potassium-tunnel` cuts every tunnel; the valid ones reconnect. |
| **Forged identity to moonlight-web-stream** | moonlight-web-stream trusts the `X-Potassium-User` header. The proxy deletes any copy the browser sent and sets its own, and moonlight-web-stream listens only on 127.0.0.1. The proxy also strips cookies, `Authorization` and `X-Forwarded-*` from requests, and drops `Set-Cookie` from the PC's responses. | Any program on the home PC can talk to 127.0.0.1:8080 and set that header. Local malware already controls the PC, so this adds little. |
| **Stolen session cookie** | Cookies are `__Host-` prefixed in production (Secure, Path=/, no Domain), `HttpOnly` and `SameSite=Lax`. The server stores only a SHA-256 hash of each token. Sessions end after 8 h idle or 7 days, and get a new id at sign-in and after the second step. Users can see devices and sign them out. Password change, reset and two-step setup sign out other devices. A stream session is tied to its sign-in session, so signing out ends the stream too. | A cookie stolen by malware on the Chromebook works until it expires or is signed out. Sessions aren't bound to IP, so roaming users don't get kicked. |
| **CSRF** | Every form POST carries an HMAC token bound to the session or a pre-session cookie, and the server checks its Origin. The launch handoff requires `Origin: APP_ORIGIN`. Non-GET and WebSocket requests to the stream site require `Origin: STREAM_ORIGIN`. Cookies are SameSite=Lax. | None known. Don't rely on SameSite alone: on a shared parent domain (some free DNS services), other subdomains count as "same-site". |
| **XSS** | Every HTML value is escaped by default (`src/html.js`). The CSP is `script-src 'self'` with no inline script, `default-src 'none'`, `frame-ancestors 'none'` and `base-uri 'none'`. No user HTML is ever rendered. The stream UI runs on a separate origin, so a bug there can't read website pages or CSRF tokens. | moonlight-web-stream's own pages are third-party code. The proxy adds `X-Frame-Options`, `nosniff` and `frame-ancestors` there, but no script CSP, because it would need tuning to that app. |
| **Injection** | SQL uses only prepared statements. Public keys are parsed byte by byte and rebuilt, so anything else in the input (options, new lines) is thrown away before reaching sshd. PC names match `^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$`. Host scripts validate every value the server returns before writing config or commands. The site doesn't build emails from the Host header (links use `APP_ORIGIN`), and requests for unknown host names get 421. | — |
| **Brute force on codes and tickets** | Pairing codes: ~59 bits, 10 minutes, rate-limited. Launch tickets: 256 bits, 60 seconds, single use, bound to the session. Email links: 256 bits, single use, 24 h (verify) or 1 h (reset), and a GET only shows a button so mail scanners can't use them up. | — |
| **Abuse of the stream/relay path** | Only the owner can open their PC. The relay forwards only to `127.0.0.1:<that PC's port>`, never to an address a user picks. Request bodies on the website are capped (10 KB forms, 4 KB JSON). | Bandwidth: a user can stream as much as their PC sends. Add traffic limits at the VPS if that matters. |
| **Secrets leaking** | There are no credentials in code. `APP_SECRET` comes from the environment. Two-step secrets are encrypted with AES-256-GCM (key derived from `APP_SECRET`). Tokens and codes are stored as hashes. The audit log stores events, IPs and PC names, never passwords, codes, tokens or keys. Pairing codes are typed into the host script, never put in a URL, browser storage or the command line. Launch tickets go in a POST body. The SSH private key stays on the PC in a folder only SYSTEM and Administrators can read. Sunshine's credentials never leave the PC. `.gitignore` excludes `.env`, databases and keys. | Email links carry tokens in the URL, which is normal for this kind of link. They're single-use and short-lived, and `Referrer-Policy: strict-origin-when-cross-origin` keeps the path out of other sites' logs. |
| **Sunshine's admin page exposed** | It's never forwarded. The setup doesn't open router ports or inbound firewall rules on the PC. Moonlight↔Sunshine PIN pairing is done locally at https://localhost:47990. | If someone forwarded those ports earlier (for example with the old v1 setup), remove the forwards (see SETUP.md). |

## Biggest remaining risks

1. **A compromised VPS can control every linked PC.** The VPS can send any user name to any connected tunnel. Keep it patched (`unattended-upgrades`), allow only key-based SSH for admins, run nothing else on it, and protect the `APP_SECRET` and the database.
2. **moonlight-web-stream and Sunshine are third-party software.** Only the PC's owner (and the VPS) can reach them through this system, but their bugs are outside this project's control. Keep them updated.
3. **TOTP is phishable.** Passkeys (WebAuthn) would close this gap and are the next upgrade worth making.
4. **Rate limits are in memory, for a single process.** They reset on restart and don't work across several app instances.
5. **Per-account lockout can be abused.** Anyone who knows an email can block its sign-in for 15 minutes by failing 10 times. This is a trade-off against password guessing.
6. **`node:sqlite` is still marked experimental in Node 22.** It works and is tested here, but its API could change in a future Node release.
7. **WebRTC can connect the Chromebook and the PC directly.** This happens only when "Auto" or "WebRTC" transport finds a direct UDP path. The media is encrypted (DTLS-SRTP) and set up over the authenticated tunnel, but each side learns the other's public IP, and Google's STUN servers (moonlight-web-stream's default) see the request. Choose "WebSocket" in the stream settings to keep everything inside the tunnel.

## Reporting

Don't open a public issue for a security problem. Contact the repository owner privately.
