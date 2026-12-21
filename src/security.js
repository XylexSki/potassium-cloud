import crypto from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(crypto.scrypt);

// --- Passwords: scrypt with OWASP's N=2^15, r=8, p=3 (32 MiB). Parameters are stored with the hash.
const SCRYPT = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 256;

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password.normalize("NFKC"), salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password, stored) {
  const [alg, N, r, p, salt, hash] = String(stored).split("$");
  if (alg !== "scrypt") return false;
  const expected = Buffer.from(hash, "base64");
  const key = await scrypt(password.normalize("NFKC"), Buffer.from(salt, "base64"), expected.length, {
    N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem,
  });
  return crypto.timingSafeEqual(key, expected);
}

// Used when the email is unknown so the response takes as long as a real check.
let dummyHash;
export async function burnPasswordTime(password) {
  dummyHash ??= await hashPassword("dummy-password-for-timing");
  await verifyPassword(password, dummyHash);
}

export function passwordProblem(password) {
  if (typeof password !== "string" || password.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters.`;
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`;
  return null;
}

// --- Random tokens. Only the SHA-256 hash is ever stored.
export const newToken = () => crypto.randomBytes(32).toString("base64url");
export const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
export const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// Human-typed codes: no 0/O, 1/I/L or U, so they are easy to read and type.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
function randomCode(length) {
  let out = "";
  while (out.length < length) {
    const b = crypto.randomBytes(1)[0];
    if (b < 240) out += CODE_ALPHABET[b % 30]; // 240 = 8*30, avoids modulo bias
  }
  return out;
}
export const normalizeCode = (s) => String(s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
// 12 characters ≈ 59 bits: far beyond guessing within 10 minutes and the rate limit.
export const newPairingCode = () => randomCode(12).replace(/(.{4})(?=.)/g, "$1-");
export const newRecoveryCode = () => randomCode(10).replace(/(.{5})(?=.)/g, "$1-");

// --- CSRF: an HMAC of the session (or pre-session) cookie, sent back in every form.
export const csrfToken = (secret, cookieValue) =>
  crypto.createHmac("sha256", secret).update(`csrf:${cookieValue}`).digest("base64url");

// --- Encryption at rest for TOTP secrets (AES-256-GCM, key derived from APP_SECRET).
const dataKey = (secret) => Buffer.from(crypto.hkdfSync("sha256", secret, "", "potassium totp v1", 32));
export function encrypt(secret, plaintext) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", dataKey(secret), iv);
  const body = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
}
export function decrypt(secret, blob) {
  const raw = Buffer.from(blob, "base64url");
  const d = crypto.createDecipheriv("aes-256-gcm", dataKey(secret), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
}

// --- TOTP (RFC 6238: SHA-1, 30 s, 6 digits), the format every authenticator app reads.
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32Encode(buf) {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s) {
  let bits = 0, value = 0; const out = [];
  for (const ch of s.replace(/=+$/, "").toUpperCase()) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("bad base32");
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
export const newTotpSecret = () => base32Encode(crypto.randomBytes(20));

export function totpAt(secretB32, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac("sha1", base32Decode(secretB32)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

// Returns the matching time step (to block reuse), or null. Accepts one step of clock drift.
export function checkTotp(secretB32, code, lastStep, now = Date.now()) {
  const clean = String(code ?? "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(clean)) return null;
  const step = Math.floor(now / 30000);
  for (const s of [step - 1, step, step + 1]) {
    if (lastStep != null && s <= lastStep) continue;
    if (safeEqual(totpAt(secretB32, s), clean)) return s;
  }
  return null;
}

// --- Rate limits. shortcut: memory only, per process; move to Redis or the DB if you run more than one instance.
export class RateLimiter {
  #hits = new Map();
  hit(key, limit, windowMs, now = Date.now()) {
    if (this.#hits.size > 50_000) for (const [k, v] of this.#hits) if (v.reset <= now) this.#hits.delete(k);
    let e = this.#hits.get(key);
    if (!e || e.reset <= now) this.#hits.set(key, (e = { count: 0, reset: now + windowMs }));
    e.count++;
    return e.count <= limit;
  }
  count(key, now = Date.now()) {
    const e = this.#hits.get(key);
    return e && e.reset > now ? e.count : 0;
  }
}

// --- SSH public keys from host PCs. Strict: only ed25519, rebuilt from the decoded bytes,
// so nothing the client sends (like extra options or new lines) can reach authorized_keys output.
export function parseEd25519Key(input) {
  const m = /^ssh-ed25519 ([A-Za-z0-9+/]{68}) ?[\x20-\x7e]{0,200}$/.exec(String(input ?? "").trim());
  if (!m) return null;
  const blob = Buffer.from(m[1], "base64");
  if (blob.length !== 51 || blob.readUInt32BE(0) !== 11 || blob.toString("latin1", 4, 15) !== "ssh-ed25519" || blob.readUInt32BE(15) !== 32) return null;
  return { key: `ssh-ed25519 ${blob.toString("base64")}`, fingerprint: `SHA256:${crypto.createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}` };
}

export function maskEmail(email) {
  const [local, domain] = String(email).split("@");
  return `${local.slice(0, 1)}***@${domain}`;
}
