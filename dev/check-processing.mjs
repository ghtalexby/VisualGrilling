import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { processingWindow, mapSettings } from "../skills/grill/processing.mjs";

const input = (sequence, at, route = "/api/answer") => ({ sequence, at, route });
const snapshot = { processing: { delaySeconds: 15 } };
assert.equal(processingWindow(snapshot, [input(1, 0), input(2, 8000)], 10000).until, 23000);
assert.equal(processingWindow(snapshot, [input(1, 0), input(2, 8000, "/api/spec"), input(3, 12000)], 10000).until, 15000);
assert.equal(processingWindow({ ...snapshot, processingReleasedThrough: 1 }, [input(1, 0), input(2, 8000)], 10000), null);
assert.equal(processingWindow(snapshot, [input(1, 0, "/api/finish")], 0), null);
assert.equal(processingWindow(snapshot, [{ ...input(1, 0), resume: {} }], 0), null);
for (const value of [-1, 31, 0.5, "15", null]) assert.throws(() => mapSettings({ delaySeconds: value }));
for (const body of [{ autoReread: 1 }, { theme: "red" }, { unknown: 1 }, {}]) assert.throws(() => mapSettings(body));
assert.deepEqual(mapSettings({ theme: "blue" }, { delaySeconds: 30, autoReread: false }), { delaySeconds: 30, autoReread: false, theme: "blue", autoCenter: false });

const cli = fileURLToPath(new URL("../skills/grill/grill.mjs", import.meta.url));
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "grill-processing-")), dir = path.join(cwd, "maps");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let server, url;
async function start() {
  server = spawn(process.execPath, [cli, "serve", "--dir", dir, "--name", "check", "--port", "0"], { cwd, windowsHide: true, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    try { const info = JSON.parse(fs.readFileSync(path.join(dir, "check/server.json"))); if (info.pid === server.pid) { url = info.url; return; } } catch {}
    await sleep(50);
  }
  throw new Error("Server did not start");
}
async function api(route, body, status = 200) {
  const r = await fetch(url + "api/" + route, { method: body === undefined ? "GET" : "POST", headers: { "x-grill": "1", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  assert.equal(r.status, status, await r.clone().text()); return r.json();
}
async function stop() { if (!server || server.exitCode !== null) return; const done = new Promise(r => server.once("exit", r)); await api("stop", {}); await done; }
const grade = event => api("apply", { type: "answer", id: event.id, token: event.token, status: "ok", verdict: "Transport fixture", ancestors: [], coverage: { resolved: true, reason: "Transport fixture", sources: [], gaps: [] } });
async function init(count = 3) { await api("init", { title: "Settings", questions: ["Budget?", "Storage?", "Owner?"].slice(0, count).map(q => ({ q, options: ["Yes", "No"] })) }); return (await api("state")).nodes.filter(n => n.kind === "q").map(n => n.id); }
try {
  await start();
  assert.equal((await fetch(url + "api/settings", { method: "POST", body: "{}" })).status, 403);
  let ids = await init();
  await api("settings", { delaySeconds: 1, autoReread: false, theme: "blue" });
  await api("settings", { delaySeconds: 31, theme: "dark" }, 400);
  assert.equal((await api("state")).processing.theme, "blue");
  const first = { id: ids[0], answer: "Initial", actionId: "first" };
  const waiter = api("wait?timeout=5");
  await api("answer", first);
  const originalUntil = (await api("state")).processingStatus.until;
  await sleep(250); await api("answer", first);
  assert.equal((await api("state")).processingStatus.until, originalUntil, "Receipt replay must not reset the delay");
  await api("discuss", { id: ids[0], message: "Clarification one" });
  await api("discuss", { id: ids[0], message: "Clarification two" });
  const resetUntil = (await api("state")).processingStatus.until;
  assert.ok(resetUntil > originalUntil);
  const event = await waiter;
  assert.equal(event.type, "answer"); assert.ok(Date.now() >= resetUntil - 10);
  await api("settings", { delaySeconds: 30 });
  assert.deepEqual((await api("state")).currentWork, { type: "answer" });
  await grade(event);
  const discussion = await api("wait?timeout=5");
  assert.equal(discussion.type, "discuss");
  assert.equal(discussion.message, "Clarification one\n\nClarification two");
  await api("apply", { type: "discuss", id: discussion.id, token: discussion.token, reply: "Transport fixture" });
  await api("answer", { id: ids[1], answer: "Saved across restart" });
  const persistedUntil = (await api("state")).processingStatus.until;
  await stop(); await start();
  assert.equal((await api("state")).processingStatus.until, persistedUntil);
  assert.deepEqual((await api("state")).processing, { delaySeconds: 30, autoReread: false, theme: "blue", autoCenter: false });
  const nextWait = api("wait?timeout=5");
  await api("settings", { delaySeconds: 0 });
  const next = await nextWait; assert.equal(next.id, ids[1]); await grade(next);
  // New revisions must not hitch a ride on an already released adjacent action.
  ids = await init();
  await api("settings", { delaySeconds: 1 });
  await api("answer", { id: ids[0], answer: "A" });
  await api("answer", { id: ids[1], answer: "B" });
  const a = await api("wait?timeout=5");
  await api("settings", { delaySeconds: 30 });
  await api("answer", { id: ids[1], answer: "B2" });
  await grade(a);
  const b = await api("wait?timeout=5");
  assert.equal(b.answer, "B", "Unreleased revision must not be grouped into B");
  await grade(b);
  const waiting = await api("state");
  assert.ok(waiting.processingStatus.remainingSeconds > 20);
  assert.ok(waiting.actionQueue.actions.some(action => action.text === "B2" && action.status === "queued"));
  await api("settings", { delaySeconds: 0 });
  const b2 = await api("wait?timeout=5"); assert.equal(b2.answer, "B2"); await grade(b2);
  ids = await init(1);
  assert.equal((await api("state")).processing.autoReread, false, "init retains settings");
  await api("answer", { id: ids[0], answer: "Closed" }); await grade(await api("wait?timeout=5"));
  assert.equal((await api("wait?timeout=5")).type, "timeout", "Manual mode must not start exhaustion reread");
  await api("settings", { autoReread: true });
  assert.equal((await api("wait?timeout=5")).type, "reread");
  console.log("Processing checks passed: reset, replay, release, active work, restart, settings and exhaustion mode");
} finally { await stop(); }
