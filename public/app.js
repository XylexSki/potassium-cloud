// Sign-in, PC list and player on top of moonlight-web-stream's own API (proxied at /moonlight by server.js).
const ML = "/moonlight";
const $ = (sel) => document.querySelector(sel);
let currentPc = null;

function show(view) {
  for (const el of document.querySelectorAll(".view")) el.hidden = el.id !== "view-" + view;
  document.body.classList.toggle("authed", view !== "login");
  // Leaving the player closes the stream in this tab; the game keeps running on the PC.
  if (view !== "play") $("#player").src = "about:blank";
}

async function api(path, init = {}) {
  const res = await fetch(ML + "/api" + path, { ...init, headers: { "content-type": "application/json", ...init.headers } });
  if (res.status === 401) {
    show("login");
    throw new Error("signed out");
  }
  return res;
}

// --- Sign in / out ---
$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const error = $("#login-error");
  const button = form.querySelector("button");
  error.textContent = "";
  button.disabled = true;
  try {
    const res = await fetch(ML + "/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: form.elements.username.value, password: form.elements.password.value }),
    });
    if (res.ok) {
      form.reset();
      return loadPcs();
    }
    error.textContent = res.status === 401 ? "Wrong username or password." : res.status === 502 ? "The streaming server is offline." : `Sign-in failed (${res.status}).`;
  } catch {
    error.textContent = "Can't reach the server.";
  } finally {
    button.disabled = false;
  }
});

$("#sign-out").addEventListener("click", async () => {
  await fetch(ML + "/api/logout", { method: "POST" }).catch(() => {});
  show("login");
});

// --- PCs ---
async function loadPcs() {
  show("pcs");
  const list = $("#pc-list");
  const msg = $("#pcs-msg");
  list.replaceChildren();
  $("#pc-empty").hidden = true;
  msg.textContent = "Loading…";
  const res = await api("/hosts");
  if (!res.ok) return (msg.textContent = `Couldn't load your PCs (${res.status}).`);
  msg.textContent = "";

  // The reply is one JSON object per line: first every PC from memory, then each PC's live state as it answers.
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let first = true;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      const data = JSON.parse(line);
      if (first) {
        first = false;
        for (const pc of data.hosts) renderPc(pc, true);
        $("#pc-empty").hidden = data.hosts.length > 0;
      } else renderPc(data, false);
    }
  }
  // A PC that never answered is treated as offline.
  for (const card of list.querySelectorAll(".pc[data-checking]")) renderPc(JSON.parse(card.dataset.pc), false);
}

function renderPc(pc, checking) {
  const list = $("#pc-list");
  let card = list.querySelector(`.pc[data-id="${pc.host_id}"]`);
  if (!card) {
    card = $("#pc-card").content.firstElementChild.cloneNode(true);
    card.dataset.id = pc.host_id;
    list.append(card);
  }
  card.dataset.pc = JSON.stringify(pc);
  card.toggleAttribute("data-checking", checking);

  const online = pc.server_state != null;
  const paired = pc.paired === "Paired";
  const badge = card.querySelector(".badge");
  const action = card.querySelector(".pc-action");
  card.querySelector(".pc-name").textContent = pc.name;

  if (checking) {
    badge.textContent = "Checking…";
    badge.dataset.state = "wait";
    card.querySelector(".pc-note").textContent = "Looking for this PC";
    action.textContent = "Connect";
    action.disabled = true;
    return;
  }
  badge.textContent = !online ? "Offline" : pc.server_state === "Busy" ? "In use" : "Online";
  badge.dataset.state = !online ? "off" : pc.server_state === "Busy" ? "busy" : "on";
  card.querySelector(".pc-note").textContent = !online ? "Asleep or turned off" : paired ? "Ready to play" : "Not paired yet";
  action.disabled = false;
  action.classList.toggle("ghost", !(online && paired));
  action.textContent = !online ? "Wake up" : paired ? "Connect" : "Pair in Manage";
  action.onclick = !online ? () => wake(pc, action) : paired ? () => loadApps(pc) : () => (location.href = ML + "/");
}

async function wake(pc, button) {
  button.disabled = true;
  const res = await api("/host/wake", { method: "POST", body: JSON.stringify({ host_id: pc.host_id }) });
  button.textContent = res.ok ? "Wake signal sent" : "Couldn't wake it";
  $("#pcs-msg").textContent = res.ok ? `Waking ${pc.name}. Press Refresh in a minute.` : "";
}

// --- Apps ---
async function loadApps(pc) {
  currentPc = pc;
  show("apps");
  $("#apps-title").textContent = pc.name;
  const list = $("#app-list");
  const msg = $("#apps-msg");
  list.replaceChildren();
  msg.textContent = "Loading games…";
  const res = await api(`/apps?host_id=${pc.host_id}`);
  if (!res.ok) return (msg.textContent = `Couldn't load the games on this PC (${res.status}).`);
  const { apps } = await res.json();
  msg.textContent = apps.length ? "" : "No games yet. Add them in Sunshine on this PC.";
  for (const app of apps) {
    const tile = $("#app-tile").content.firstElementChild.cloneNode(true);
    tile.querySelector("img").src = `${ML}/api/app/image?host_id=${pc.host_id}&app_id=${app.app_id}`;
    tile.querySelector("span").textContent = app.title;
    tile.addEventListener("click", () => play(pc, app));
    list.append(tile);
  }
}

// --- Player ---
function play(pc, app) {
  show("play");
  $("#play-title").textContent = `${app.title} · ${pc.name}`;
  $("#player").src = `${ML}/stream.html?hostId=${pc.host_id}&appId=${app.app_id}`;
  $("#player").focus();
}

$("#fullscreen").addEventListener("click", () => $("#player").requestFullscreen?.());
for (const button of document.querySelectorAll("[data-back]")) {
  button.addEventListener("click", () => (button.dataset.back === "apps" && currentPc ? show("apps") : loadPcs()));
}
$("#refresh").addEventListener("click", loadPcs);
$('[data-nav="pcs"]').addEventListener("click", (event) => {
  event.preventDefault();
  loadPcs();
});

// Start on the PC list when already signed in.
fetch(ML + "/api/authenticate")
  .then((res) => (res.ok ? loadPcs() : show("login")))
  .catch(() => show("login"));
