import { html, raw } from "./html.js";

const logoSvg = raw(`<svg viewBox="0 0 100 100" aria-hidden="true"><polygon points="50,3 91,26.5 91,73.5 50,97 9,73.5 9,26.5" fill="currentColor"/><polygon points="50,17 79,33.5 79,66.5 50,83 21,66.5 21,33.5" fill="var(--bg)"/><polygon points="42,36 66,50 42,64" fill="currentColor" stroke="currentColor" stroke-width="5" stroke-linejoin="round"/></svg>`);
const icons = {
  pcs: raw(`<svg viewBox="0 0 24 24" aria-hidden="true"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>`),
  security: raw(`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"/></svg>`),
  check: raw(`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`),
  out: raw(`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/></svg>`),
};

const csrfField = (csrf) => html`<input type="hidden" name="_csrf" value="${csrf}">`;
const when = (t) => new Date(t).toISOString().replace("T", " ").slice(0, 16) + " UTC";
const error = (e) => (e ? html`<p class="msg error" role="alert">${e}</p>` : "");

export function layout({ title, user, csrf, nav, body, flash }) {
  const link = (id, href, label) =>
    html`<a href="${href}" ${nav === id ? raw('aria-current="page"') : ""}>${icons[id]}<span>${label}</span></a>`;
  return html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Potassium Cloud</title>
<link rel="stylesheet" href="/static/style.css">
<script src="/static/app.js" defer></script>
</head>
<body class="${user ? "authed" : ""}">
<a class="skip" href="#main">Skip to content</a>
<header><a class="logo" href="/">${logoSvg}Potassium<small>cloud</small></a></header>
${user ? html`<nav class="sidebar" aria-label="Main">
  ${link("pcs", "/machines", "My PCs")}
  ${link("security", "/security", "Security")}
  ${link("check", "/check", "Browser check")}
  <form method="post" action="/logout" class="bottom">${csrfField(csrf)}<button type="submit">${icons.out}<span>Sign out</span></button></form>
</nav>` : ""}
<main id="main" tabindex="-1">
${flash ? html`<p class="flash" role="status">${flash}</p>` : ""}
${body}
</main>
</body>
</html>`;
}

const hero = (inner) => html`<section class="hero">
  <div class="brand">${logoSvg}<h1>Cloud</h1></div>
  <p class="byline">your own pc, in your browser</p>
  ${inner}
</section>`;

export const homePage = () => ({
  title: "Welcome",
  body: hero(html`<div class="row"><a class="btn" href="/login">Sign in</a><a class="btn ghost" href="/register">Create account</a></div>`),
});

export const registerPage = ({ csrf, err, email = "" }) => ({
  title: "Create account",
  body: hero(html`<form method="post" action="/register" class="card">
    ${csrfField(csrf)}
    <h2>Create account</h2>
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="email" maxlength="254" required value="${email}">
    <label for="password">Password (at least 12 characters)</label>
    <input id="password" name="password" type="password" autocomplete="new-password" minlength="12" maxlength="256" required>
    <label for="confirm">Repeat password</label>
    <input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="12" maxlength="256" required>
    ${error(err)}
    <button class="btn" type="submit">Create account</button>
    <p class="small"><a href="/login">I already have an account</a></p>
  </form>`),
});

export const messagePage = (title, text, link) => ({
  title,
  body: hero(html`<div class="card"><h2>${title}</h2><p>${text}</p>${link ? html`<a class="btn" href="${link.href}">${link.label}</a>` : ""}</div>`),
});

export const loginPage = ({ csrf, err, email = "", note }) => ({
  title: "Sign in",
  body: hero(html`<form method="post" action="/login" class="card">
    ${csrfField(csrf)}
    <h2>Sign in</h2>
    ${note ? html`<p class="msg" role="status">${note}</p>` : ""}
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="username" maxlength="254" required value="${email}">
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" maxlength="256" required>
    ${error(err)}
    <button class="btn" type="submit">Sign in</button>
    <p class="small"><a href="/forgot">Forgot password?</a> · <a href="/register">Create account</a></p>
  </form>`),
});

export const verifyFirstPage = ({ csrf, email }) => ({
  title: "Verify your email",
  body: hero(html`<form method="post" action="/resend-verification" class="card">
    ${csrfField(csrf)}
    <h2>Verify your email first</h2>
    <p>Open the link we emailed you. No email? Send a new one.</p>
    <input type="hidden" name="email" value="${email}">
    <button class="btn" type="submit">Send a new link</button>
  </form>`),
});

export const verifyEmailPage = ({ csrf, token }) => ({
  title: "Confirm email",
  body: hero(html`<form method="post" action="/verify-email" class="card">
    ${csrfField(csrf)}
    <h2>Confirm your email</h2>
    <input type="hidden" name="token" value="${token}">
    <button class="btn" type="submit">Confirm email</button>
  </form>`),
});

export const mfaLoginPage = ({ csrf, err }) => ({
  title: "Two-step check",
  body: hero(html`<form method="post" action="/login/mfa" class="card">
    ${csrfField(csrf)}
    <h2>Two-step check</h2>
    <label for="code">6-digit code from your authenticator app, or a recovery code</label>
    <input id="code" name="code" autocomplete="one-time-code" inputmode="text" maxlength="20" required autofocus>
    ${error(err)}
    <button class="btn" type="submit">Continue</button>
  </form>`),
});

export const forgotPage = ({ csrf }) => ({
  title: "Reset password",
  body: hero(html`<form method="post" action="/forgot" class="card">
    ${csrfField(csrf)}
    <h2>Reset password</h2>
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="email" maxlength="254" required>
    <button class="btn" type="submit">Email me a reset link</button>
  </form>`),
});

export const resetPage = ({ csrf, token, err }) => ({
  title: "New password",
  body: hero(html`<form method="post" action="/reset" class="card">
    ${csrfField(csrf)}
    <h2>Choose a new password</h2>
    <input type="hidden" name="token" value="${token}">
    <label for="password">New password (at least 12 characters)</label>
    <input id="password" name="password" type="password" autocomplete="new-password" minlength="12" maxlength="256" required>
    <label for="confirm">Repeat password</label>
    <input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="12" maxlength="256" required>
    ${error(err)}
    <button class="btn" type="submit">Save password</button>
  </form>`),
});

export const machinesPage = ({ csrf, machines, mfaEnabled }) => ({
  title: "My PCs",
  nav: "pcs",
  body: html`<section class="page">
  <div class="page-head"><h2>My PCs</h2>
    ${mfaEnabled ? html`<form method="post" action="/machines/pair">${csrfField(csrf)}<button class="btn" type="submit">Link a PC</button></form>` : ""}
  </div>
  ${mfaEnabled ? "" : html`<p class="notice">Turn on two-step sign-in before you link or open a PC. <a href="/security">Set it up</a></p>`}
  ${machines.length === 0
    ? html`<div class="empty"><p>No PCs linked yet.</p><p class="small">Click “Link a PC” and follow the steps on your PC.</p></div>`
    : html`<ul class="grid-pcs" role="list">${machines.map((m) => html`<li class="pc">
      <div class="pc-top">${icons.pcs}<div><p class="pc-name">${m.name}</p><p class="pc-note">Linked ${when(m.created_at)}</p></div>
        <span class="badge" data-state="${m.online ? "on" : "off"}">${m.online ? "Online" : "Offline"}</span></div>
      <div class="row">
        <form method="post" action="/machines/${m.public_id}/launch">${csrfField(csrf)}<button class="btn" type="submit" ${m.online && mfaEnabled ? "" : raw("disabled")}>Open</button></form>
        <form method="post" action="/machines/${m.public_id}/revoke" data-confirm="Unlink ${m.name}? It will stop working until you link it again.">${csrfField(csrf)}<button class="btn ghost" type="submit">Unlink</button></form>
      </div>
    </li>`)}</ul>`}
</section>`,
});

export const pairCodePage = ({ code, appOrigin }) => ({
  title: "Link a PC",
  nav: "pcs",
  body: html`<section class="page narrow">
  <h2>Link a PC</h2>
  <p>Your one-time code. It works once and expires in 10 minutes. Don't share it.</p>
  <p class="code" aria-label="Pairing code">${code}</p>
  <h3>On the PC you want to link (Windows)</h3>
  <ol>
    <li>Install <a href="https://github.com/LizardByte/Sunshine/releases" rel="noreferrer">Sunshine</a> and <a href="https://github.com/MrCreativ3001/moonlight-web-stream/releases" rel="noreferrer">moonlight-web-stream</a> if you haven't.</li>
    <li>Open <strong>PowerShell as administrator</strong> and run these two lines (change the folder to where you unzipped moonlight-web-stream):
      <pre><code>Invoke-WebRequest ${appOrigin}/host/pair-windows.ps1 -OutFile $env:TEMP\\pair-windows.ps1
powershell -ExecutionPolicy Bypass -File $env:TEMP\\pair-windows.ps1 -Site ${appOrigin} -MoonlightDir "C:\\moonlight-web\\package"</code></pre></li>
    <li>Type the code when asked, check the account name it shows, then type YES.</li>
  </ol>
  <p class="small">Linux PC: use <code>${appOrigin}/host/pair-linux.py</code> instead. Full guide: docs/SETUP.md.</p>
  <a class="btn ghost" href="/machines">Back to my PCs</a>
</section>`,
});

export const launchPage = ({ streamOrigin, ticket, name }) => ({
  title: `Opening ${name}`,
  nav: "pcs",
  body: html`<section class="page narrow">
  <h2>Opening ${name}…</h2>
  <form method="post" action="${streamOrigin}/launch" id="launch-form">
    <input type="hidden" name="ticket" value="${ticket}">
    <button class="btn" type="submit">Open stream</button>
  </form>
  <p class="small">The first time: click your PC, then type the PIN it shows into Sunshine on that PC (https://localhost:47990 → PIN). This link expires in 60 seconds.</p>
</section>`,
});

export const securityPage = ({ csrf, user, sessions, currentRowid, events }) => ({
  title: "Security",
  nav: "security",
  body: html`<section class="page narrow">
  <h2>Security</h2>

  <h3>Two-step sign-in</h3>
  <p>${user.totp_enabled_at ? `On since ${when(user.totp_enabled_at)}.` : "Off. You need it to link and open PCs."}</p>
  <form method="post" action="/security/mfa/start" class="inline-form">
    ${csrfField(csrf)}
    <label for="mfa-pw">Password</label>
    <input id="mfa-pw" name="password" type="password" autocomplete="current-password" required>
    ${user.totp_enabled_at ? html`<label for="mfa-code">Current code or recovery code</label><input id="mfa-code" name="code" autocomplete="one-time-code" maxlength="20" required>` : ""}
    <button class="btn" type="submit">${user.totp_enabled_at ? "Replace authenticator app" : "Turn on"}</button>
  </form>
  ${user.totp_enabled_at ? html`<form method="post" action="/security/recovery-codes" class="inline-form">
    ${csrfField(csrf)}
    <label for="rc-pw">Password</label>
    <input id="rc-pw" name="password" type="password" autocomplete="current-password" required>
    <button class="btn ghost" type="submit">New recovery codes</button>
  </form>` : ""}

  <h3>Change password</h3>
  <form method="post" action="/security/password" class="inline-form">
    ${csrfField(csrf)}
    <label for="cur">Current password</label>
    <input id="cur" name="current" type="password" autocomplete="current-password" required>
    <label for="new">New password</label>
    <input id="new" name="password" type="password" autocomplete="new-password" minlength="12" maxlength="256" required>
    <label for="conf">Repeat new password</label>
    <input id="conf" name="confirm" type="password" autocomplete="new-password" minlength="12" maxlength="256" required>
    <button class="btn ghost" type="submit">Change password</button>
  </form>

  <h3>Signed-in devices</h3>
  <table>
    <thead><tr><th scope="col">Device</th><th scope="col">IP</th><th scope="col">Last active</th><th scope="col"><span class="sr-only">Action</span></th></tr></thead>
    <tbody>${sessions.map((s) => html`<tr>
      <td>${(s.user_agent || "Unknown").slice(0, 80)}${s.rowid === currentRowid ? html` <span class="badge" data-state="on">This device</span>` : ""}</td>
      <td>${s.ip || ""}</td><td>${when(s.last_seen_at)}</td>
      <td>${s.rowid === currentRowid ? "" : html`<form method="post" action="/security/sessions/${s.rowid}/revoke">${csrfField(csrf)}<button class="btn ghost small-btn" type="submit">Sign out</button></form>`}</td>
    </tr>`)}</tbody>
  </table>
  <form method="post" action="/security/sessions/revoke-others">${csrfField(csrf)}<button class="btn ghost" type="submit">Sign out all other devices</button></form>

  <h3>Recent activity</h3>
  <table>
    <thead><tr><th scope="col">When</th><th scope="col">What</th><th scope="col">IP</th></tr></thead>
    <tbody>${events.map((e) => html`<tr><td>${when(e.at)}</td><td>${e.event.replaceAll("_", " ")}${e.detail ? ` (${e.detail})` : ""}</td><td>${e.ip || ""}</td></tr>`)}</tbody>
  </table>
</section>`,
});

export const mfaSetupPage = ({ csrf, qrSvg, secret, blob, err }) => ({
  title: "Set up two-step sign-in",
  nav: "security",
  body: html`<section class="page narrow">
  <h2>Set up two-step sign-in</h2>
  <p>Scan this with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Bitwarden…).</p>
  <div class="qr">${raw(qrSvg)}</div>
  <p class="small">Can't scan? Type this key: <code class="key">${secret}</code></p>
  <form method="post" action="/security/mfa/confirm" class="inline-form">
    ${csrfField(csrf)}
    <input type="hidden" name="blob" value="${blob}">
    <label for="code">6-digit code from the app</label>
    <input id="code" name="code" autocomplete="one-time-code" inputmode="numeric" maxlength="6" required autofocus>
    ${error(err)}
    <button class="btn" type="submit">Confirm</button>
  </form>
</section>`,
});

export const recoveryCodesPage = ({ codes }) => ({
  title: "Recovery codes",
  nav: "security",
  body: html`<section class="page narrow">
  <h2>Save your recovery codes</h2>
  <p>Each one works once if you lose your phone. They are shown only now. Store them somewhere safe, like a password manager.</p>
  <ul class="codes">${codes.map((c) => html`<li><code>${c}</code></li>`)}</ul>
  <a class="btn" href="/security">I saved them</a>
</section>`,
});

export const checkPage = () => ({
  title: "Browser check",
  nav: "check",
  body: html`<section class="page narrow">
  <h2>Browser check</h2>
  <p>Checks the browser features streaming needs. Run it on the Chromebook you'll play on.</p>
  <ul id="check-list" class="checks" aria-live="polite"><li>Checking…</li></ul>
</section>`,
});

export const errorPage = (status, text) => ({
  title: String(status),
  body: hero(html`<div class="card"><h2>${status}</h2><p>${text}</p><a class="btn ghost" href="/">Home</a></div>`),
});
