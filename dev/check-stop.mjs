import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startHubService } from "../skills/grill/hub/service.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "grill-stop-"));
const home = path.join(tmp, "hub"), base = path.join(tmp, "maps"), dir = path.join(base, "test");
process.env.GRILL_HUB_HOME = home;
const cli = fileURLToPath(new URL("../skills/grill/grill.mjs", import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let server, service, url, stops = 0;
async function start() {
  server = spawn(process.execPath, [cli, "serve", "--dir", base, "--name", "test", "--port", "0"], { cwd: tmp, windowsHide: true, stdio: "ignore" });
  server.done = new Promise(resolve => server.once("exit", resolve));
  for (let i = 0; i < 150; i++) {
    try { const info = JSON.parse(fs.readFileSync(path.join(dir, "server.json"))); if (info.pid === server.pid) { url = info.url; return; } } catch {}
    await sleep(50);
  }
  throw new Error("Server startup timeout");
}
async function api(route, body, headers = {}, expected = 200) {
  const r = await fetch(url + "api/" + route, { method: body === undefined ? "GET" : "POST", headers: { "x-grill": "1", "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15000) });
  const value = await r.json(); assert.equal(r.status, expected, JSON.stringify(value)); return value;
}
async function exited() {
  await Promise.race([server.done, sleep(5000).then(() => { if (server.exitCode === null) throw new Error("Server did not stop"); })]);
  assert.equal(server.exitCode, 0);
  assert.equal(fs.existsSync(path.join(dir, "server.json")), false);
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1000) }));
}
try {
  await start();
  await api("init", { title: "Stop check", questions: [{ q: "Keep this?", options: ["Yes", "No"] }] });
  const id = (await api("state")).nodes.find(n => n.kind === "q").id;
  await api("answer", { id, answer: "Keep my answer", actionId: "saved-answer" });
  const event = await api("wait?timeout=1");
  await api("control/stop", {}, { "x-grill": "0" }, 403);
  assert.equal(await new Promise((resolve, reject) => {
    const req = http.request(url + "api/control/stop", { method: "POST", headers: { host: "example.com", "x-grill": "1", "content-type": "application/json" } }, res => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject); req.end("{}");
  }), 403);
  const stopped = await api("control/stop", {});
  assert.equal(stopped.ok, true); assert.equal(stopped.fenced, true); assert.equal(stopped.agentStopped, null);
  await exited();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "state.json")));
  assert.equal(saved.finished, false);
  assert.equal(saved.actions.some(a => a.route === "/api/finish"), false);
  assert.equal(saved.actions.find(a => a.id === "saved-answer").body.answer, "Keep my answer");
  assert.equal(fs.existsSync(path.join(dir, "report.md")), false);

  await start();
  await api("apply", { type: "answer", id, token: event.token, status: "ok", verdict: "Late" }, {}, 409);
  const lease = await api("hub/claim", {});
  const epoch = { "x-grill-epoch": lease.epoch };
  const replay = await api("wait?timeout=1", undefined, epoch);
  assert.equal(replay.id, id); assert.notEqual(replay.token, event.token);

  // The controller retires a tracked adapter only for the current paused epoch.
  fs.mkdirSync(path.join(home, "install"), { recursive: true });
  const config = { installationId: randomUUID(), secret: randomUUID(), epoch: randomUUID(), extensionId: "a".repeat(32), dataDir: home, nodePath: process.execPath };
  const configFile = path.join(home, "install", "installation.json");
  fs.writeFileSync(configFile, JSON.stringify(config));
  service = await startHubService(configFile, { adapter: { getState: () => null, stop: async () => { stops++; return { stopped: true }; }, close: async () => {} } });
  const board = await api("hub");
  await assert.rejects(service.controller.command("stopFenced", { boardId: board.id, epoch: lease.epoch }), /epoch mismatch/);
  assert.equal(stops, 0);
  await api("control/stop", { stopServer: "false" }, {}, 400);
  const paused = await api("control/stop", { stopServer: false });
  assert.equal(paused.agentStopped, true); assert.equal(paused.serverStopped, false);
  assert.equal((await api("hub")).paused, true);
  assert.equal((await fetch(url)).status, 200);
  assert.equal(server.exitCode, null);
  assert.equal((await api("state")).finished, false);
  await api("wait?timeout=1", undefined, epoch, 409);
  await api("apply", { type: "answer", id, token: replay.token, status: "ok", verdict: "Late" }, epoch, 409);
  const resumed = await api("hub/claim", {});
  assert.notEqual(resumed.epoch, paused.epoch);
  assert.equal((await api("wait?timeout=1", undefined, { "x-grill-epoch": resumed.epoch })).id, id);
  const result = await api("control/stop", {});
  assert.equal(result.agentStopped, true); assert.equal(stops, 2); assert.equal(result.serverStopped, true);
  await exited();
  await service.close(); service = null;

  // Old/unavailable Hub must not prevent the durable fence or server exit.
  await start();
  assert.equal((await api("control/stop", {})).agentStopped, false);
  await exited();
  // A moved directory must stay untouched and the old server must still exit.
  await start();
  const moved = path.join(base, "moved"); fs.renameSync(dir, moved);
  const bytes = fs.readFileSync(path.join(moved, "state.json"));
  await api("control/stop", { stopServer: false }, {}, 409);
  await api("control/stop", {});
  await Promise.race([server.done, sleep(5000).then(() => { if (server.exitCode === null) throw new Error("Moved server did not stop"); })]);
  assert.equal(server.exitCode, 0); assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(fs.readFileSync(path.join(moved, "state.json")), bytes);
  console.log("Stop: browser protection, durable fence, no finish/report, saved answer, replay, stale apply, scoped Hub cleanup and unavailable Hub passed");
} finally {
  if (server?.exitCode === null) { server.kill(); await server.done; }
  await service?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
