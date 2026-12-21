import express from "express";
import http from "node:http";
import { cookieNames, parseCookies, IDLE_MS } from "./app.js";
import { RateLimiter, newToken, sha256 } from "./security.js";

// The stream lives on its own host name (STREAM_ORIGIN). The browser never gets the main
// sign-in cookie there, so a bug in the streaming page can't act on the account pages.
const PATH_RE = /^\/m\/([a-z2-7]{24})(?:\/|$)/;
const STREAM_LIFE_MS = 12 * 60 * 60_000;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function createStream({ config, db }) {
  const names = cookieNames(config);
  const rl = new RateLimiter();
  const live = new Set(); // open WebSocket streams, checked again by sweep()
  const ourHeaders = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "X-Frame-Options": "SAMEORIGIN",
    "Content-Security-Policy": "frame-ancestors 'self'",
    ...(names.secure ? { "Strict-Transport-Security": "max-age=31536000" } : {}),
  };

  // One query decides access: a live stream session, whose sign-in is still valid,
  // for a PC that belongs to that same user and is not unlinked.
  const accessQuery = db.prepare(`
    SELECT ss.session_hash, s.last_seen_at, m.id AS machine_id, m.user_id
    FROM stream_sessions ss
    JOIN sessions s ON s.id_hash = ss.session_hash
    JOIN users u ON u.id = ss.user_id
    JOIN machines m ON m.user_id = ss.user_id AND m.public_id = ? AND m.revoked_at IS NULL
    WHERE ss.id_hash = ? AND ss.expires_at > ? AND s.expires_at > ? AND s.last_seen_at > ? AND s.mfa_ok = 1
      AND u.disabled_at IS NULL AND u.totp_enabled_at IS NOT NULL`);

  function access(ssHash, publicId) {
    const t = Date.now();
    const a = accessQuery.get(publicId, ssHash, t, t, t - IDLE_MS);
    if (a && t - a.last_seen_at > 60_000) db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?").run(t, a.session_hash); // streaming counts as activity
    return a;
  }

  const ssHashOf = (cookieHeader) => {
    const v = parseCookies(cookieHeader)[names.ss];
    return v ? sha256(v) : null;
  };

  function upstreamHeaders(headers, userId) {
    const h = { ...headers };
    for (const k of Object.keys(h)) {
      if (k === "cookie" || k === "authorization" || k === config.forwardedUserHeader || k === "forwarded" || k === "x-real-ip" || k.startsWith("x-forwarded-")) delete h[k];
    }
    h[config.forwardedUserHeader] = `user-${userId}`; // only this proxy sets it; moonlight-web-stream trusts it
    return h;
  }

  const target = (a) => ({ host: "127.0.0.1", port: config.tunnel.portBase + a.machine_id });

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy ? "loopback" : false);
  app.use((req, res, next) => { res.set(ourHeaders); next(); });

  const message = (res, status, text) =>
    res.status(status).type("html").set("Cache-Control", "no-store").send(
      `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Potassium Cloud</title>` +
      `<body style="background:#0d0d0e;color:#f5f5f5;font:17px system-ui;display:grid;place-items:center;min-height:90vh;text-align:center">` +
      `<div><p>${text}</p><p><a style="color:#fff" href="${config.appOrigin}/machines">Back to my PCs</a></p></div>`);

  // The website hands over a one-time, 60-second ticket in a form POST (never in the URL).
  app.post("/launch", express.urlencoded({ extended: false, limit: "2kb", parameterLimit: 5 }), (req, res) => {
    if (req.get("origin") !== config.appOrigin) return message(res, 403, "Open your PC from the website.");
    if (!rl.hit(`launch:${req.ip}`, 30, 15 * 60_000)) return message(res, 429, "Too many tries. Wait a few minutes.");
    const t = Date.now();
    const ticketHash = sha256(String(req.body.ticket ?? "").slice(0, 64));
    const row = db.prepare(`
      SELECT lt.user_id, lt.session_hash, s.expires_at AS session_expires, m.public_id
      FROM launch_tickets lt
      JOIN sessions s ON s.id_hash = lt.session_hash AND s.mfa_ok = 1 AND s.expires_at > ?
      JOIN machines m ON m.id = lt.machine_id AND m.user_id = lt.user_id AND m.revoked_at IS NULL
      JOIN users u ON u.id = lt.user_id AND u.disabled_at IS NULL
      WHERE lt.ticket_hash = ? AND lt.used_at IS NULL AND lt.expires_at > ?`).get(t, ticketHash, t);
    if (!row || !db.prepare("UPDATE launch_tickets SET used_at = ? WHERE ticket_hash = ? AND used_at IS NULL").run(t, ticketHash).changes) {
      return message(res, 403, "This link expired. Go back and click Open again.");
    }
    const old = ssHashOf(req.headers.cookie);
    if (old) db.prepare("DELETE FROM stream_sessions WHERE id_hash = ?").run(old);
    const token = newToken();
    db.prepare("INSERT INTO stream_sessions (id_hash, user_id, session_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(sha256(token), row.user_id, row.session_hash, t, Math.min(row.session_expires, t + STREAM_LIFE_MS));
    res.cookie(names.ss, token, { httpOnly: true, secure: names.secure, sameSite: "lax", path: "/" });
    res.redirect(303, `/m/${row.public_id}/`);
  });

  app.use((req, res) => {
    const m = PATH_RE.exec(req.path);
    if (!m) return req.path === "/" ? res.redirect(303, `${config.appOrigin}/machines`) : message(res, 404, "Not found.");
    if (req.path === `/m/${m[1]}`) return res.redirect(303, `/m/${m[1]}/`);
    const a = access(ssHashOf(req.headers.cookie), m[1]);
    if (!a) return message(res, 403, "Open this PC from the website again.");
    if (!SAFE_METHODS.has(req.method) && req.get("origin") !== config.streamOrigin) return message(res, 403, "Blocked: request came from another site.");

    const up = http.request({ ...target(a), method: req.method, path: req.originalUrl, headers: upstreamHeaders(req.headers, a.user_id) }, (upRes) => {
      const h = { ...upRes.headers };
      delete h["set-cookie"]; // the PC can't set cookies on the stream host
      for (const k of Object.keys(ourHeaders)) delete h[k.toLowerCase()];
      res.writeHead(upRes.statusCode, h);
      upRes.pipe(res);
    });
    up.on("error", () => (res.headersSent ? res.destroy() : message(res, 502, "Your PC isn't connected right now. Check that it's on and the Potassium tunnel is running.")));
    res.on("close", () => up.destroy());
    req.pipe(up);
  });

  function refuse(socket, status) {
    socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  // WebSocket streams (video, input and signaling) get the same checks, plus an Origin check.
  function handleUpgrade(req, socket, head) {
    socket.on("error", () => socket.destroy());
    const m = PATH_RE.exec(new URL(req.url, "http://x").pathname);
    const ssHash = ssHashOf(req.headers.cookie);
    const a = m && access(ssHash, m[1]);
    if (!a || req.headers.origin !== config.streamOrigin) return refuse(socket, 403);

    const up = http.request({ ...target(a), method: req.method, path: req.url, headers: upstreamHeaders(req.headers, a.user_id) });
    up.on("upgrade", (upRes, upSocket, upHead) => {
      let out = "HTTP/1.1 101 Switching Protocols\r\n";
      for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
        if (upRes.rawHeaders[i].toLowerCase() !== "set-cookie") out += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`;
      }
      socket.write(out + "\r\n");
      if (upHead.length) socket.write(upHead);
      if (head.length) upSocket.write(head);
      const entry = { ssHash, publicId: m[1], close: () => { live.delete(entry); socket.destroy(); upSocket.destroy(); } };
      live.add(entry);
      upSocket.on("error", entry.close).on("close", entry.close);
      socket.on("close", entry.close);
      upSocket.pipe(socket).pipe(upSocket);
    });
    up.on("response", (upRes) => { upRes.resume(); refuse(socket, upRes.statusCode); });
    up.on("error", () => refuse(socket, 502));
    socket.on("close", () => up.destroy());
    up.end();
  }

  // Closes open streams whose access ended (sign-out, password change, PC unlinked, expiry).
  function sweepNow() {
    for (const e of live) if (!access(e.ssHash, e.publicId)) e.close();
  }

  return { app, handleUpgrade, sweepNow, liveCount: () => live.size };
}
