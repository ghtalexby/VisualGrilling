import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { knowledge, agentIndex } from "../skills/grill/knowledge.mjs";

const cli = fileURLToPath(new URL("../skills/grill/grill.mjs", import.meta.url));
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "grill-source-selection-"));
const maps = path.join(cwd, "maps"), map = path.join(maps, "auth"), sibling = path.join(maps, "billing");
const env = { ...process.env, GRILL_HUB_HOME: path.join(cwd, ".grill/hub") };
fs.mkdirSync(map, { recursive: true }); fs.mkdirSync(sibling);
const store = knowledge(cwd, maps, map), other = knowledge(cwd, maps, sibling);
let server, url;
const run = args => {
  const result = spawnSync(process.execPath, [cli, ...args, "--dir", maps, "--name", "auth"], { cwd, env, windowsHide: true, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
};
async function start() {
  server = spawn(process.execPath, [cli, "serve", "--dir", maps, "--name", "auth", "--port", "0"], { cwd, env, windowsHide: true, stdio: "ignore" });
  for (let i = 0; i < 200; i++) {
    try { const info = JSON.parse(fs.readFileSync(path.join(map, "server.json"))); if (info.pid === server.pid) { url = info.url; return; } } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error("Server did not start");
}
async function api(route, body, expected = 200) {
  const r = await fetch(url + "api/" + route, { method: body === undefined ? "GET" : "POST", headers: { "x-grill": "1", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  assert.equal(r.status, expected, await r.clone().text()); return r.json();
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const done = new Promise(r => server.once("exit", r)); await api("stop", {}); await done;
}
const selected = roots => ({ status: "selected", topic: "Authentication", roots: roots.map(path => ({ path, reason: "Relevant evidence" })) });
try {
  fs.mkdirSync(path.join(cwd, "docs/auth"), { recursive: true });
  fs.mkdirSync(path.join(cwd, "import"));
  fs.mkdirSync(path.join(cwd, "src"));
  fs.writeFileSync(path.join(cwd, "README.md"), "# Product");
  fs.writeFileSync(path.join(cwd, "docs/auth/design.md"), "# Authentication");
  fs.writeFileSync(path.join(cwd, "src/auth.js"), "export const auth = true;");
  fs.writeFileSync(path.join(cwd, "billing.md"), "# Billing");
  for (let i = 0; i < 10005; i++) fs.writeFileSync(path.join(cwd, "import", `${i}.json`), "{}");
  const pending = run(["sources", "--prepare", "--topic", "Authentication"]);
  assert.equal(pending.status, "pending");
  assert.deepEqual(run(["sources", "--prepare", "--topic", "Changed"]), pending);
  const browsing = run(["sources", "--browse"]);
  assert.ok(browsing.entries.some(e => e.path === "import/"));
  assert.ok(!browsing.entries.some(e => e.path === "maps/"));
  const bounded = run(["sources", "--browse", "--path", "import/"]);
  assert.equal(bounded.inspected, 200); assert.equal(bounded.truncated, true);
  assert.equal(store.index().warnings.length, 1);
  assert.throws(() => store.commit([], [], store.index().documentsRevision), /Документы изменились/);
  assert.ok(other.index().warnings.some(w => w.includes("10000")), "Legacy sibling keeps its policy");
  await start();
  await api("init", { title: "Auth", questions: [] }, 409);
  for (const route of ["knowledge-sources", "knowledge"]) assert.equal((await fetch(url + "api/" + route)).status, 403);
  assert.equal((await fetch(url + "api/knowledge-sources", { method: "POST", body: "{}" })).status, 403);
  const selection = selected(["README.md", "docs/auth/", "src/auth.js"]);
  fs.writeFileSync(path.join(cwd, "selection.json"), JSON.stringify({ expected: pending, selection }));
  assert.deepEqual(run(["sources", "--file", path.join(cwd, "selection.json")]).selection, selection);
  assert.deepEqual(run(["sources"]), selection);
  // Selected traversal must not enumerate unrelated ancestor siblings.
  const originalReadDir = fs.readdirSync;
  fs.readdirSync = (target, ...args) => {
    if ([cwd, path.join(cwd, "docs"), path.join(cwd, "import")].includes(String(target))) throw new Error("Unselected enumeration");
    return originalReadDir(target, ...args);
  };
  let index;
  try { index = store.index(); } finally { fs.readdirSync = originalReadDir; }
  assert.deepEqual(index.warnings, []);
  assert.deepEqual(index.documents.map(d => d.path).sort(), ["README.md", "docs/auth/design.md"]);
  assert.deepEqual(agentIndex(index).selection, selection);
  assert.equal(store.indexPaths().index, path.join(map, "knowledge-agent-index.json"));
  assert.deepEqual(other.sources.get(), null);
  other.sources.set(selected(["billing.md"]), null);
  assert.deepEqual(other.index().documents.map(d => d.path), ["billing.md"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(store.indexPaths().index)).selection, selection);
  for (const invalid of ["../README.md", "/README.md", "C:/README.md", "docs\\auth/", "maps/", "missing.md", "docs/auth", "README.md/"]) {
    await api("knowledge-sources", { expected: selection, selection: selected([invalid]) }, 400);
  }
  await api("knowledge-sources", { expected: pending, selection }, 400);
  await api("knowledge-sources", { expected: selection, selection: selected(["README.md", "README.md"]) }, 400);
  store.setIgnored("README.md", true);
  assert.ok(!store.sources.browse().entries.some(e => e.path === "README.md"));
  await api("knowledge-sources", { expected: selection, selection }, 400);
  store.setIgnored("README.md", false);
  await api("init", { title: "Auth", brief: "Auth", arch: "Modules", reserve: [], questions: [{ q: "How is auth checked?", options: ["Server", "Client"] }] });
  await api("discuss", { id: "root", message: "Explain auth" });
  const event = await api("wait?timeout=5");
  assert.equal(event.type, "discuss"); assert.equal(event.knowledge.index, store.indexPaths().index);
  const expanded = selected(["README.md", "docs/auth/", "src/auth.js", "billing.md"]);
  await api("knowledge-sources", { expected: selection, selection: expanded });
  await api("apply", { type: "discuss", id: "root", token: event.token, reply: "Stale evidence" }, 409);
  await stop(); await start();
  assert.deepEqual(await api("knowledge-sources"), expanded);
  assert.ok((await api("state")).nodes.find(n => n.id === "root").chat.some(m => m.text === "Explain auth"));
  await api("knowledge-sources", { expected: expanded, selection: selected([]) });
  fs.writeFileSync(path.join(cwd, "docs/vgril/shared.md"), "# Shared memory");
  assert.deepEqual((await api("knowledge")).documents.map(d => d.path), ["docs/vgril/shared.md"]);
  await api("knowledge-document?path=README.md", undefined, 404);
  await stop();
  fs.writeFileSync(path.join(cwd, "chosen.md"), "# Required evidence");
  store.sources.set(selected(["chosen.md"]), selected([]));
  fs.unlinkSync(path.join(cwd, "chosen.md")); fs.mkdirSync(path.join(cwd, "chosen.md"));
  assert.ok(store.index().warnings.some(w => w.includes("chosen.md")));
  assert.throws(() => store.commit([], [], store.index().documentsRevision), /Документы изменились/);
  store.sources.set(selected([]), selected(["chosen.md"]));
  if (process.platform === "win32") {
    store.sources.set(selected(["DOCS/"]), selected([]));
    const caseIndex = store.index();
    assert.equal(caseIndex.warnings.length, 0);
    assert.equal(caseIndex.documents.length, 2);
    assert.equal(new Set(caseIndex.documents.map(d => d.path.toLowerCase())).size, 2);
    store.sources.set(selected([]), selected(["DOCS/"]));
    assert.throws(() => store.sources.set(selected(["docs./"]), selected([])), /Некорректный/);
    assert.throws(() => store.sources.set(selected(["docs /"]), selected([])), /Некорректный/);
    const nestedMaps = path.join(cwd, "data/maps"), nestedMap = path.join(nestedMaps, "a");
    fs.mkdirSync(nestedMap, { recursive: true });
    fs.writeFileSync(path.join(nestedMap, "report.md"), "# Runtime artifact");
    fs.writeFileSync(path.join(cwd, "data/auth.md"), "# Auth evidence");
    const nestedStore = knowledge(cwd, nestedMaps, nestedMap);
    nestedStore.sources.set(selected(["DATA/"]), null);
    const nestedIndex = nestedStore.index();
    assert.equal(nestedIndex.warnings.length, 0);
    assert.ok(nestedIndex.documents.some(d => d.path.toLowerCase() === "data/auth.md"));
    assert.ok(!nestedIndex.documents.some(d => d.path.toLowerCase().includes("data/maps/")), "Custom runtime tree stays excluded with differently cased ancestor roots");
  }
  // A selected directory replaced by a link must neither be followed nor look complete.
  try {
    fs.symlinkSync(path.join(cwd, "import"), path.join(cwd, "linked"), "junction");
    assert.throws(() => store.sources.set(selected(["linked/"]), selected([])), /обычные/);
    fs.symlinkSync(path.join(cwd, "import"), path.join(cwd, "docs/ignored-link"), "junction");
    fs.writeFileSync(path.join(cwd, ".grill/knowledge-ignore.json"), JSON.stringify(["docs/ignored-link/"]));
    store.sources.set(selected(["docs/"]), selected([]));
    const linkedIndex = store.index();
    assert.deepEqual(linkedIndex.warnings, []);
    store.commit([], [], linkedIndex.documentsRevision);
    fs.mkdirSync(path.join(cwd, "replaced"));
    store.sources.set(selected(["replaced/"]), selected(["docs/"]));
    fs.rmdirSync(path.join(cwd, "replaced"));
    fs.symlinkSync(path.join(cwd, "import"), path.join(cwd, "replaced"), "junction");
    assert.ok(store.index().warnings.some(w => w.includes("replaced/")), "Explicit roots replaced by links remain incomplete");
  } catch (e) { if (!["EPERM", "EACCES"].includes(e.code)) throw e; }
  // Preserve older layouts with --dir equal to the project, including unnamed maps.
  const oldMap = path.join(cwd, "old-map"); fs.mkdirSync(oldMap);
  const oldStore = knowledge(cwd, cwd, oldMap);
  oldStore.sources.prepare("Legacy layout");
  assert.ok(oldStore.sources.browse().entries.some(e => e.path === "README.md"));
  assert.ok(!oldStore.sources.browse().entries.some(e => e.path === "old-map/"));
  oldStore.sources.set(selected(["README.md"]), oldStore.sources.get());
  assert.ok(oldStore.index().documents.some(d => d.path === "README.md"));
  const unnamed = knowledge(cwd, cwd, cwd);
  unnamed.sources.set(selected(["README.md"]), null);
  assert.ok(unnamed.sources.browse().entries.some(e => e.path === "README.md"));
  assert.ok(!unnamed.sources.browse().entries.some(e => e.path === "old-map/"));
  assert.ok(!unnamed.sources.browse().entries.some(e => e.path === "knowledge-sources.json"));
  assert.ok(unnamed.index().documents.some(d => d.path === "README.md"));
  console.log("source selection checks passed");
} finally {
  await stop().catch(() => { server?.kill(); });
  fs.rmSync(cwd, { recursive: true, force: true });
}
