import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  client, fakeMoonlight, launch, makeUser, newPairingCode, openUpgrade, pairMachine, signIn, sshPublicKey, startApp, submit,
} from "./helpers.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("pairing: needs two-step sign-in, a one-time code, and a YES on the PC", async () => {
  const t = await startApp();
  try {
    const noMfa = await makeUser(t, "gil@example.com", { mfa: false });
    assert.equal((await submit(noMfa.c, `${t.app}/machines`, `${t.app}/machines/pair`)).headers.location, "/security");

    const u = await makeUser(t, "hal@example.com");
    const code = await newPairingCode(t, u);
    assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM pairing_codes WHERE code_hash LIKE ?").get(`%${code}%`).n, 0, "only the hash is stored");

    const pc = client();
    const bad = await pc.api(`${t.app}/api/pair/claim`, { code, name: "PC", publicKey: `${sshPublicKey()}\nssh-ed25519 AAAA evil` });
    assert.equal(bad.status, 400, "a key with an extra line is refused");
    assert.equal((await pc.api(`${t.app}/api/pair/claim`, { code: "AAAA-BBBB-CCCC", name: "PC", publicKey: sshPublicKey() })).status, 400, "wrong code");

    const claim = await pc.api(`${t.app}/api/pair/claim`, { code: code.toLowerCase(), name: "DESKTOP-1", publicKey: sshPublicKey() });
    assert.equal(claim.status, 200);
    assert.equal(claim.json().account, "h***@example.com", "the PC shows whose account it will join");
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM machines").get().n, 0, "nothing is linked before YES");
    assert.equal((await pc.api(`${t.app}/api/pair/claim`, { code, name: "OTHER", publicKey: sshPublicKey() })).status, 400, "code works once");

    assert.equal((await pc.api(`${t.app}/api/pair/confirm`, { claimToken: "x".repeat(43) })).status, 400, "made-up claim token");
    const cfg = await pc.api(`${t.app}/api/pair/confirm`, { claimToken: claim.json().claimToken });
    assert.equal(cfg.status, 200);
    const m = t.db.prepare("SELECT * FROM machines").get();
    assert.equal(m.user_id, u.id, "bound to the account that made the code");
    assert.equal(cfg.json().tunnel.remotePort, t.config.tunnel.portBase + m.id);
    assert.equal(cfg.json().pathPrefix, `/m/${m.public_id}`);
    assert.equal((await pc.api(`${t.app}/api/pair/confirm`, { claimToken: claim.json().claimToken })).status, 400, "confirm works once");
    assert.ok(t.mails.some((x) => x.to === u.email && /was linked/.test(x.subject)), "owner is emailed");

    const late = await newPairingCode(t, u);
    t.db.prepare("UPDATE pairing_codes SET expires_at = 1 WHERE used_at IS NULL").run();
    assert.equal((await pc.api(`${t.app}/api/pair/claim`, { code: late, name: "PC", publicKey: sshPublicKey() })).status, 400, "expired code");
    const audit = JSON.stringify(t.db.prepare("SELECT * FROM audit_log").all());
    assert.ok(!audit.includes(code) && !audit.includes(late) && !audit.includes(claim.json().claimToken), "no codes in the audit log");
  } finally { await t.close(); }
});

test("account isolation: nobody can see, open, unlink or stream another user's PC", async () => {
  const t = await startApp();
  const a = await makeUser(t, "ivy@example.com");
  const b = await makeUser(t, "jon@example.com");
  const pcA = await pairMachine(t, a, "IVY-PC");
  const pcB = await pairMachine(t, b, "JON-PC");
  const upA = await fakeMoonlight(t.config.tunnel.portBase + pcA.id);
  const upB = await fakeMoonlight(t.config.tunnel.portBase + pcB.id);
  try {
    assert.match((await a.c.get(`${t.app}/machines`)).text, /IVY-PC/);
    const listB = (await b.c.get(`${t.app}/machines`)).text;
    assert.doesNotMatch(listB, /IVY-PC/);
    assert.doesNotMatch(listB, new RegExp(pcA.machineId));

    assert.equal((await submit(b.c, `${t.app}/machines`, `${t.app}/machines/${pcA.machineId}/launch`)).status, 404, "can't open A's PC");
    assert.equal((await submit(b.c, `${t.app}/machines`, `${t.app}/machines/${pcA.machineId}/revoke`)).status, 404, "can't unlink A's PC");
    assert.equal(t.db.prepare("SELECT revoked_at FROM machines WHERE id = ?").get(pcA.id).revoked_at, null);

    // B has a valid stream session for B's own PC, then tries A's PC path with it.
    assert.equal((await launch(t, b, pcB.machineId)).r.headers.location, `/m/${pcB.machineId}/`);
    assert.equal((await b.c.get(`${t.st}/m/${pcB.machineId}/`)).status, 200);
    assert.equal((await b.c.get(`${t.st}/m/${pcA.machineId}/`)).status, 403, "B's stream session can't reach A's PC");
    assert.equal((await openUpgrade(t, b.c, `/m/${pcA.machineId}/api/host/stream/web_socket`)).status, 403);

    // A's own stream reaches only A's tunnel port, as A's user.
    await launch(t, a, pcA.machineId);
    const seen = (await a.c.get(`${t.st}/m/${pcA.machineId}/api/hosts`)).json();
    assert.equal(seen.headers["x-potassium-user"], `user-${a.id}`);
    assert.equal(seen.url, `/m/${pcA.machineId}/api/hosts`);
  } finally { await upA.close(); await upB.close(); await t.close(); }
});

test("stream proxy: header can't be forged, cookies stay out, tickets work once", async () => {
  const t = await startApp();
  const u = await makeUser(t, "kim@example.com");
  const pc = await pairMachine(t, u);
  const up = await fakeMoonlight(t.config.tunnel.portBase + pc.id);
  try {
    assert.equal((await u.c.get(`${t.st}/m/${pc.machineId}/`)).status, 403, "no stream session yet");
    const { ticket, r } = await launch(t, u, pc.machineId);
    assert.equal(r.status, 303);
    assert.match(r.headers["set-cookie"].join(), /ss=.*HttpOnly.*SameSite=Lax/);
    assert.equal((await u.c.post(`${t.st}/launch`, { ticket }, { origin: t.app })).status, 403, "ticket works once");

    const res = await u.c.get(`${t.st}/m/${pc.machineId}/x`, { headers: { "X-Potassium-User": "admin", authorization: "Bearer stolen", "x-forwarded-for": "1.2.3.4" } });
    const seen = res.json();
    assert.equal(seen.headers["x-potassium-user"], `user-${u.id}`, "client copy replaced");
    assert.equal(seen.headers.authorization, undefined);
    assert.equal(seen.headers.cookie, undefined, "our cookies never reach the PC");
    assert.equal(seen.headers["x-forwarded-for"], undefined);
    assert.equal(res.headers["set-cookie"], undefined, "the PC can't set cookies");
    assert.equal(res.headers["x-frame-options"], "SAMEORIGIN");

    assert.equal((await u.c.post(`${t.st}/m/${pc.machineId}/api/host`, {}, { origin: "https://evil.example" })).status, 403, "cross-site POST refused");
    assert.equal((await u.c.post(`${t.st}/m/${pc.machineId}/api/host`, {}, { origin: t.st })).status, 200);
    assert.equal((await openUpgrade(t, u.c, `/m/${pc.machineId}/ws`, { origin: "https://evil.example" })).status, 403, "cross-site WebSocket refused");
    const ws = await openUpgrade(t, u.c, `/m/${pc.machineId}/ws`);
    assert.equal(ws.status, 101);
    assert.equal(ws.res.headers["x-user"], `user-${u.id}`);
    ws.socket.write("ping");
    assert.equal((await new Promise((r) => ws.socket.once("data", r))).toString(), "ping");
    ws.socket.destroy();

    const other = client();
    assert.equal((await other.post(`${t.st}/launch`, { ticket: "x".repeat(43) }, { origin: t.app })).status, 403);
    const fresh = await submit(u.c, `${t.app}/machines`, `${t.app}/machines/${pc.machineId}/launch`);
    const t2 = /name="ticket" value="([^"]+)"/.exec(fresh.text)[1];
    assert.equal((await other.post(`${t.st}/launch`, { ticket: t2 }, { origin: "https://evil.example" })).status, 403, "launch must come from the website");
    t.db.prepare("UPDATE launch_tickets SET expires_at = 1 WHERE used_at IS NULL").run();
    assert.equal((await u.c.post(`${t.st}/launch`, { ticket: t2 }, { origin: t.app })).status, 403, "expired ticket");
  } finally { await up.close(); await t.close(); }
});

test("revoked access: unlink, sign-out and disabled accounts cut off open streams", async () => {
  const t = await startApp();
  const u = await makeUser(t, "lee@example.com");
  const pc = await pairMachine(t, u);
  const up = await fakeMoonlight(t.config.tunnel.portBase + pc.id);
  try {
    // Sign-out: the stream session dies with the website session.
    const browser2 = await signIn(t, u);
    await launch(t, { ...u, c: browser2 }, pc.machineId);
    const ws1 = await openUpgrade(t, browser2, `/m/${pc.machineId}/ws`);
    assert.equal(ws1.status, 101);
    const closed1 = new Promise((r) => ws1.socket.once("close", r));
    await submit(browser2, `${t.app}/machines`, `${t.app}/logout`);
    await closed1;
    assert.equal((await browser2.get(`${t.st}/m/${pc.machineId}/`)).status, 403);

    // Disabled account (operator action): access ends at the next check.
    await launch(t, u, pc.machineId);
    t.db.prepare("UPDATE users SET disabled_at = 1 WHERE id = ?").run(u.id);
    assert.equal((await u.c.get(`${t.st}/m/${pc.machineId}/`)).status, 403);
    t.db.prepare("UPDATE users SET disabled_at = NULL WHERE id = ?").run(u.id);
    assert.equal((await u.c.get(`${t.st}/m/${pc.machineId}/`)).status, 200);

    // Unlink: open stream closed at once, new requests refused, the PC can't be opened again.
    const ws2 = await openUpgrade(t, u.c, `/m/${pc.machineId}/ws`);
    assert.equal(t.stream.liveCount(), 1);
    const closed2 = new Promise((r) => ws2.socket.once("close", r));
    await submit(u.c, `${t.app}/machines`, `${t.app}/machines/${pc.machineId}/revoke`);
    await closed2;
    await wait(20);
    assert.equal(t.stream.liveCount(), 0);
    assert.equal((await u.c.get(`${t.st}/m/${pc.machineId}/`)).status, 403);
    assert.equal((await submit(u.c, `${t.app}/machines`, `${t.app}/machines/${pc.machineId}/launch`)).status, 404);
  } finally { await up.close(); await t.close(); }
});

test("sshd key lookup: only active PCs get a line, limited to their own port", async () => {
  const dir = mkdtempSync(join(tmpdir(), "potassium-test-"));
  const dbPath = join(dir, "test.db");
  const t = await startApp({ dbPath });
  try {
    const u = await makeUser(t, "max@example.com");
    const pc = await pairMachine(t, u);
    const key = t.db.prepare("SELECT ssh_public_key FROM machines WHERE id = ?").get(pc.id).ssh_public_key.split(" ")[1];
    const run = (...args) => execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "bin/authorized-keys.js", dbPath, String(t.config.tunnel.portBase), ...args]).toString();

    assert.equal(run("ssh-ed25519", key), `restrict,port-forwarding,permitlisten="127.0.0.1:${t.config.tunnel.portBase + pc.id}" ssh-ed25519 ${key}\n`);
    assert.equal(run("ssh-ed25519", sshPublicKey().split(" ")[1]), "", "unknown key");
    assert.equal(run("ssh-rsa", key), "", "wrong type");
    assert.equal(run("ssh-ed25519", `${key}\nX`), "", "junk");

    t.db.prepare("UPDATE users SET disabled_at = 1").run();
    assert.equal(run("ssh-ed25519", key), "", "disabled owner");
    t.db.prepare("UPDATE users SET disabled_at = NULL").run();
    await submit(u.c, `${t.app}/machines`, `${t.app}/machines/${pc.machineId}/revoke`);
    assert.equal(run("ssh-ed25519", key), "", "unlinked PC");
  } finally { await t.close(); rmSync(dir, { recursive: true, force: true }); }
});
