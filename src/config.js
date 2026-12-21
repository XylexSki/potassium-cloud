// All settings come from environment variables. See .env.example.
function need(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required setting ${name}. See .env.example.`);
  return v;
}

function origin(name) {
  const u = new URL(need(name));
  if (u.pathname !== "/" || u.search || u.hash) throw new Error(`${name} must be an origin like https://cloud.example.com (no path).`);
  return u.origin;
}

export function loadConfig() {
  const production = process.env.NODE_ENV === "production";
  const appOrigin = origin("APP_ORIGIN");
  const streamOrigin = origin("STREAM_ORIGIN");
  const secret = need("APP_SECRET");
  if (Buffer.byteLength(secret) < 32) throw new Error("APP_SECRET must be at least 32 characters. Generate one with: openssl rand -base64 32");
  if (new URL(appOrigin).host === new URL(streamOrigin).host) throw new Error("APP_ORIGIN and STREAM_ORIGIN must use different host names.");
  if (production) {
    if (!appOrigin.startsWith("https:") || !streamOrigin.startsWith("https:")) throw new Error("In production both origins must use https.");
    if (!process.env.SMTP_URL) throw new Error("In production SMTP_URL is required so verification emails can be sent.");
    if (!process.env.TUNNEL_HOST_KEY) throw new Error("In production TUNNEL_HOST_KEY is required (the server's SSH host key, see docs/SETUP.md).");
  }
  return {
    production,
    port: Number(process.env.PORT) || 3000,
    bind: process.env.BIND_ADDRESS || "127.0.0.1",
    trustProxy: process.env.TRUST_PROXY === "1",
    appOrigin,
    streamOrigin,
    secret,
    dbPath: process.env.DATABASE_PATH || "data/potassium.db",
    smtpUrl: process.env.SMTP_URL || "",
    mailFrom: process.env.MAIL_FROM || "Potassium Cloud <no-reply@localhost>",
    tunnel: {
      host: process.env.TUNNEL_SSH_HOST || new URL(appOrigin).hostname,
      port: Number(process.env.TUNNEL_SSH_PORT) || 22,
      user: process.env.TUNNEL_SSH_USER || "potassium-tunnel",
      hostKey: process.env.TUNNEL_HOST_KEY || "",
      portBase: Number(process.env.TUNNEL_PORT_BASE) || 20000,
      portMax: Number(process.env.TUNNEL_PORT_MAX) || 29999,
    },
    forwardedUserHeader: "x-potassium-user",
  };
}
