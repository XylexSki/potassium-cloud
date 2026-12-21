import { test } from "node:test";
import assert from "node:assert/strict";
import { cookieNames } from "../src/app.js";
import { client, csrfFrom, makeUser, nextTotp, PASSWORD, signIn, startApp, submit } from "./helpers.js";

test("sign-up needs a verified email, and the session cookie is locked down", async () => {
  const t = await startApp();
  try {
    const c = client();
    await submit(c, `${t.app}/register`, `${t.app}/register`, { email: "ana@example.com", password: PASSWORD, confirm: PASSWORD });
    const login = await submit(c, `${t.app}/login`, `${t.app}/login`, { email: "ana@example.com", password: PASSWORD });
    assert.equal(login.status, 403, "unverified email can't sign in");
    assert.match(login.text, /Verify your email first/);

    const token = /token=([A-Za-z0-9_-]+)/.exec(t.mails.at(-1).text)[1];
    assert.equal((await c.get(`${t.app}/verify-email?token=${token}`)).status, 200, "GET only shows a button (mail scanners can't use the link)");
    assert.equal((await submit(c, `${t.app}/verify-email?token=${token}`, `${t.app}/verify-email`, { token })).headers.location, "/login?m=verified");
    assert.equal((await submit(c, `${t.app}/verify-email?token=${token}`, `${t.app}/verify-email`, { token })).status, 400, "link works once");

    const ok = await submit(c, `${t.app}/login`, `${t.app}/login`, { email: "ana@example.com", password: PASSWORD });
    assert.equal(ok.headers.location, "/machines");
    const cookie = ok.headers["set-cookie"].find((s) => s.startsWith("sid="));
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Path=\//);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE id_hash = ?").get(cookie.split(/[=;]/)[1]).n, 0, "only the hash is stored");

    const https = cookieNames({ appOrigin: "https://cloud.example.com" });
    assert.deepEqual([https.secure, https.sid, https.ss], [true, "__Host-sid", "__Host-ss"]);
  } finally { await t.close(); }
});

test("sign-up and reset don't reveal which emails have accounts", async () => {
  const t = await startApp();
  try {
    await makeUser(t, "ben@example.com", { mfa: false });
    const a = await submit(client(), `${t.app}/register`, `${t.app}/register`, { email: "ben@example.com", password: PASSWORD, confirm: PASSWORD });
    const b = await submit(client(), `${t.app}/register`, `${t.app}/register`, { email: "nobody@example.com", password: PASSWORD, confirm: PASSWORD });
    assert.equal(a.status, b.status);
    assert.equal(a.text.replace(/value="[^"]+"/g, ""), b.text.replace(/value="[^"]+"/g, ""));
    const f1 = await submit(client(), `${t.app}/forgot`, `${t.app}/forgot`, { email: "ben@example.com" });
    const f2 = await submit(client(), `${t.app}/forgot`, `${t.app}/forgot`, { email: "nobody@example.com" });
    assert.equal(f1.text.replace(/value="[^"]+"/g, ""), f2.text.replace(/value="[^"]+"/g, ""));
  } finally { await t.close(); }
});

test("CSRF: forms need the token, and other sites' Origin is refused", async () => {
  const t = await startApp();
  try {
    const u = await makeUser(t, "cy@example.com", { mfa: false });
    assert.equal((await u.c.post(`${t.app}/logout`, {})).status, 403, "no token");
    const token = csrfFrom((await u.c.get(`${t.app}/security`)).text);
    assert.equal((await u.c.post(`${t.app}/logout`, { _csrf: token }, { origin: "https://evil.example" })).status, 403, "foreign origin");
    assert.equal((await u.c.post(`${t.app}/logout`, { _csrf: "x".repeat(43) })).status, 403, "wrong token");
    assert.equal((await u.c.get(`${t.app}/machines`)).status, 200, "still signed in");
    const page = await u.c.get(`${t.app}/machines`);
    assert.match(page.headers["content-security-policy"], /script-src 'self'/);
    assert.equal(page.headers["x-frame-options"], "DENY");
    assert.equal(page.headers["cache-control"], "no-store");
  } finally { await t.close(); }
});

test("brute force: too many wrong passwords block that account for a while", async () => {
  const t = await startApp();
  try {
    await makeUser(t, "dee@example.com", { mfa: false });
    const c = client();
    for (let i = 0; i < 10; i++) {
      assert.equal((await submit(c, `${t.app}/login`, `${t.app}/login`, { email: "dee@example.com", password: "wrong password!" })).status, 401);
    }
    const blocked = await submit(c, `${t.app}/login`, `${t.app}/login`, { email: "dee@example.com", password: PASSWORD });
    assert.equal(blocked.status, 429, "even the right password waits");
    const failed = t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'sign_in_failed'").get().n;
    assert.equal(failed, 10);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE detail LIKE '%wrong%'").get().n, 0, "passwords never logged");
  } finally { await t.close(); }
});

test("sign-out, password change and reset revoke sessions", async () => {
  const t = await startApp();
  try {
    const u = await makeUser(t, "eve@example.com", { mfa: false });
    const other = await signIn(t, u);
    assert.equal((await other.get(`${t.app}/machines`)).status, 200);

    // Sign-out kills the session on the server, not just the cookie.
    const stolen = { ...other.jar.get(new URL(t.app).host) };
    await submit(other, `${t.app}/machines`, `${t.app}/logout`);
    const replay = client(); replay.jar.set(new URL(t.app).host, stolen);
    assert.equal((await replay.get(`${t.app}/machines`)).headers.location, "/login", "stolen cookie is dead after sign-out");

    const second = await signIn(t, u);
    const changed = await submit(u.c, `${t.app}/security`, `${t.app}/security/password`, { current: PASSWORD, password: "a brand new password", confirm: "a brand new password" });
    assert.equal(changed.headers.location, "/security?m=password");
    assert.equal((await second.get(`${t.app}/machines`)).headers.location, "/login", "other devices signed out");
    assert.equal((await u.c.get(`${t.app}/machines`)).status, 200, "this device stays signed in");

    await submit(client(), `${t.app}/forgot`, `${t.app}/forgot`, { email: "eve@example.com" });
    const token = /reset\?token=([A-Za-z0-9_-]+)/.exec(t.mails.at(-1).text)[1];
    const reset = await submit(client(), `${t.app}/reset?token=${token}`, `${t.app}/reset`, { token, password: "third password here", confirm: "third password here" });
    assert.equal(reset.headers.location, "/login?m=reset");
    assert.equal((await u.c.get(`${t.app}/machines`)).headers.location, "/login", "reset signs out everyone");
    assert.equal((await submit(client(), `${t.app}/reset?token=${token}`, `${t.app}/reset`, { token, password: "fourth password here", confirm: "fourth password here" })).status, 400, "reset link works once");
  } finally { await t.close(); }
});

test("two-step sign-in: required after setup, codes work once, recovery codes work once", async () => {
  const t = await startApp();
  try {
    const u = await makeUser(t, "fin@example.com");
    assert.equal(u.recoveryCodes.length, 10);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM users WHERE totp_secret_enc LIKE ?").get(`%${u.secret}%`).n, 0, "secret is encrypted at rest");

    const c = client();
    const step1 = await submit(c, `${t.app}/login`, `${t.app}/login`, { email: u.email, password: PASSWORD });
    assert.equal(step1.headers.location, "/login/mfa");
    assert.equal((await c.get(`${t.app}/machines`)).headers.location, "/login", "password alone gives no access");
    assert.equal((await submit(c, `${t.app}/login/mfa`, `${t.app}/login/mfa`, { code: "000000" })).status, 401);
    const code = nextTotp(t, u);
    assert.equal((await submit(c, `${t.app}/login/mfa`, `${t.app}/login/mfa`, { code })).headers.location, "/machines");

    const replay = client();
    await submit(replay, `${t.app}/login`, `${t.app}/login`, { email: u.email, password: PASSWORD });
    assert.equal((await submit(replay, `${t.app}/login/mfa`, `${t.app}/login/mfa`, { code })).status, 401, "same code refused twice");
    assert.equal((await submit(replay, `${t.app}/login/mfa`, `${t.app}/login/mfa`, { code: u.recoveryCodes[0].toLowerCase() })).headers.location, "/machines", "recovery code works");
    assert.ok(t.mails.some((m) => m.subject === "A recovery code was used"));

    const again = client();
    await submit(again, `${t.app}/login`, `${t.app}/login`, { email: u.email, password: PASSWORD });
    assert.equal((await submit(again, `${t.app}/login/mfa`, `${t.app}/login/mfa`, { code: u.recoveryCodes[0] })).status, 401, "recovery code works once");
  } finally { await t.close(); }
});
