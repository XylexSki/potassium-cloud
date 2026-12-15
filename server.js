import http from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import express from "express";
import { handleMoonlight, handleMoonlightUpgrade } from "./moonlight.js";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT) || 3040;

const app = express();
app.use(handleMoonlight);
app.use(express.static(join(here, "public")));

const server = http.createServer(app);
server.on("upgrade", (req, socket, head) => {
  if (!handleMoonlightUpgrade(req, socket, head)) socket.destroy();
});
server.listen(port, () => console.log(`Potassium Cloud is running on http://localhost:${port}`));
