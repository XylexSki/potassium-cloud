# Potassium Cloud

Play your home PC from any browser. Sign in, pick a PC, pick a game, play.

It is a website on top of [moonlight-web-stream](https://github.com/MrCreativ3001/moonlight-web-stream). It uses moonlight-web-stream's own accounts, PC list and stream page, and serves them all from one domain in Potassium's black theme.

```
Browser → gaming.yourdomain.com (this site) → /moonlight → moonlight-web-stream → Sunshine on each PC
```

## Windows: one script

Once Sunshine and moonlight-web-stream work and your PC is paired, `setup-windows.ps1` does the rest. It sets moonlight-web-stream's config, installs Caddy for HTTPS, makes everything start with Windows, opens ports 80 and 443 in the firewall and turns off sleep.

1. Install [Node.js](https://nodejs.org).
2. Close the `web-server` window and any `npm start` window.
3. Open PowerShell **as Administrator** in this folder and run, with your domain and the folder that has `web-server.exe`:

   ```bash
   powershell -ExecutionPolicy Bypass -File .\setup-windows.ps1 -Domain gaming.yourdomain.com -Moonlight "C:\path\to\package"
   ```

4. In your router, forward TCP ports 80 and 443 to the PC, and point your domain at your public IP. Then run `Restart-Service caddy` so Caddy gets its certificate right away.

## Setup

1. **Install [Sunshine](https://github.com/LizardByte/Sunshine)** on each gaming PC.

2. **Install moonlight-web-stream** on a machine at home that stays on. It can be the gaming PC, but then Wake-on-LAN can't wake it. Make its config, then edit `server/config.json`:

   ```bash
   ./web-server config generate
   ```

   ```json
   "web_server": {
     "bind_address": "127.0.0.1:8080",
     "url_path_prefix": "/moonlight",
     "session_cookie_secure": true,
     ...
   }
   ```

   - `bind_address`: an address only this site can reach. Use `127.0.0.1` if both run on the same machine, or the tunnel address if this site runs on a VM.
   - `url_path_prefix` must be `/moonlight`.
   - `session_cookie_secure: true` once the site is on HTTPS. Leave it `false` while testing on `http://localhost`.
   - Leave `forwarded_header` as `null`.

3. **Run this site:**

   ```bash
   npm install
   ```

   ```bash
   MOONLIGHT_URL=http://127.0.0.1:8080 npm start
   ```

   It runs on port 3040. Change it with `PORT`.

4. **Sign in once yourself before you put it online.** The first sign-in creates the admin account with whatever name and password are typed.

5. **Add and pair your PCs** under **Manage**. That opens moonlight-web-stream's own page, where you add a PC and type the pairing PIN into Sunshine. Users and roles are there too.

6. **Put it on your domain with HTTPS.** For example with [Caddy](https://caddyserver.com), which gets the certificate for you:

   ```
   gaming.yourdomain.com {
   	reverse_proxy localhost:3040
   }
   ```

In the stream's settings, **Web Socket** sends everything through your domain. **WebRTC** usually sends video straight between the PC and the browser, unless you add your own TURN server.

## Add it to Potassium later

`moonlight.js` works the same way as Potassium's other server modules:

```js
import { handleMoonlight, handleMoonlightUpgrade } from "./moonlight.js";

app.use(handleMoonlight); // before express.static

server.on("upgrade", (req, socket, head) => {
  if (handleMoonlightUpgrade(req, socket, head)) return; // first, before the other handlers
  // ...Potassium's existing handlers
});
```

Then copy `public/app.js`, the views in `public/index.html` and the parts of `public/style.css` that Potassium doesn't have yet. `MOONLIGHT_URL` must be reachable from wherever Potassium runs.

## Test

```bash
npm test
```
