import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { knowledge, agentIndex } from "../skills/grill/knowledge.mjs";

const cli = fileURLToPath(new URL("../skills/grill/grill.mjs", import.meta.url));
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "grill-knowledge-limits-"));
const maps = path.join(cwd, ".grill"), map = path.join(maps, "limits");
fs.mkdirSync(map, { recursive: true });
const store = knowledge(cwd, maps);
let server, url;
async function start() {
  server = spawn(process.execPath, [cli, "serve", "--name", "limits", "--port", "0"], {
    cwd, windowsHide: true, stdio: "ignore", env: { ...process.env, GRILL_HUB_HOME: path.join(cwd, ".grill/hub") }
  });
  for (let i = 0; i < 200; i++) {
    try { const info = JSON.parse(fs.readFileSync(path.join(map, "server.json"))); if (info.pid === server.pid) { url = info.url; return; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("Server did not start");
}
async function api(route, body, expected = 200) {
  const response = await fetch(url + "api/" + route, { method: body === undefined ? "GET" : "POST", headers: { "x-grill": "1", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  assert.equal(response.status, expected, await response.clone().text()); return response.json();
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const done = new Promise(resolve => server.once("exit", resolve));
  await api("stop", {}); await done;
}
try {
  fs.mkdirSync(path.join(cwd, "data"));
  fs.mkdirSync(path.join(cwd, "docs"));
  fs.writeFileSync(path.join(cwd, "README.md"), "# Project");
  fs.writeFileSync(path.join(cwd, "docs/architecture.md"), "# Architecture");
  for (let i = 0; i < 10005; i++) fs.writeFileSync(path.join(cwd, "data", `${i}.json`), "{}");
  const partial = store.index();
  assert.ok(partial.warnings.some(w => w.includes("10000") && w.includes("data")));
  assert.deepEqual(partial.documents.map(d => d.path).sort(), ["README.md", "docs/architecture.md"]);
  assert.ok(partial.directories.includes("data/"));
  assert.deepEqual(agentIndex(partial).warnings, partial.warnings);
  assert.throws(() => store.commit([], [], partial.documentsRevision), /Документы изменились/);
  // The partial inventory still exposes the directory needed to recover through the UI.
  store.setIgnored("data/", true);
  assert.equal(store.index().warnings.length, 0);
  assert.notEqual(store.index().documentsRevision, partial.documentsRevision);
  store.setIgnored("data/", false);

  await start();
  await api("init", { title: "Limits", brief: "Large project", arch: "Data files", reserve: [], questions: [
    { q: "Where do records live?", why: "Routing", options: ["One database", "Several databases"] }
  ] });
  assert.equal((await fetch(url + "api/state")).status, 403);
  await api("discuss", { id: "root", message: "Explain the storage boundary" });
  let event = await api("wait?timeout=5");
  assert.equal(event.type, "discuss");
  assert.ok(event.knowledge.warnings.some(w => w.includes("10000")));
  await stop(); await start();
  const recovered = await api("wait?timeout=5");
  assert.equal(recovered.type, "discuss");
  assert.notEqual(recovered.token, event.token);
  await api("apply", { type: "discuss", id: "root", token: event.token, reply: "Stale" }, 409);
  await api("apply", { type: "discuss", id: "root", token: recovered.token, reply: "The index is partial; data is preserved." });
  assert.equal((await api("state")).currentWork, null);
  await api("knowledge-ignore", { path: "data/", ignored: true });
  assert.equal((await api("knowledge")).warnings.length, 0);

  // A different index failure during delivery must become a visible retryable failure,
  // not leave the discussion in thinking with no reserved worker event.
  const admitted = await api("discuss", { id: "root", message: "Preserve this message after a delivery failure" });
  fs.writeFileSync(path.join(maps, "knowledge-ignore.json"), "invalid JSON");
  assert.equal((await api("wait?timeout=5")).type, "timeout");
  const failed = await api("state");
  assert.equal(failed.currentWork, null);
  assert.ok(!failed.nodes.find(n => n.id === "root").discuss);
  assert.ok(failed.nodes.find(n => n.id === "root").chat.some(m => m.text.includes("Preserve this message")));
  assert.equal(failed.actionQueue.actions.find(a => a.id === admitted.actionId).status, "failed");
  fs.writeFileSync(path.join(maps, "knowledge-ignore.json"), '["data/"]');
  await api("discuss", { id: "root", message: "Continue after repair" });
  event = await api("wait?timeout=5");
  assert.equal(event.type, "discuss");
  await api("apply", { type: "discuss", id: "root", token: event.token, reply: "Recovered" });
  await stop();

  fs.mkdirSync(path.join(cwd, "documents"));
  for (let i = 0; i < 1001; i++) fs.writeFileSync(path.join(cwd, "documents", `${i}.md`), "# Note");
  const documentLimit = store.index();
  assert.equal(documentLimit.files.length, 1000);
  assert.ok(documentLimit.warnings.some(w => w.includes("1000 документов")));
  assert.throws(() => store.commit([], [], documentLimit.documentsRevision), /Документы изменились/);
  store.setIgnored("documents/", true);
  assert.equal(store.index().warnings.length, 0);
  console.log("Knowledge limits passed: bounded partial index, exclusion recovery, delivery, failure receipts and restart");
} finally {
  await stop();
  const resolved = path.resolve(cwd);
  if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith("grill-knowledge-limits-")) throw new Error("Unsafe test path");
  fs.rmSync(resolved, { recursive: true, force: true });
}
