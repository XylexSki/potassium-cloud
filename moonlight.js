import http from "node:http";
import https from "node:https";

// Everything under this path goes to moonlight-web-stream. Its url_path_prefix must be the same.
export const PREFIX = "/moonlight";
const target = new URL(process.env.MOONLIGHT_URL || "http://127.0.0.1:8080");
const client = target.protocol === "https:" ? https : http;

const isMoonlight = (url) => url === PREFIX || url.startsWith(PREFIX + "/") || url.startsWith(PREFIX + "?");

function forward(req) {
  const headers = { ...req.headers };
  // moonlight-web-stream signs in whoever this header names when its forwarded-header login is on.
  delete headers["x-forwarded-user"];
  return client.request({ host: target.hostname, port: target.port || undefined, method: req.method, path: req.url, headers });
}

// Express-style middleware: proxies page loads and API calls (sign-in, PC list, apps).
export function handleMoonlight(req, res, next) {
  if (!isMoonlight(req.url)) return next();
  const up = forward(req);
  up.on("response", (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.on("error", (err) => {
    console.error(`moonlight-web-stream at ${target.origin} did not answer: ${err.message}`);
    if (res.headersSent) return res.destroy();
    res.writeHead(502, { "content-type": "text/plain" }).end("The streaming server is offline.");
  });
  res.on("close", () => up.destroy());
  req.pipe(up);
}

// For server.on("upgrade"): proxies the stream's WebSockets. Returns false for other paths.
export function handleMoonlightUpgrade(req, socket, head) {
  if (!isMoonlight(req.url)) return false;
  const up = forward(req);
  socket.on("error", () => up.destroy());
  up.on("upgrade", (r, upSocket, upHead) => {
    const lines = ["HTTP/1.1 101 Switching Protocols"];
    for (let i = 0; i < r.rawHeaders.length; i += 2) lines.push(`${r.rawHeaders[i]}: ${r.rawHeaders[i + 1]}`);
    socket.write(lines.join("\r\n") + "\r\n\r\n");
    if (upHead.length) socket.write(upHead);
    if (head.length) upSocket.write(head);
    const close = () => { socket.destroy(); upSocket.destroy(); };
    for (const s of [socket, upSocket]) { s.on("error", close); s.on("close", close); }
    upSocket.pipe(socket).pipe(upSocket);
  });
  up.on("response", (r) => {
    socket.end(`HTTP/1.1 ${r.statusCode} ${r.statusMessage}\r\n\r\n`);
    r.resume();
  });
  up.on("error", () => socket.destroy());
  up.end();
  return true;
}
