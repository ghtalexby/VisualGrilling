// Exercise delivery status against a real server in a disposable project.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../skills/grill/grill.mjs", import.meta.url));
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "grill-deferred-"));
const dir = path.join(cwd, "maps"), map = path.join(dir, "check");
let server, url;
async function start() {
  server = spawn(process.execPath, [cli, "serve", "--dir", dir, "--name", "check", "--port", "0"], { cwd, windowsHide: true, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    try { const info = JSON.parse(fs.readFileSync(path.join(map, "server.json"))); if (info.pid === server.pid) { url = info.url; return; } } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error("Server did not start");
}
const request = rawRequest;
async function rawRequest(route, body, expected = 200) {
  const r = await fetch(url + "api/" + route, { method: body === undefined ? "GET" : "POST", headers: { "x-grill": "1", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  assert.equal(r.status, expected, await r.clone().text());
  return r.json();
}
const state = () => request("state");
async function stop() {
  if (!server || server.exitCode !== null) return;
  const ended = new Promise(r => server.once("exit", r));
  await request("stop", {}); await ended;
}
// Experimental scheduling and first delivery against a disposable map.
const accepted = { status: "ok", verdict: "Verified", coverage: { resolved: true, reason: "Checked", sources: [], gaps: [] } };
const apply = (event, data) => request("apply", { type: event.type, token: event.token, id: event.id, ...data });
const expect = async type => {
  const event = await request("wait?timeout=5");
  assert.equal(event.type, type, JSON.stringify(event).slice(0, 400));
  return event;
};
const review = e => apply(e, { audit: e.context.focus.map(n => ({ id: n.id, action: "keep", reason: "Reviewed" })) });
const edit = async (id, answer) => {
  await request("answer", { id, answer });
  const e = await expect("answer");
  assert.equal(e.answer, answer);
  await apply(e, { ...accepted, ancestors: [] });
};
const restart = async () => { await stop(); await start(); };
try {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ knowledge: { rereadThreshold: 1 } }));
  await start();
  await request("init", { title: "Ready", brief: "Check the facts", questions: ["Budget amount?", "Data?", "Owner?", "Risk?", "Scope?", "Budget amount timing?"].map(q => ({ q, options: ["Yes", "No"] })) });
  const ids = (await state()).nodes.filter(n => n.kind === "q").map(n => n.id);
  assert.equal((await state()).processing.autoReread, false);
  for (const id of ids.slice(0, 5)) await request("answer", { id, answer: "Choice " + id });
  const out = spawnSync(process.execPath, [cli, "wait", "--timeout", "5", "--inbox", "--ready", "--name", "check", "--dir", dir], { cwd, windowsHide: true, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const view = JSON.parse(out.stdout);
  assert.ok(view.background.session.includes("Check the facts"));
  assert.deepEqual(view.change.batch.map(n => n.id), ids.slice(1, 5));
  assert.equal(view.change.context.matches[0].id, ids[5]);
  assert.equal(JSON.parse(fs.readFileSync(view.inbox)).token, view.token);
  const entry = { ...accepted, ancestors: [] };
  const result = { ...entry, children: [{ q: "Evidence for that budget?" }],
    batch: view.change.batch.map(({ id, actionId }) => ({ ...entry, id, actionId })) };
  await apply(view, result);
  assert.equal((await state()).nodes.filter(n => n.answer).length, 5);
  const child = (await state()).nodes.find(n => n.parentId === ids[0]);
  await request("answer", { id: child.id, answer: "Evidence" });
  await apply(await expect("answer"), { ...accepted, reviewAncestors: true });
  assert.deepEqual((await state()).deferredReview.ids, [ids[0]]);
  await edit(ids[1], "First correction");
  await edit(ids[1], "Final correction");
  assert.equal((await state()).queueLength, 0);
  await stop();
  // Recover a previously oversized batch after its branches have been reduced.
  const savedPath = path.join(map, "state.json");
  const saved = JSON.parse(fs.readFileSync(savedPath));
  saved.reevaluationError = { ids: ids.slice(0, 2), error: "Oversized", at: Date.now() };
  fs.writeFileSync(savedPath, JSON.stringify(saved));
  await start();
  const spec = await request("spec", {});
  const first = await expect("reevaluate");
  await apply(first, { type: "failure", error: "Interrupted review" });
  await request("actions/retry", { id: spec.actionId });
  const second = await expect("reevaluate");
  assert.deepEqual((await state()).reevaluationError.ids, ids.slice(0, 2));
  assert.deepEqual(second.ids, [ids[0]]);
  await apply(second, { assessments: [{ ...accepted, id: ids[0] }] });
  assert.deepEqual((await state()).reevaluationError.ids, [ids[1]]);
  await restart();
  await review(await expect("reread"));
  const frozen = await expect("spec");
  assert.equal(frozen.nodes.find(n => n.id === ids[1]).answer, "Final correction");
  await apply(frozen, { markdown: "# Reviewed" });
  assert.ok(!(await state()).deferredReview);
  await request("reread", {});
  await review(await expect("reread"));
  assert.equal((await state()).queueLength, 0);
  // An explicit review can be requested from chat too. Retrying must not replay the reply.
  await edit(ids[3], "Revised risk");
  const discussion = await request("discuss", { id: "root", message: "Reread now" });
  await apply(await expect("discuss"), { reply: "Reviewing", reread: true });
  await apply(await expect("reread"), { type: "failure", error: "Interrupted chat review" });
  await request("actions/retry", { id: discussion.actionId });
  await review(await expect("reread"));
  assert.equal((await state()).nodes.find(n => n.id === "root").chat.filter(m => m.text === "Reviewing").length, 1);
  assert.ok(!(await state()).deferredReview);
  await edit(ids[3], "Another risk");
  const forward = await request("discuss", { id: "root", message: "Ask for proof and review" });
  await apply(await expect("discuss"), { reply: "Forwarded", reread: true,
    forward: { id: child.id, message: "Verify the proof" } });
  const forwarded = await expect("discuss");
  await apply(forwarded, { type: "failure", error: "Interrupted forwarded message" });
  await request("actions/retry", { id: forward.actionId });
  const replay = await expect("discuss");
  assert.equal(replay.id, child.id);
  assert.equal(replay.message, forwarded.message);
  await apply(replay, { reply: "Proof checked", assessment: { ...accepted, reviewAncestors: true } });
  const parents = await expect("reevaluate");
  assert.deepEqual(parents.ids, [ids[0]]);
  await apply(parents, { assessments: [{ ...accepted, id: ids[0] }] });
  await review(await expect("reread"));
  assert.ok(!(await state()).deferredReview);
  await request("knowledge-import", {});
  const imported = await expect("knowledge");
  assert.equal(imported.reason, "import");
  await apply(imported, { files: [] });
  await edit(ids[2], "Revised owner");
  await request("finish", {});
  await request("answer", { id: ids[5], answer: "After finish" });
  await review(await expect("reread"));
  const knowledge = await expect("knowledge");
  assert.equal(knowledge.reason, "finish");
  assert.equal(knowledge.nodes.find(n => n.id === ids[2]).answer, "Revised owner");
  await apply(knowledge, { files: [] });
  await apply(await expect("finish"), { summary: "Complete" });
  assert.equal((await state()).actionQueue.paused, true);
  assert.ok(!(await state()).nodes.find(n => n.id === ids[5]).answer);
  for (const skip of [false, true]) {
    await request("actions/continue", {});
    // Process the previously held answer only on the first continuation.
    if (!skip) await apply(await expect("answer"), entry);
    await request("finish", {});
    const issue = await expect("knowledge");
    await apply(issue, { error: "Need clarification", questions: [{ q: skip ? "Who can publish?" : "Which policy applies?" }] });
    const [id] = (await state()).knowledgeResult.questions;
    await edit(id, "Initial");
    await edit(id, "Corrected");
    const retry = await request(skip ? "knowledge-skip" : "knowledge-retry", {});
    const check = await expect("reread");
    await apply(check, { type: "failure", error: "Review interrupted" });
    await request("actions/retry", { id: retry.actionId });
    await restart();
    await review(await expect("reread"));
    if (!skip) {
      const save = await expect("knowledge");
      assert.equal(save.nodes.find(n => n.id === id).answer, "Corrected");
      await apply(save, { files: [] });
    }
    await apply(await expect("finish"), { summary: "Completed after correction" });
    assert.equal((await state()).knowledgeResult.status, skip ? "skipped" : "saved");
    assert.ok(!(await state()).deferredReview);
  }
  console.log("Ready event, five grades, deferred checks, restart, retry, spec and finish passed");
} finally { await stop(); }
