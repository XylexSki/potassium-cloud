import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import { buildServer } from "../src/server.js";
import { totpAt } from "../src/security.js";

export const PASSWORD = "correct horse battery staple";

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

export async function startApp({ dbPath = ":memory:", tunnel = {} } = {}) {
  const port = await freePort();
  const portBase = 40000 + Math.floor(Math.random() * 10000);
  const config = {
    production: false, port, bind: "127.0.0.1", trustProxy: false,
    appOrigin: `http://localhost:${port}`, streamOrigin: `http://127.0.0.1:${port}`,
    secret: "test-secret-that-is-long-enough-1234567890", dbPath, smtpUrl: "", mailFrom: "test",
    tunnel: { host: "tunnel.example.test", port: 22, user: "potassium-tunnel", hostKey: `ssh-ed25519 ${"A".repeat(68)}`, portBase, portMax: portBase + 100, ...tunnel },
    forwardedUserHeader: "x-potassium-user",
  };
  const mails = [];
  const { server, db, stream } = buildServer(config, { mail: async (to, subject, text) => { mails.push({ to, subject, text }); } });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  const app = config.appOrigin, st = config.streamOrigin;
  return { config, db, stream, mails, app, st, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

// A tiny browser: keeps cookies per host and sends the page's own Origin on POST unless told otherwise.
export function client() {
  const jar = new Map();
  const lastPolicy = {};
  function request(method, url, { form, json, headers = {}, origin } = {}) {
    const u = new URL(url);
    const h = { ...headers };
    const cookies = Object.entries(jar.get(u.host) ?? {}).map(([k, v]) => `${k}=${v}`).join("; ");
    if (cookies && !("cookie" in h)) h.cookie = cookies;
    let body;
    if (form) { body = new URLSearchParams(form).toString(); h["content-type"] = "application/x-www-form-urlencoded"; }
    if (json) { body = JSON.stringify(json); h["content-type"] = "application/json"; }
    if (origin === undefined && method === "POST") h.origin = lastPolicy[u.host] === "no-referrer" ? "null" : u.origin; // what Chrome does for form posts
    else if (origin) h.origin = origin;
    return new Promise((resolve, reject) => {
      const req = http.request(u, { method, headers: h }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const store = jar.get(u.host) ?? {};
          for (const sc of res.headers["set-cookie"] ?? []) {
            const pair = sc.split(";")[0];
            const i = pair.indexOf("=");
            const name = pair.slice(0, i).trim(), value = pair.slice(i + 1).trim();
            if (!value || /expires=Thu, 01 Jan 1970/i.test(sc)) delete store[name]; else store[name] = value;
          }
          jar.set(u.host, store);
          lastPolicy[u.host] = res.headers["referrer-policy"];
          const text = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
        });
      });
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });
  }
  return {
    jar, request,
    get: (url, o) => request("GET", url, o),
    post: (url, form, o = {}) => request("POST", url, { form, ...o }),
    api: (url, json) => request("POST", url, { json, origin: null }),
  };
}

export const csrfFrom = (html) => /name="_csrf" value="([^"]+)"/.exec(html)?.[1];
const field = (html, name) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];

// Posts a form the way a browser would: load a page for the CSRF token first.
export async function submit(c, pageUrl, actionUrl, fields = {}) {
  const page = await c.get(pageUrl);
  return c.post(actionUrl, { ...fields, _csrf: csrfFrom(page.text) });
}

export function nextTotp(t, user) {
  const now = Math.floor(Date.now() / 30000);
  let { totp_last_step: last } = t.db.prepare("SELECT totp_last_step FROM users WHERE email = ?").get(user.email);
  if (last !== null && last + 1 > now + 1) {
    t.db.prepare("UPDATE users SET totp_last_step = NULL WHERE email = ?").run(user.email); // test-only: avoid waiting 30 s
    last = null;
  }
  return totpAt(user.secret, last === null || last < now ? now : last + 1);
}

export async function signIn(t, user, c = client()) {
  const r = await submit(c, `${t.app}/login`, `${t.app}/login`, { email: user.email, password: user.password });
  if (r.headers.location === "/login/mfa") await submit(c, `${t.app}/login/mfa`, `${t.app}/login/mfa`, { code: nextTotp(t, user) });
  return c;
}

export async function makeUser(t, email, { mfa = true } = {}) {
  const c = client();
  await submit(c, `${t.app}/register`, `${t.app}/register`, { email, password: PASSWORD, confirm: PASSWORD });
  const mail = t.mails.findLast((m) => m.to === email && /verify-email/.test(m.text));
  const token = /token=([A-Za-z0-9_-]+)/.exec(mail.text)[1];
  await submit(c, `${t.app}/verify-email?token=${token}`, `${t.app}/verify-email`, { token });
  await submit(c, `${t.app}/login`, `${t.app}/login`, { email, password: PASSWORD });
  const user = { c, email, password: PASSWORD, id: t.db.prepare("SELECT id FROM users WHERE email = ?").get(email).id };
  if (mfa) {
    const start = await submit(c, `${t.app}/security`, `${t.app}/security/mfa/start`, { password: PASSWORD });
    user.secret = /<code class="key">([^<]+)<\/code>/.exec(start.text)[1].replace(/\s/g, "");
    const done = await c.post(`${t.app}/security/mfa/confirm`, { blob: field(start.text, "blob"), code: totpAt(user.secret, Math.floor(Date.now() / 30000)), _csrf: csrfFrom(start.text) });
    user.recoveryCodes = [...done.text.matchAll(/<li><code>([A-Z0-9-]+)<\/code><\/li>/g)].map((m) => m[1]);
  }
  return user;
}

export function sshPublicKey() {
  const raw = crypto.generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const str = (b) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  return `ssh-ed25519 ${Buffer.concat([str(Buffer.from("ssh-ed25519")), str(raw)]).toString("base64")} test`;
}

export async function newPairingCode(t, user) {
  const r = await submit(user.c, `${t.app}/machines`, `${t.app}/machines/pair`);
  return /aria-label="Pairing code">([A-Z0-9-]+)</.exec(r.text)?.[1];
}

export async function pairMachine(t, user, name = "GAMING-PC") {
  const code = await newPairingCode(t, user);
  const host = client();
  const claim = (await host.api(`${t.app}/api/pair/claim`, { code, name, publicKey: sshPublicKey() })).json();
  const cfg = (await host.api(`${t.app}/api/pair/confirm`, { claimToken: claim.claimToken })).json();
  return { ...cfg, claim, id: t.db.prepare("SELECT id FROM machines WHERE public_id = ?").get(cfg.machineId).id };
}

// Opens a PC like the browser does: website POST gives a ticket, which is POSTed to the stream site.
export async function launch(t, user, machineId) {
  const page = await submit(user.c, `${t.app}/machines`, `${t.app}/machines/${machineId}/launch`);
  const ticket = field(page.text, "ticket");
  const r = await user.c.post(`${t.st}/launch`, { ticket }, { origin: t.app });
  return { ticket, r };
}

// Stands in for moonlight-web-stream on the far end of a PC's tunnel: echoes what it received.
export function fakeMoonlight(port) {
  const server = http.createServer((req, res) => {
    res.setHeader("Set-Cookie", "evil=1; Path=/");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ url: req.url, method: req.method, headers: req.headers }));
  });
  server.on("upgrade", (req, socket) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-User: ${req.headers["x-potassium-user"]}\r\n\r\n`);
    socket.pipe(socket);
  });
  return new Promise((r) => server.listen(port, "127.0.0.1", () => r({ server, close: () => new Promise((d) => { server.closeAllConnections(); server.close(d); }) })));
}

// Opens a raw WebSocket-style upgrade through the stream site. Resolves with the socket once switched.
export function openUpgrade(t, c, path, { origin = t.st } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(t.st + path);
    const cookies = Object.entries(c.jar.get(u.host) ?? {}).map(([k, v]) => `${k}=${v}`).join("; ");
    const req = http.request(u, { headers: { connection: "Upgrade", upgrade: "websocket", origin, cookie: cookies } });
    req.on("upgrade", (res, socket) => resolve({ status: 101, socket, res }));
    req.on("response", (res) => resolve({ status: res.statusCode }));
    req.on("error", reject);
    req.end();
  });
}
