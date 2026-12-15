// Starts server.js against a fake moonlight-web-stream and checks what reaches it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";

let upstream, site, sitePort, deadSite, deadPort;

function startSite(port, moonlightUrl) {
  const child = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: port, MOONLIGHT_URL: moonlightUrl } });
  return new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => String(d).includes("running") && resolve(child));
    child.on("exit", (code) => reject(new Error("server.js exited with " + code)));
  });
}

before(async () => {
  upstream = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json", "set-cookie": "mlSession=abc; Path=/moonlight" });
    res.end(JSON.stringify({ url: req.url, cookie: req.headers.cookie, user: req.headers["x-forwarded-user"] ?? null }));
  });
  upstream.on("upgrade", (req, socket) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.pipe(socket); // echo
  });
  upstream.listen(0);
  await once(upstream, "listening");
  sitePort = 30000 + Math.floor(Math.random() * 10000);
  deadPort = sitePort + 1;
  site = await startSite(sitePort, `http://127.0.0.1:${upstream.address().port}`);
  deadSite = await startSite(deadPort, "http://127.0.0.1:1");
});

after(() => {
  site?.kill();
  deadSite?.kill();
  upstream?.close();
});

test("forwards /moonlight requests with the session cookie, and strips X-Forwarded-User", async () => {
  const res = await fetch(`http://127.0.0.1:${sitePort}/moonlight/api/hosts?x=1`, {
    headers: { cookie: "mlSession=abc", "x-forwarded-user": "admin" },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("set-cookie"), /mlSession=abc/);
  assert.deepEqual(await res.json(), { url: "/moonlight/api/hosts?x=1", cookie: "mlSession=abc", user: null });
});

test("serves the site and leaves look-alike paths alone", async () => {
  const home = await fetch(`http://127.0.0.1:${sitePort}/`);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /Potassium Cloud/);
  assert.equal((await fetch(`http://127.0.0.1:${sitePort}/moonlightx/api`)).status, 404);
});

test("proxies the stream's WebSocket", async () => {
  const req = http.request({ port: sitePort, path: "/moonlight/api/host/stream/web_socket", headers: { connection: "Upgrade", upgrade: "websocket" } });
  req.end();
  const [res, socket] = await once(req, "upgrade");
  assert.equal(res.statusCode, 101);
  socket.write("ping");
  const [data] = await once(socket, "data");
  assert.equal(String(data), "ping");
  socket.destroy();
});

test("answers 502 when moonlight-web-stream is down", async () => {
  const res = await fetch(`http://127.0.0.1:${deadPort}/moonlight/api/authenticate`);
  assert.equal(res.status, 502);
});
