import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createHubController } from "../skills/grill/hub/service.mjs";
const cli = fileURLToPath(new URL("../skills/grill/grill.mjs", import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "grill-resume-"));
const base = path.join(tmp, "maps"), dir = path.join(base, "test"), home = path.join(tmp, "hub");
const one = randomUUID(), two = randomUUID();
const env = { ...process.env, GRILL_HUB_HOME: home, CODEX_THREAD_ID: one };
delete env.GRILL_HUB_EPOCH; delete env.CLAUDECODE; delete env.CLAUDE_CODE_ENTRYPOINT;
// A fake executable is sufficient for binding preparation; no model is invoked.
const bin = path.join(tmp, "bin"); fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, process.platform === "win32" ? "codex.exe" : "codex"), "");
env.PATH = bin + path.delimiter + env.PATH;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let url, controller;
function run(args, owner = one) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [cli, ...args, "--dir", base, "--name", "test"], { cwd: tmp, env: { ...env, CODEX_THREAD_ID: owner }, windowsHide: true });
    let out = "", err = ""; p.stdout.on("data", d => out += d); p.stderr.on("data", d => err += d); p.on("error", reject);
    p.on("exit", code => resolve({ code, out, err }));
  });
}
async function api(route, body, headers = {}, expected = 200) {
  const res = await fetch(url + "api/" + route, { method: body === undefined ? "GET" : "POST", headers: { "x-grill": "1", "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const value = await res.json(); assert.equal(res.status, expected, JSON.stringify(value)); return value;
}
function binding(id) { return { provider: "codex", id, command: process.execPath, args: [], codexHome: tmp }; }
async function resume(epoch, owner = one, expected = 200) { return api("control/resume", { epoch, binding: binding(owner) }, { "x-grill-cli": "1", "x-grill-owner": owner }, expected); }
function headers(lease) { return { "x-grill-owner": lease.attached, "x-grill-epoch": lease.epoch }; }
async function stop(close = false) { const value = await api("control/stop", { stopServer: close }); if (close) await sleep(250); return value; }
try {
  assert.equal((await run(["start", "--no-open"])).code, 0);
  url = JSON.parse(fs.readFileSync(path.join(dir, "server.json"))).url;
  await api("init", { title: "Resume preserved map", questions: [{ q: "Keep the evidence?", options: ["Yes", "No"] }] });
  const id = (await api("state")).nodes.find(n => n.kind === "q").id;
  await api("answer", { id, answer: "Retain this evidence" });
  const old = await api("wait?timeout=5");
  let paused = await stop();
  assert.notEqual((await run(["start", "--continue", "--no-open"])).code, 0);
  assert.notEqual((await run(["start", "--continue", "--resume-stopped", "--no-open"], "invalid")).code, 0);
  await api("control/resume", { epoch: paused.epoch }, { "x-grill": "0" }, 403);
  await resume("stale", one, 409);
  const outcomes = await Promise.all([resume(paused.epoch), resume(paused.epoch, two, 409)]);
  let lease = outcomes[0];
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "agent-connection.json"))).id, one);
  await resume(lease.epoch, two, 409);
  await api("hub/claim", { expectedEpoch: paused.epoch }, {}, 409);
  await api("hub/stop", { expectedEpoch: paused.epoch }, {}, 409);
  await api("wait?timeout=5", undefined, {}, 409);
  await api("monitor", {}, { "x-grill-owner": one, "x-grill-epoch": paused.epoch }, 409);
  await api("apply", { type: "answer", id, token: old.token, status: "ok", verdict: "Late" }, { "x-grill-owner": one, "x-grill-epoch": paused.epoch }, 409);
  let event = await api("wait?timeout=5", undefined, headers(lease));
  assert.equal(event.answer, "Retain this evidence"); assert.notEqual(event.token, old.token);
  // A competing direct serve cannot mutate the active epoch or overwrite server.json.
  const info = fs.readFileSync(path.join(dir, "server.json"), "utf8");
  assert.notEqual((await run(["serve", "--port", "0"])).code, 0);
  assert.equal(fs.readFileSync(path.join(dir, "server.json"), "utf8"), info);
  assert.equal((await api("hub")).epoch, lease.epoch);
  assert.notEqual((await run(["start", "--continue", "--resume-stopped", "--no-open"])).code, 0);
  await stop(true);
  // A stopped server and unfinished transfer can be resumed into a different user-selected session.
  const savedFile = path.join(dir, "state.json"), saved = JSON.parse(fs.readFileSync(savedFile));
  saved.sessionTransfer = { id: randomUUID(), phase: "prepared", from: one };
  fs.writeFileSync(savedFile, JSON.stringify(saved));
  const cold = await run(["start", "--continue", "--resume-stopped", "--no-open"], two);
  assert.equal(cold.code, 0, cold.err);
  const receipt = JSON.parse(cold.out.split(/\r?\n/).find(l => l.startsWith("{")));
  assert.equal(receipt.owner, two); assert.ok(receipt.hubEpoch);
  url = JSON.parse(fs.readFileSync(path.join(dir, "server.json"))).url;
  lease = await api("hub"); assert.equal(lease.epoch, receipt.hubEpoch);
  event = await api("wait?timeout=5", undefined, headers(lease)); assert.equal(event.id, id);
  await api("apply", { type: "answer", id, token: event.token, hubEpoch: event.hubEpoch, status: "ok", verdict: "Preserved" }, headers(lease));
  // Binding write failure leaves delivery paused.
  paused = await stop();
  const connection = path.join(dir, "agent-connection.json"); fs.unlinkSync(connection); fs.mkdirSync(connection);
  await resume(paused.epoch, one, 500);
  assert.equal((await api("hub")).paused, true); fs.rmdirSync(connection);
  // Hub Play observed the stopped epoch before a user resume wins during availability probing.
  let entered, release;
  const probing = new Promise(r => entered = r), gate = new Promise(r => release = r);
  let launched = 0;
  controller = createHubController({ dataDir: home, nodePath: process.execPath }, { adapter: {
    getState: () => null, probeBinding: async () => { entered(); await gate; return { status: "absent" }; },
    startOwned: async () => { launched++; }, stop: async () => ({ stopped: true }), close: async () => {}
  } });
  const play = controller.command("play", { boardId: (await api("hub")).id });
  await probing; lease = await resume(paused.epoch); release();
  await assert.rejects(play, /устарела|изменилось/); assert.equal(launched, 0);
  assert.equal((await api("hub")).epoch, lease.epoch);
  await controller.close(); controller = null;
  controller = createHubController({ dataDir: home, nodePath: process.execPath }, { adapter: {
    getState: () => null, probeBinding: async () => { throw new Error("Explicit session must not be probed for relaunch"); },
    startOwned: async () => { throw new Error("Duplicate launch"); }, close: async () => {}
  } });
  const laterPlay = await controller.command("play", { boardId: lease.id });
  assert.equal(laterPlay.board.threadId, one); assert.equal((await api("hub")).epoch, lease.epoch);
  await controller.close(); controller = null;
  // Failed Play cleanup must not stop a newer user lease admitted during launch.
  await stop();
  let inLaunch, failLaunch;
  const launching = new Promise(r => inLaunch = r), failure = new Promise(r => failLaunch = r);
  controller = createHubController({ dataDir: home, nodePath: process.execPath }, { adapter: {
    getState: () => null, probeBinding: async () => ({ status: "absent" }),
    startOwned: async () => { inLaunch(); await failure; throw new Error("Launch failed"); },
    stop: async () => ({ stopped: true }), close: async () => {}
  } });
  const failedPlay = controller.command("play", { boardId: lease.id });
  await launching; paused = await stop(); lease = await resume(paused.epoch); failLaunch();
  await assert.rejects(failedPlay, /устарела|изменилось/);
  assert.equal((await api("hub")).epoch, lease.epoch); assert.equal((await api("hub")).paused, false);
  await controller.close(); controller = null;
  assert.equal((await api("state")).nodes.find(n => n.id === id).answer, "Retain this evidence");
  console.log("Resume: live/cold launch, preserved evidence, epoch/owner fencing, binding failure, competing consumer/server and Hub race passed");
} finally {
  await controller?.close();
  try { await stop(true); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
}

