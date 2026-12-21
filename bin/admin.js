#!/usr/bin/env node
// Operator commands. Run on the server, for example:
//   sudo -u potassium node --env-file=/etc/potassium-cloud/env bin/admin.js list-users
import { openDb } from "../src/db.js";

const [cmd, arg] = process.argv.slice(2);
const db = openDb(process.env.DATABASE_PATH || "data/potassium.db");
const t = Date.now();
const user = () => {
  const u = db.prepare("SELECT * FROM users WHERE email = ?").get(arg ?? "");
  if (!u) { console.error("No user with that email."); process.exit(1); }
  return u;
};
const signOut = (id) => db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id).changes;

const commands = {
  "list-users": () => console.table(db.prepare(`SELECT id, email, email_verified_at IS NOT NULL AS verified, totp_enabled_at IS NOT NULL AS mfa,
    disabled_at IS NOT NULL AS disabled, (SELECT COUNT(*) FROM machines m WHERE m.user_id = users.id AND m.revoked_at IS NULL) AS pcs FROM users`).all()),
  "list-machines": () => console.table(db.prepare(`SELECT m.public_id, m.name, u.email, m.revoked_at IS NOT NULL AS revoked, m.id + ? AS tunnel_port
    FROM machines m JOIN users u ON u.id = m.user_id ORDER BY m.id`).all(Number(process.env.TUNNEL_PORT_BASE) || 20000)),
  "disable-user": () => { const u = user(); db.prepare("UPDATE users SET disabled_at = ? WHERE id = ?").run(t, u.id); console.log(`Disabled. Signed out ${signOut(u.id)} session(s). Their PCs' tunnels are refused.`); },
  "enable-user": () => { const u = user(); db.prepare("UPDATE users SET disabled_at = NULL WHERE id = ?").run(u.id); console.log("Enabled."); },
  "sign-out-user": () => console.log(`Signed out ${signOut(user().id)} session(s).`),
  "reset-mfa": () => {
    const u = user();
    db.prepare("UPDATE users SET totp_secret_enc = NULL, totp_enabled_at = NULL, totp_last_step = NULL WHERE id = ?").run(u.id);
    db.prepare("DELETE FROM recovery_codes WHERE user_id = ?").run(u.id);
    console.log(`Two-step sign-in removed and ${signOut(u.id)} session(s) signed out. Only do this after checking who is asking.`);
  },
  "revoke-machine": () => {
    const r = db.prepare("UPDATE machines SET revoked_at = ? WHERE public_id = ? AND revoked_at IS NULL").run(t, arg ?? "");
    console.log(r.changes ? "PC unlinked. New tunnel logins are refused now; open streams close within 15 seconds." : "No active PC with that id.");
  },
};

if (!commands[cmd]) {
  console.log(`Commands: ${Object.keys(commands).join(", ")}`);
  process.exit(cmd ? 1 : 0);
}
commands[cmd]();
db.prepare("INSERT INTO audit_log (at, user_id, event, detail) VALUES (?, NULL, 'admin_command', ?)").run(t, cmd);
