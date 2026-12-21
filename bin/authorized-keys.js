#!/usr/bin/env node
// sshd's AuthorizedKeysCommand for the tunnel user. sshd runs it with no environment, so settings
// come as arguments:  authorized-keys.js <database path> <tunnel port base> %t %k
// It prints one authorized_keys line only if this exact key belongs to a linked, active PC.
// The line lets that key do one thing: listen on its own port on 127.0.0.1. No shell, no other forwarding.
import { DatabaseSync } from "node:sqlite";

const [dbPath, portBase, type, key] = process.argv.slice(2);
if (type !== "ssh-ed25519" || !/^[A-Za-z0-9+/]{68}$/.test(key ?? "") || !/^\d+$/.test(portBase ?? "")) process.exit(0);

const db = new DatabaseSync(dbPath, { readOnly: true });
const row = db.prepare(`SELECT m.id FROM machines m JOIN users u ON u.id = m.user_id
  WHERE m.ssh_public_key = ? AND m.revoked_at IS NULL AND u.disabled_at IS NULL`).get(`ssh-ed25519 ${key}`);
db.close();
if (row) {
  const port = Number(portBase) + row.id;
  process.stdout.write(`restrict,port-forwarding,permitlisten="127.0.0.1:${port}" ssh-ed25519 ${key}\n`);
}
