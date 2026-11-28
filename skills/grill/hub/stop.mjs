import fs from "node:fs";
import path from "node:path";
import { hubHome } from "./registry.mjs";

// Credentials stay in the local runtime; the browser can stop only its own map.
// Never launch a helper or a model to perform cleanup.
export async function stopFencedAgent(boardId, epoch) {
  const home = hubHome();
  const config = JSON.parse(fs.readFileSync(path.join(home, "install", "installation.json"), "utf8"));
  const endpoint = JSON.parse(fs.readFileSync(path.join(home, "endpoint.json"), "utf8"));
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535 || endpoint.installationId !== config.installationId || endpoint.epoch !== config.epoch || typeof config.secret !== "string" || !/^[a-p]{32}$/.test(config.extensionId)) throw new Error("Hub unavailable");
  const response = await fetch(`http://127.0.0.1:${endpoint.port}/api/command`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "x-grill": "1", "content-type": "application/json", authorization: "Bearer " + config.secret, "x-grill-epoch": config.epoch, origin: `chrome-extension://${config.extensionId}/` },
    body: JSON.stringify({ method: "stopFenced", params: { boardId, epoch } }),
  });
  if (!response.ok) throw new Error("Hub cleanup failed");
  const result = await response.json();
  if (result.stopped !== true || result.error) throw new Error("Agent shutdown unconfirmed");
}
