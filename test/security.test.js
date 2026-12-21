import { test } from "node:test";
import assert from "node:assert/strict";
import * as S from "../src/security.js";
import { escape, html } from "../src/html.js";
import { sshPublicKey } from "./helpers.js";

test("TOTP matches the RFC 6238 test vectors", () => {
  const secret = S.base32Encode(Buffer.from("12345678901234567890"));
  assert.equal(secret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.equal(S.totpAt(secret, Math.floor(59 / 30)), "287082");
  assert.equal(S.totpAt(secret, Math.floor(1111111109 / 30)), "081804");
  assert.equal(S.totpAt(secret, Math.floor(20000000000 / 30)), "353130");
});

test("a TOTP code can't be used twice and old codes are refused", () => {
  const secret = S.newTotpSecret();
  const now = Date.now(), step = Math.floor(now / 30000);
  assert.equal(S.checkTotp(secret, S.totpAt(secret, step), null, now), step);
  assert.equal(S.checkTotp(secret, S.totpAt(secret, step), step, now), null);
  assert.equal(S.checkTotp(secret, S.totpAt(secret, step - 3), null, now), null);
  assert.equal(S.checkTotp(secret, "abc", null, now), null);
});

test("passwords are hashed with scrypt and checked correctly", async () => {
  const h = await S.hashPassword("a long enough password");
  assert.match(h, /^scrypt\$32768\$8\$3\$/);
  assert.ok(await S.verifyPassword("a long enough password", h));
  assert.equal(await S.verifyPassword("a long enough passwore", h), false);
  assert.notEqual(h, await S.hashPassword("a long enough password"), "salted");
  assert.ok(S.passwordProblem("short"));
  assert.equal(S.passwordProblem("twelve chars"), null);
});

test("only clean ed25519 keys are accepted from host PCs", () => {
  const good = sshPublicKey();
  const parsed = S.parseEd25519Key(good);
  assert.equal(parsed.key, good.split(" ").slice(0, 2).join(" "));
  assert.match(parsed.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  const blob = good.split(" ")[1];
  for (const bad of [
    `${good}\nssh-ed25519 ${blob} second-line`,
    `command="sh" ${good}`,
    `ssh-rsa ${blob}`,
    `ssh-ed25519 ${blob.slice(0, -4)}AAAA`.replace(/.$/, "="),
    `ssh-ed25519 ${Buffer.alloc(51).toString("base64")}`,
    "",
    null,
  ]) assert.equal(S.parseEd25519Key(bad), null, String(bad));
});

test("encryption at rest round-trips and detects tampering", () => {
  const blob = S.encrypt("k".repeat(40), "JBSWY3DPEHPK3PXP");
  assert.equal(S.decrypt("k".repeat(40), blob), "JBSWY3DPEHPK3PXP");
  assert.throws(() => S.decrypt("other-key".repeat(5), blob));
  const raw = Buffer.from(blob, "base64url"); raw[raw.length - 1] ^= 1;
  assert.throws(() => S.decrypt("k".repeat(40), raw.toString("base64url")));
});

test("codes, CSRF tokens and the rate limiter", () => {
  assert.match(S.newPairingCode(), /^[A-HJKMNP-TV-Z2-9]{4}-[A-HJKMNP-TV-Z2-9]{4}-[A-HJKMNP-TV-Z2-9]{4}$/);
  assert.equal(S.normalizeCode(" abcd-efgh "), "ABCDEFGH");
  assert.notEqual(S.csrfToken("s".repeat(32), "a"), S.csrfToken("s".repeat(32), "b"));
  const rl = new S.RateLimiter();
  assert.ok(rl.hit("k", 2, 1000, 0) && rl.hit("k", 2, 1000, 0));
  assert.equal(rl.hit("k", 2, 1000, 0), false);
  assert.ok(rl.hit("k", 2, 1000, 1001), "window resets");
  assert.equal(S.maskEmail("alex@example.com"), "a***@example.com");
});

test("HTML templates escape values", () => {
  assert.equal(String(html`<p>${'<script>"x"</script>'}</p>`), "<p>&lt;script&gt;&quot;x&quot;&lt;/script&gt;</p>");
  assert.equal(escape("'&"), "&#39;&amp;");
});
