// The only script on the website. No inline scripts are allowed by the CSP.
document.addEventListener("submit", (e) => {
  const msg = e.target.dataset.confirm;
  if (msg && !confirm(msg)) e.preventDefault();
});

// Launch page: send the one-time ticket to the stream site straight away.
document.getElementById("launch-form")?.submit();

// Browser check: does this browser have what moonlight-web-stream needs?
const list = document.getElementById("check-list");
if (list) {
  const video = (codec) => window.VideoDecoder
    ? VideoDecoder.isConfigSupported({ codec, codedWidth: 1920, codedHeight: 1080 }).then((r) => r.supported, () => false)
    : Promise.resolve(false);
  const checks = [
    ["Secure page (HTTPS)", window.isSecureContext, "Needed for the fast video decoder, controllers and keyboard capture."],
    ["WebSocket", "WebSocket" in window, "Needed for the stream through the tunnel."],
    ["Video decoder (WebCodecs)", "VideoDecoder" in window, "Without it the stream falls back to slower playback."],
    ["H.264 1080p decode", video("avc1.42E028"), "The most compatible codec. Pick H264 in stream settings if unsure."],
    ["H.265 (HEVC) decode", video("hvc1.1.6.L120.90"), "Optional."],
    ["AV1 decode", video("av01.0.08M.08"), "Optional."],
    ["Audio decoder (WebCodecs)", "AudioDecoder" in window, "Used for sound."],
    ["WebRTC", "RTCPeerConnection" in window, "Optional faster path when a direct connection is possible."],
    ["Game controllers", "getGamepads" in navigator, "Optional."],
    ["Keyboard capture", !!navigator.keyboard?.lock, "Optional: lets shortcuts like Alt+Tab reach the PC in fullscreen."],
  ];
  Promise.all(checks.map((c) => Promise.resolve(c[1]))).then((results) => {
    list.replaceChildren(...checks.map(([name, , why], i) => {
      const li = document.createElement("li");
      const mark = document.createElement("strong");
      mark.className = results[i] ? "ok" : "bad";
      mark.textContent = results[i] ? "Yes " : "No ";
      li.append(mark, `${name} — ${why}`);
      return li;
    }));
  });
}
