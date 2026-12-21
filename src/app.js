import express from "express";
import crypto from "node:crypto";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import * as S from "./security.js";
import * as V from "./views.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const MIN = 60_000;
export const IDLE_MS = 8 * 60 * MIN;          // signed out after 8 hours without activity
export const ABSOLUTE_MS = 7 * 24 * 60 * MIN; // and after 7 days no matter what
const PENDING_MFA_MS = 10 * MIN;
const PAIR_CODE_MS = 10 * MIN;
const LAUNCH_TICKET_MS = MIN;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
const FLASH = {
  verified: "Email confirmed. You can sign in now.",
  reset: "Password changed. Sign in with the new one.",
  unlinked: "PC unlinked. Its key no longer works.",
  password: "Password changed. Other devices were signed out.",
  revoked: "Signed out the other device(s).",
};

export function parseCookies(header = "") {
  const out = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function cookieNames(config) {
  const secure = config.appOrigin.startsWith("https:");
  const p = secure ? "__Host-" : ""; // __Host- cookies: Secure, Path=/, no Domain, so no other subdomain can set them
  return { secure, sid: `${p}sid`, pre: `${p}pre`, ss: `${p}ss` };
}

export function tunnelProbe(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(500, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

export function createApp({ config, db, mail, stream }) {
  const app = express();
  const names = cookieNames(config);
  const rl = new S.RateLimiter();
  const q = (sql) => db.prepare(sql);
  const now = () => Date.now();

  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy ? "loopback" : false);

  app.use((req, res, next) => {
    res.set({
      "Content-Security-Policy": `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self' ${config.streamOrigin}; frame-ancestors 'none'; base-uri 'none'`,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin", // "no-referrer" would make Chrome send Origin: null on form posts
      "X-Frame-Options": "DENY",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
      "Cache-Control": "no-store",
    });
    if (names.secure) res.set("Strict-Transport-Security", "max-age=31536000");
    next();
  });

  app.get("/healthz", (req, res) => res.type("text").send("ok"));
  app.use("/static", express.static(join(root, "public"), { index: false, setHeaders: (r) => r.set("Cache-Control", "public, max-age=3600") }));
  // Host-PC scripts, served as plain text so people can read them before running.
  app.use("/host", express.static(join(root, "host"), { index: false, setHeaders: (r) => r.set("Content-Type", "text/plain; charset=utf-8") }));

  const audit = (req, userId, event, detail = null) =>
    q("INSERT INTO audit_log (at, user_id, event, ip, detail) VALUES (?, ?, ?, ?, ?)").run(now(), userId ?? null, event, req.ip ?? null, detail);

  const page = (req, res, p, status = 200) =>
    res.status(status).type("html").send(String(V.layout({ ...p, user: req.user, csrf: req.csrf })));
  const tooMany = (req, res) => page(req, res, V.errorPage(429, "Too many tries. Wait a few minutes and try again."), 429);

  // --- Load the session from its cookie, and work out the CSRF token for this browser.
  app.use((req, res, next) => {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[names.sid];
    const t = now();
    if (token) {
      const row = q(`SELECT s.rowid AS rowid, s.*, u.email, u.email_verified_at, u.totp_enabled_at, u.disabled_at
                     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`).get(S.sha256(token));
      if (row && row.expires_at > t && row.last_seen_at > t - IDLE_MS && !row.disabled_at) {
        req.session = row;
        req.sessionToken = token;
        if (row.mfa_ok && row.email_verified_at) req.user = { id: row.user_id, email: row.email, totpEnabled: !!row.totp_enabled_at };
        if (t - row.last_seen_at > MIN) q("UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?").run(t, row.id_hash);
      } else if (row) {
        q("DELETE FROM sessions WHERE id_hash = ?").run(row.id_hash);
      }
    }
    let base = req.sessionToken;
    if (!base) {
      base = cookies[names.pre];
      if (!/^[A-Za-z0-9_-]{43}$/.test(base ?? "")) {
        base = S.newToken();
        res.cookie(names.pre, base, { httpOnly: true, secure: names.secure, sameSite: "lax", path: "/" });
      }
    }
    req.csrf = S.csrfToken(config.secret, base);
    next();
  });

  app.use(express.urlencoded({ extended: false, limit: "10kb", parameterLimit: 20 }));
  app.use("/api", express.json({ limit: "4kb" }));

  // --- CSRF: every browser form POST needs our token, and a foreign Origin is refused.
  app.use((req, res, next) => {
    if (req.method !== "POST" || req.path.startsWith("/api/")) return next();
    const origin = req.get("origin");
    if ((origin && origin !== config.appOrigin) || !S.safeEqual(req.body?._csrf ?? "", req.csrf)) {
      return page(req, res, V.errorPage(403, "This form expired. Go back, reload the page and try again."), 403);
    }
    next();
  });

  const requireUser = (req, res, next) => (req.user ? next() : res.redirect(303, "/login"));
  const requireMfa = (req, res, next) => (req.user.totpEnabled ? next() : res.redirect(303, "/security"));
  const str = (v, max = 256) => (typeof v === "string" ? v.slice(0, max) : "");

  function startSession(req, res, userId, mfaOk) {
    if (req.sessionToken) q("DELETE FROM sessions WHERE id_hash = ?").run(S.sha256(req.sessionToken)); // new id on every sign-in step
    const token = S.newToken();
    const t = now();
    const life = mfaOk ? ABSOLUTE_MS : PENDING_MFA_MS;
    q(`INSERT INTO sessions (id_hash, user_id, mfa_ok, created_at, last_seen_at, expires_at, ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(S.sha256(token), userId, mfaOk ? 1 : 0, t, t, t + life, req.ip ?? null, str(req.get("user-agent"), 200));
    res.cookie(names.sid, token, { httpOnly: true, secure: names.secure, sameSite: "lax", path: "/", maxAge: life });
  }

  function signOutOthers(req, userId) {
    q("DELETE FROM sessions WHERE user_id = ? AND id_hash != ?").run(userId, req.session ? req.session.id_hash : "");
    stream.sweepNow();
  }

  // Checks a TOTP code or an unused recovery code. Each works only once.
  function useSecondFactor(user, code) {
    if (!user.totp_secret_enc) return null;
    const step = S.checkTotp(S.decrypt(config.secret, user.totp_secret_enc), code, user.totp_last_step);
    if (step !== null) {
      const r = q("UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)").run(step, user.id, step);
      return r.changes ? "totp" : null;
    }
    const norm = S.normalizeCode(code);
    if (norm.length !== 10) return null;
    const r = q("UPDATE recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL").run(now(), user.id, S.sha256(norm));
    return r.changes ? "recovery" : null;
  }

  function newRecoveryCodes(userId) {
    const codes = Array.from({ length: 10 }, S.newRecoveryCode);
    q("DELETE FROM recovery_codes WHERE user_id = ?").run(userId);
    for (const c of codes) q("INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)").run(userId, S.sha256(S.normalizeCode(c)));
    return codes;
  }

  function emailToken(userId, purpose, lifeMs) {
    const token = S.newToken();
    q("DELETE FROM email_tokens WHERE user_id = ? AND purpose = ? AND used_at IS NULL").run(userId, purpose);
    q("INSERT INTO email_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, ?, ?)").run(S.sha256(token), userId, purpose, now() + lifeMs);
    return token;
  }

  function useEmailToken(token, purpose) {
    const row = q("SELECT * FROM email_tokens WHERE token_hash = ? AND purpose = ? AND used_at IS NULL AND expires_at > ?").get(S.sha256(str(token, 64)), purpose, now());
    if (!row) return null;
    return q("UPDATE email_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL").run(now(), row.token_hash).changes ? row : null;
  }

  const sendVerify = (user) =>
    mail(user.email, "Confirm your Potassium Cloud email", `Confirm your email by opening this link (valid 24 hours):\n\n${config.appOrigin}/verify-email?token=${emailToken(user.id, "verify", 24 * 60 * MIN)}\n\nIf you didn't create an account, ignore this email.`);
  const notify = (userId, subject, text) => {
    const u = q("SELECT email FROM users WHERE id = ?").get(userId);
    if (u) mail(u.email, subject, `${text}\n\nIf this wasn't you, sign in, unlink any PC you don't know, and change your password.\n${config.appOrigin}/security`);
  };

  // --- Pages
  app.get("/", (req, res) => (req.user ? res.redirect(303, "/machines") : page(req, res, V.homePage())));

  app.get("/register", (req, res) => page(req, res, V.registerPage({ csrf: req.csrf })));
  app.post("/register", async (req, res) => {
    if (!rl.hit(`register:${req.ip}`, 10, 60 * MIN)) return tooMany(req, res);
    const email = str(req.body.email, 254).trim();
    const password = str(req.body.password, 1024);
    const err = !EMAIL_RE.test(email) ? "Enter a valid email address."
      : S.passwordProblem(password) ?? (password !== req.body.confirm ? "The two passwords don't match." : null);
    if (err) return page(req, res, V.registerPage({ csrf: req.csrf, err, email }), 400);
    const existing = q("SELECT id, email, email_verified_at FROM users WHERE email = ?").get(email);
    if (existing) {
      await S.burnPasswordTime(password); // same timing and same answer, so nobody can test which emails have accounts
      if (!existing.email_verified_at) sendVerify(existing);
    } else {
      const r = q("INSERT INTO users (email, password_hash, created_at) VALUES (?, ?, ?)").run(email, await S.hashPassword(password), now());
      const id = Number(r.lastInsertRowid);
      audit(req, id, "account_created");
      sendVerify({ id, email });
    }
    page(req, res, V.messagePage("Check your email", "If this address can be used, we sent it a link. Open it to confirm your email, then sign in.", { href: "/login", label: "Go to sign in" }));
  });

  app.get("/verify-email", (req, res) => page(req, res, V.verifyEmailPage({ csrf: req.csrf, token: str(req.query.token, 64) })));
  app.post("/verify-email", (req, res) => {
    const row = useEmailToken(req.body.token, "verify");
    if (!row) return page(req, res, V.messagePage("Link expired", "This link is wrong, used or expired. Sign in to get a new one.", { href: "/login", label: "Sign in" }), 400);
    q("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?").run(now(), row.user_id);
    audit(req, row.user_id, "email_verified");
    res.redirect(303, "/login?m=verified");
  });

  app.post("/resend-verification", (req, res) => {
    if (!rl.hit(`resend:${req.ip}`, 5, 60 * MIN)) return tooMany(req, res);
    const u = q("SELECT id, email, email_verified_at FROM users WHERE email = ?").get(str(req.body.email, 254).trim());
    if (u && !u.email_verified_at) sendVerify(u);
    page(req, res, V.messagePage("Check your email", "If that account still needs confirming, we sent a new link."));
  });

  app.get("/login", (req, res) => {
    if (req.user) return res.redirect(303, "/machines");
    if (req.session && !req.session.mfa_ok) return res.redirect(303, "/login/mfa");
    page(req, res, V.loginPage({ csrf: req.csrf, note: FLASH[req.query.m] }));
  });
  app.post("/login", async (req, res) => {
    const email = str(req.body.email, 254).trim();
    const password = str(req.body.password, 1024);
    const accountKey = `login:${email.toLowerCase()}`;
    if (!rl.hit(`login-ip:${req.ip}`, 30, 15 * MIN) || rl.count(accountKey) >= 10) return tooMany(req, res); // 10 failures per account per 15 min
    const user = q("SELECT * FROM users WHERE email = ?").get(email);
    const ok = user && !user.disabled_at ? await S.verifyPassword(password, user.password_hash) : (await S.burnPasswordTime(password), false);
    if (!ok) {
      rl.hit(accountKey, 10, 15 * MIN);
      if (user) audit(req, user.id, "sign_in_failed");
      return page(req, res, V.loginPage({ csrf: req.csrf, err: "Wrong email or password.", email }), 401);
    }
    if (!user.email_verified_at) return page(req, res, V.verifyFirstPage({ csrf: req.csrf, email }), 403);
    const mfa = !!user.totp_enabled_at;
    startSession(req, res, user.id, !mfa);
    if (!mfa) audit(req, user.id, "signed_in");
    res.redirect(303, mfa ? "/login/mfa" : "/machines");
  });

  app.get("/login/mfa", (req, res) => (req.session && !req.session.mfa_ok ? page(req, res, V.mfaLoginPage({ csrf: req.csrf })) : res.redirect(303, "/login")));
  app.post("/login/mfa", (req, res) => {
    const s = req.session;
    if (!s || s.mfa_ok) return res.redirect(303, "/login");
    if (!rl.hit(`mfa:${s.user_id}`, 10, 15 * MIN)) return tooMany(req, res);
    const user = q("SELECT * FROM users WHERE id = ?").get(s.user_id);
    const used = useSecondFactor(user, str(req.body.code, 20));
    if (!used) {
      audit(req, user.id, "two_step_failed");
      return page(req, res, V.mfaLoginPage({ csrf: req.csrf, err: "That code didn't work." }), 401);
    }
    startSession(req, res, user.id, true);
    audit(req, user.id, "signed_in", used === "recovery" ? "with recovery code" : null);
    if (used === "recovery") notify(user.id, "A recovery code was used", "Someone signed in to your Potassium Cloud account with a recovery code.");
    res.redirect(303, "/machines");
  });

  app.post("/logout", (req, res) => {
    if (req.session) {
      q("DELETE FROM sessions WHERE id_hash = ?").run(req.session.id_hash);
      stream.sweepNow();
    }
    res.clearCookie(names.sid, { httpOnly: true, secure: names.secure, sameSite: "lax", path: "/" });
    res.redirect(303, "/");
  });

  app.get("/forgot", (req, res) => page(req, res, V.forgotPage({ csrf: req.csrf })));
  app.post("/forgot", (req, res) => {
    if (!rl.hit(`forgot:${req.ip}`, 5, 60 * MIN)) return tooMany(req, res);
    const u = q("SELECT id, email FROM users WHERE email = ? AND disabled_at IS NULL").get(str(req.body.email, 254).trim());
    if (u) mail(u.email, "Reset your Potassium Cloud password", `Choose a new password here (valid 1 hour):\n\n${config.appOrigin}/reset?token=${emailToken(u.id, "reset", 60 * MIN)}\n\nIf you didn't ask for this, ignore this email.`);
    page(req, res, V.messagePage("Check your email", "If an account uses this address, we sent it a reset link."));
  });

  app.get("/reset", (req, res) => page(req, res, V.resetPage({ csrf: req.csrf, token: str(req.query.token, 64) })));
  app.post("/reset", async (req, res) => {
    const token = str(req.body.token, 64);
    const password = str(req.body.password, 1024);
    const err = S.passwordProblem(password) ?? (password !== req.body.confirm ? "The two passwords don't match." : null);
    if (err) return page(req, res, V.resetPage({ csrf: req.csrf, token, err }), 400);
    const row = useEmailToken(token, "reset");
    if (!row) return page(req, res, V.messagePage("Link expired", "This reset link is wrong, used or expired.", { href: "/forgot", label: "Get a new link" }), 400);
    q("UPDATE users SET password_hash = ?, email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?").run(await S.hashPassword(password), now(), row.user_id);
    q("DELETE FROM sessions WHERE user_id = ?").run(row.user_id); // two-step sign-in still applies at the next sign-in
    stream.sweepNow();
    audit(req, row.user_id, "password_reset");
    notify(row.user_id, "Your password was changed", "Your Potassium Cloud password was reset and all devices were signed out.");
    res.redirect(303, "/login?m=reset");
  });

  // --- PCs. Every query filters by the signed-in user's id, so other people's PCs are never found.
  const myMachine = (req) => q("SELECT * FROM machines WHERE public_id = ? AND user_id = ? AND revoked_at IS NULL").get(str(req.params.pid, 64), req.user.id);

  app.get("/machines", requireUser, async (req, res) => {
    const machines = q("SELECT id, public_id, name, created_at FROM machines WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at").all(req.user.id);
    await Promise.all(machines.map(async (m) => { m.online = await tunnelProbe(config.tunnel.portBase + m.id); }));
    page(req, res, { ...V.machinesPage({ csrf: req.csrf, machines, mfaEnabled: req.user.totpEnabled }), flash: FLASH[req.query.m] });
  });

  app.post("/machines/pair", requireUser, requireMfa, (req, res) => {
    if (!rl.hit(`pair:${req.user.id}`, 10, 60 * MIN)) return tooMany(req, res);
    q("DELETE FROM pairing_codes WHERE user_id = ? AND used_at IS NULL AND expires_at <= ?").run(req.user.id, now());
    const open = q("SELECT COUNT(*) AS n FROM pairing_codes WHERE user_id = ? AND used_at IS NULL AND expires_at > ?").get(req.user.id, now()).n;
    if (open >= 3) return page(req, res, V.errorPage(429, "You have 3 unused codes. Use one or wait 10 minutes."), 429);
    const code = S.newPairingCode();
    q("INSERT INTO pairing_codes (user_id, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?)").run(req.user.id, S.sha256(S.normalizeCode(code)), now(), now() + PAIR_CODE_MS);
    audit(req, req.user.id, "pairing_code_created");
    page(req, res, V.pairCodePage({ code, appOrigin: config.appOrigin }));
  });

  app.post("/machines/:pid/launch", requireUser, requireMfa, (req, res) => {
    const m = myMachine(req);
    if (!m) return page(req, res, V.errorPage(404, "PC not found."), 404);
    const ticket = S.newToken();
    q("INSERT INTO launch_tickets (ticket_hash, user_id, machine_id, session_hash, expires_at) VALUES (?, ?, ?, ?, ?)").run(S.sha256(ticket), req.user.id, m.id, req.session.id_hash, now() + LAUNCH_TICKET_MS);
    audit(req, req.user.id, "pc_opened", m.name);
    page(req, res, V.launchPage({ streamOrigin: config.streamOrigin, ticket, name: m.name }));
  });

  app.post("/machines/:pid/revoke", requireUser, (req, res) => {
    const m = myMachine(req);
    if (!m) return page(req, res, V.errorPage(404, "PC not found."), 404);
    q("UPDATE machines SET revoked_at = ? WHERE id = ? AND user_id = ?").run(now(), m.id, req.user.id);
    stream.sweepNow();
    audit(req, req.user.id, "pc_unlinked", m.name);
    notify(req.user.id, "A PC was unlinked", `The PC "${m.name}" was unlinked from your Potassium Cloud account.`);
    res.redirect(303, "/machines?m=unlinked");
  });

  // --- Security settings
  const securityData = (req) => ({
    csrf: req.csrf,
    user: q("SELECT totp_enabled_at FROM users WHERE id = ?").get(req.user.id),
    sessions: q("SELECT rowid AS rowid, ip, user_agent, last_seen_at FROM sessions WHERE user_id = ? AND mfa_ok = 1 AND expires_at > ? ORDER BY last_seen_at DESC").all(req.user.id, now()),
    currentRowid: req.session.rowid,
    events: q("SELECT at, event, ip, detail FROM audit_log WHERE user_id = ? ORDER BY id DESC LIMIT 20").all(req.user.id),
  });
  const securityPage = (req, res, flash, status = 200) => page(req, res, { ...V.securityPage(securityData(req)), flash }, status);

  app.get("/security", requireUser, (req, res) => securityPage(req, res, FLASH[req.query.m]));

  async function checkPassword(req, res, field = "password") {
    if (!rl.hit(`pw:${req.user.id}`, 10, 15 * MIN)) { tooMany(req, res); return null; }
    const user = q("SELECT * FROM users WHERE id = ?").get(req.user.id);
    if (await S.verifyPassword(str(req.body[field], 1024), user.password_hash)) return user;
    audit(req, user.id, "password_check_failed");
    securityPage(req, res, "Wrong password.", 401);
    return null;
  }

  async function mfaSetup(req, res, secret, err) {
    const blob = S.encrypt(config.secret, JSON.stringify({ u: req.user.id, s: secret, e: now() + 15 * MIN }));
    const uri = `otpauth://totp/${encodeURIComponent(`Potassium Cloud:${req.user.email}`)}?secret=${secret}&issuer=${encodeURIComponent("Potassium Cloud")}`;
    const qrSvg = await QRCode.toString(uri, { type: "svg", margin: 2, errorCorrectionLevel: "M" });
    page(req, res, V.mfaSetupPage({ csrf: req.csrf, qrSvg, secret: secret.replace(/(.{4})/g, "$1 ").trim(), blob, err }), err ? 400 : 200);
  }

  app.post("/security/mfa/start", requireUser, async (req, res) => {
    const user = await checkPassword(req, res);
    if (!user) return;
    if (user.totp_enabled_at && !useSecondFactor(user, str(req.body.code, 20))) return securityPage(req, res, "That code didn't work.", 401);
    await mfaSetup(req, res, S.newTotpSecret());
  });

  app.post("/security/mfa/confirm", requireUser, async (req, res) => {
    let pending;
    try { pending = JSON.parse(S.decrypt(config.secret, str(req.body.blob, 1000))); } catch { pending = null; }
    if (!pending || pending.u !== req.user.id || pending.e < now()) return securityPage(req, res, "Setup took too long. Start again.", 400);
    const step = S.checkTotp(pending.s, str(req.body.code, 20), null);
    if (step === null) return mfaSetup(req, res, pending.s, "That code didn't work. Check the time on your phone and try again.");
    q("UPDATE users SET totp_secret_enc = ?, totp_enabled_at = ?, totp_last_step = ? WHERE id = ?").run(S.encrypt(config.secret, pending.s), now(), step, req.user.id);
    const codes = newRecoveryCodes(req.user.id);
    signOutOthers(req, req.user.id);
    audit(req, req.user.id, "two_step_turned_on");
    notify(req.user.id, "Two-step sign-in was set up", "A new authenticator app was set up for your Potassium Cloud account.");
    page(req, res, V.recoveryCodesPage({ codes }));
  });

  app.post("/security/recovery-codes", requireUser, async (req, res) => {
    const user = await checkPassword(req, res);
    if (!user) return;
    if (!user.totp_enabled_at) return res.redirect(303, "/security");
    const codes = newRecoveryCodes(user.id);
    audit(req, user.id, "recovery_codes_replaced");
    page(req, res, V.recoveryCodesPage({ codes }));
  });

  app.post("/security/password", requireUser, async (req, res) => {
    const user = await checkPassword(req, res, "current");
    if (!user) return;
    const password = str(req.body.password, 1024);
    const err = S.passwordProblem(password) ?? (password !== req.body.confirm ? "The two new passwords don't match." : null);
    if (err) return securityPage(req, res, err, 400);
    q("UPDATE users SET password_hash = ? WHERE id = ?").run(await S.hashPassword(password), user.id);
    signOutOthers(req, user.id);
    audit(req, user.id, "password_changed");
    notify(user.id, "Your password was changed", "Your Potassium Cloud password was changed and other devices were signed out.");
    res.redirect(303, "/security?m=password");
  });

  app.post("/security/sessions/:rowid/revoke", requireUser, (req, res) => {
    q("DELETE FROM sessions WHERE rowid = ? AND user_id = ? AND id_hash != ?").run(Number(req.params.rowid) || 0, req.user.id, req.session.id_hash);
    stream.sweepNow();
    audit(req, req.user.id, "device_signed_out");
    res.redirect(303, "/security?m=revoked");
  });

  app.post("/security/sessions/revoke-others", requireUser, (req, res) => {
    signOutOthers(req, req.user.id);
    audit(req, req.user.id, "other_devices_signed_out");
    res.redirect(303, "/security?m=revoked");
  });

  app.get("/check", requireUser, (req, res) => page(req, res, V.checkPage()));

  // --- Pairing API, called by the script on the host PC. The one-time code is the only credential.
  const apiError = (res, status, error) => res.status(status).json({ error });
  const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

  app.post("/api/pair/claim", (req, res) => {
    if (!rl.hit(`claim:${req.ip}`, 10, 15 * MIN)) return apiError(res, 429, "Too many tries. Wait 15 minutes.");
    const name = str(req.body?.name, 64).trim();
    const key = S.parseEd25519Key(req.body?.publicKey);
    if (!NAME_RE.test(name) || !key) return apiError(res, 400, "Bad request: name or public key is invalid.");
    const t = now();
    const row = q(`SELECT p.id, p.user_id, u.email FROM pairing_codes p JOIN users u ON u.id = p.user_id
                   WHERE p.code_hash = ? AND p.used_at IS NULL AND p.claimed_at IS NULL AND p.expires_at > ?
                     AND u.email_verified_at IS NOT NULL AND u.totp_enabled_at IS NOT NULL AND u.disabled_at IS NULL`)
      .get(S.sha256(S.normalizeCode(req.body?.code).slice(0, 12)), t);
    if (!row) return apiError(res, 400, "That code is wrong, used or expired. Make a new one on the website.");
    if (q("SELECT 1 FROM machines WHERE ssh_public_key = ?").get(key.key)) return apiError(res, 409, "This key is already used. Run the script again to make a new key.");
    const claimToken = S.newToken();
    const r = q("UPDATE pairing_codes SET claim_hash = ?, claim_name = ?, claim_key = ?, claimed_at = ? WHERE id = ? AND claimed_at IS NULL").run(S.sha256(claimToken), name, key.key, t, row.id);
    if (!r.changes) return apiError(res, 400, "That code is wrong, used or expired. Make a new one on the website.");
    audit(req, row.user_id, "pc_link_started", name);
    res.json({ claimToken, account: S.maskEmail(row.email), name, fingerprint: key.fingerprint });
  });

  app.post("/api/pair/confirm", (req, res) => {
    if (!rl.hit(`confirm:${req.ip}`, 10, 15 * MIN)) return apiError(res, 429, "Too many tries. Wait 15 minutes.");
    const t = now();
    const row = q(`SELECT p.* FROM pairing_codes p JOIN users u ON u.id = p.user_id
                   WHERE p.claim_hash = ? AND p.used_at IS NULL AND p.expires_at > ? AND u.disabled_at IS NULL`)
      .get(S.sha256(str(req.body?.claimToken, 64)), t);
    if (!row) return apiError(res, 400, "Linking expired. Make a new code on the website and run the script again.");
    const publicId = S.base32Encode(crypto.randomBytes(15)).toLowerCase();
    let machineId;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!q("UPDATE pairing_codes SET used_at = ? WHERE id = ? AND used_at IS NULL").run(t, row.id).changes) throw Object.assign(new Error("used"), { status: 400 });
      machineId = Number(q("INSERT INTO machines (public_id, user_id, name, ssh_public_key, created_at) VALUES (?, ?, ?, ?, ?)").run(publicId, row.user_id, row.claim_name, row.claim_key, t).lastInsertRowid);
      if (config.tunnel.portBase + machineId > config.tunnel.portMax) throw Object.assign(new Error("full"), { status: 503 });
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      if (err.status === 503) return apiError(res, 503, "This server has no free tunnel ports. Ask the operator to raise TUNNEL_PORT_MAX.");
      if (err.status === 400 || /UNIQUE/.test(err.message)) return apiError(res, 400, "Linking failed: code already used or key already linked.");
      throw err;
    }
    audit(req, row.user_id, "pc_linked", row.claim_name);
    notify(row.user_id, "A PC was linked to your account", `A PC named "${row.claim_name}" was linked to your Potassium Cloud account.`);
    res.json({
      machineId: publicId,
      pathPrefix: `/m/${publicId}`,
      forwardedUserHeader: "X-Potassium-User",
      tunnel: { host: config.tunnel.host, port: config.tunnel.port, user: config.tunnel.user, remotePort: config.tunnel.portBase + machineId, hostKey: config.tunnel.hostKey },
    });
  });

  app.use((req, res) => page(req, res, V.errorPage(404, "Page not found."), 404));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === "entity.parse.failed" || err.type === "entity.too.large") return res.status(400).type("text").send("Bad request.");
    console.error(err.stack); // no request bodies or cookies in logs
    res.status(500).type("text").send("Something went wrong.");
  });

  return app;
}
