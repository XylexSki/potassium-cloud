import http from "node:http";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { createMailer } from "./mail.js";
import { createApp, IDLE_MS } from "./app.js";
import { createStream } from "./stream.js";

export function buildServer(config, { mail = createMailer(config) } = {}) {
  const db = openDb(config.dbPath);
  const stream = createStream({ config, db });
  const app = createApp({ config, db, mail, stream });
  const appHost = new URL(config.appOrigin).host;
  const streamHost = new URL(config.streamOrigin).host;

  // One process serves both host names; anything else is refused.
  const server = http.createServer((req, res) => {
    const host = (req.headers.host || "").toLowerCase();
    if (host === appHost) return app(req, res);
    if (host === streamHost) return stream.app(req, res);
    res.writeHead(421, { "Content-Type": "text/plain" }).end("Unknown host name.");
  });
  server.on("upgrade", (req, socket, head) => {
    if ((req.headers.host || "").toLowerCase() === streamHost) return stream.handleUpgrade(req, socket, head);
    socket.destroy();
  });

  const cleanup = () => {
    const t = Date.now();
    db.prepare("DELETE FROM sessions WHERE expires_at <= ? OR last_seen_at <= ?").run(t, t - IDLE_MS);
    db.prepare("DELETE FROM stream_sessions WHERE expires_at <= ?").run(t);
    db.prepare("DELETE FROM launch_tickets WHERE expires_at <= ?").run(t);
    db.prepare("DELETE FROM email_tokens WHERE expires_at <= ?").run(t);
    db.prepare("DELETE FROM pairing_codes WHERE expires_at <= ?").run(t - 86_400_000);
    db.prepare("DELETE FROM audit_log WHERE at <= ?").run(t - 180 * 86_400_000); // keep 180 days
  };
  const timers = [setInterval(stream.sweepNow, 15_000), setInterval(cleanup, 10 * 60_000)];
  timers.forEach((t) => t.unref());
  server.on("close", () => { timers.forEach(clearInterval); db.close(); });
  cleanup();
  return { server, db, stream };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const { server } = buildServer(config);
  server.listen(config.port, config.bind, () => {
    console.log(`Potassium Cloud listening on http://${config.bind}:${config.port}`);
    console.log(`  website: ${config.appOrigin}   stream: ${config.streamOrigin}`);
  });
}
