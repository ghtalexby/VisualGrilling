import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sessionUsage } from "../skills/grill/usage.mjs";

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "grill-usage-"));
const base = path.join(cwd, "maps"), home = path.join(cwd, "codex");
const id = "11111111-1111-1111-1111-111111111111", other = "22222222-2222-2222-2222-222222222222";
const folder = path.join(home, "sessions", "2026", "11", "10");
fs.mkdirSync(base); fs.mkdirSync(folder, { recursive: true });
const file = path.join(folder, `rollout-date-${id}.jsonl`);
const binding = (provider = "codex", thread = id) => fs.writeFileSync(path.join(base, "agent-connection.json"), JSON.stringify({ provider, id: thread, codexHome: home }));
const total = { input_tokens: 100, cached_input_tokens: 80, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 120 };
const line = value => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: value } } }) + "\n";
const sleep = ms => new Promise(r => setTimeout(r, ms));
let server, url;
async function start() {
  server = spawn(process.execPath, [fileURLToPath(new URL("../skills/grill/grill.mjs", import.meta.url)), "serve", "--dir", base, "--port", "0"], { cwd, stdio: "ignore", windowsHide: true });
  for (let i = 0; i < 100; i++) {
    try { const info = JSON.parse(fs.readFileSync(path.join(base, "server.json"))); if (info.pid === server.pid) { url = info.url; return; } } catch {}
    await sleep(50);
  }
  throw Error("Server startup timed out");
}
async function stop() { if (server && server.exitCode === null && server.signalCode === null) { const done = new Promise(r => server.once("exit", r)); server.kill(); await done; } }
const state = async () => (await fetch(url + "api/state", { headers: { "x-grill": "1" } })).json();
try {
  assert.equal(await sessionUsage(base)(), null);
  binding(); fs.writeFileSync(file, line(total));
  assert.deepEqual(await sessionUsage(base)(), { provider: "codex", scope: "session", ...total, tokens_complete: true, model_responses: null, model_responses_complete: false });
  fs.appendFileSync(file, line(total) + '{"type":');
  assert.equal((await sessionUsage(base)()).total_tokens, 120);
  fs.writeFileSync(file, line({ ...total, total_tokens: -1 }));
  assert.equal(await sessionUsage(base)(), null);
  fs.writeFileSync(file, line({ ...total, input_tokens: "100" }));
  assert.equal(await sessionUsage(base)(), null);
  fs.writeFileSync(file, line(total) + "x".repeat(4 * 1024 * 1024 + 1));
  assert.equal(await sessionUsage(base)(), null);
  fs.writeFileSync(file, line(total));
  const read = sessionUsage(base);
  assert.equal((await read()).total_tokens, 120);
  binding("codex", other); await sleep(1050);
  assert.equal(await read(), null);
  binding("claude"); await sleep(1050);
  assert.equal(await read(), null);
  binding(); await start();
  assert.equal((await fetch(url + "api/state")).status, 403);
  const before = await state(); assert.equal(before.sessionUsage.total_tokens, 120);
  fs.appendFileSync(file, line({ ...total, input_tokens: 200, total_tokens: 220 }));
  await sleep(1050);
  const after = await state(); assert.equal(after.version, before.version); assert.equal(after.sessionUsage.total_tokens, 220); assert.equal(after.sessionUsage.since_start_tokens, 100);
  assert.ok(!JSON.stringify(after.sessionUsage).includes(home));
  await stop(); await start(); assert.equal((await state()).sessionUsage.since_start_tokens, 100);
  const usageRecord = (response, input) => JSON.stringify({ type: "token_usage_record", payload: { thread_id: id, response_id: response, usage: { ...total, input_tokens: input, total_tokens: input + total.output_tokens } } }) + "\n";
  fs.writeFileSync(file, usageRecord("a", 110000) + usageRecord("a", 110000));
  const accurate = sessionUsage(base);
  assert.equal((await accurate()).input_tokens, 110000);
  assert.equal((await accurate()).model_responses, 1);
  assert.equal((await accurate()).model_responses_complete, true);
  await sleep(1050); assert.equal((await state()).sessionHint, null);
  fs.appendFileSync(file, usageRecord("b", 130000) + usageRecord("b", 130000));
  await sleep(1050);
  assert.equal((await accurate()).input_tokens, 240000);
  assert.equal((await accurate()).model_responses, 2);
  const large = await state(); assert.equal(large.sessionUsage.last_input_tokens, 130000); assert.equal(large.sessionHint, "rollover");
  assert.equal((await sessionUsage(base)()).input_tokens, 240000, "Restart scans all unique responses");
  assert.equal((await sessionUsage(base)()).model_responses, 2, "Restart deduplicates responses");
  assert.ok(!JSON.stringify(large.sessionUsage).includes(id));
  const headers = { "x-grill": "1", "content-type": "application/json" };
  await fetch(url + "api/init", { method: "POST", headers, body: JSON.stringify({ title: "Usage", questions: [{ q: "Q?" }] }) });
  const q = (await state()).nodes.find(n => n.kind === "q");
  await fetch(url + "api/answer", { method: "POST", headers, body: JSON.stringify({ id: q.id, answer: "A" }) });
  const delivered = await (await fetch(url + "api/wait?timeout=5", { headers: { ...headers, "x-grill-cli": "1" } })).json();
  assert.equal(delivered.sessionHint, "rollover");
  await fetch(url + "api/apply", { method: "POST", headers: { ...headers, "x-grill-cli": "1" }, body: JSON.stringify({ type: "answer", id: q.id, token: delivered.token, status: "ok", verdict: "Checked", ancestors: [] }) });
  fs.appendFileSync(file, usageRecord("c", 140000)); await sleep(1050);
  await fetch(url + "api/wait?timeout=5", { headers: { ...headers, "x-grill-cli": "1" } });
  const stats = (await state()).contextStats;
  assert.equal(stats.totals.answer.usage.input_tokens, 140000);
  assert.equal(stats.recent[0].requests, 2);
  fs.appendFileSync(file, usageRecord("d", 130000));
  await fetch(url + "api/init", { method: "POST", headers, body: JSON.stringify({ questions: [{ q: "Reset?" }] }) });
  assert.equal((await state()).sessionUsage.since_start_tokens, 0);
  const post = async (route, body) => {
    const response = await fetch(url + "api/" + route, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.text());
  };
  const wait = async () => (await fetch(url + "api/wait?timeout=5", { headers })).json();
  await post("finish", {});
  const knowledge = await wait();
  assert.equal(knowledge.type, "knowledge");
  await post("apply", { type: "knowledge", token: knowledge.token, files: [] });
  const finish = await wait();
  assert.equal(finish.type, "finish");
  fs.appendFileSync(file, usageRecord("e", 500));
  await post("apply", { type: "finish", token: finish.token, summary: "Complete" });
  const finished = await state();
  assert.equal(finished.contextStats.totals.finish.usage.input_tokens, 500);
  assert.equal(finished.sessionUsage.since_start_tokens, 520);
  binding("codex", other);
  assert.equal((await state()).sessionUsage, null);
  fs.appendFileSync(file, usageRecord("f", 600));
  binding();
  assert.equal((await state()).sessionUsage.since_start_tokens, 0, "A binding without telemetry breaks the previous interval");
  const rewritten = sessionUsage(base);
  fs.writeFileSync(file, usageRecord("a", 100) + usageRecord("b", 200));
  assert.equal((await rewritten()).input_tokens, 300);
  fs.writeFileSync(file, usageRecord("a", 150) + usageRecord("b", 200) + usageRecord("c", 300));
  assert.equal((await rewritten(true)).input_tokens, 650);
  for (const invalid of ["{malformed\n", usageRecord("bad", -1), usageRecord("a", 220000)]) {
    fs.writeFileSync(file, usageRecord("a", 110000) + invalid);
    const partial = await sessionUsage(base)();
    assert.equal(partial.input_tokens, 110000, "Keep observed token aggregates");
    assert.equal(partial.model_responses, null, "Damaged response telemetry is not an exact count");
    assert.equal(partial.model_responses_complete, false);
  }
  fs.writeFileSync(file, usageRecord("a", 100) + line({ ...total, input_tokens: 1000, total_tokens: 1020 }));
  const mismatch = await sessionUsage(base)();
  assert.equal(mismatch.total_tokens, 1020);
  assert.equal(mismatch.tokens_complete, false);
  assert.equal(mismatch.model_responses, null);
  for (const bad of [{ cached_input_tokens: 101 }, { reasoning_output_tokens: 21 }, { total_tokens: 121 }]) {
    fs.writeFileSync(file, line({ ...total, ...bad }));
    assert.equal(await sessionUsage(base)(), null);
  }
  fs.writeFileSync(file, usageRecord("a", 110000));
  const recovery = sessionUsage(base);
  assert.equal((await recovery()).model_responses, 1);
  fs.appendFileSync(file, "{bad\n"); await sleep(1050);
  assert.equal((await recovery()).model_responses_complete, false);
  fs.appendFileSync(file, usageRecord("b", 120000)); await sleep(1050);
  assert.equal((await recovery()).model_responses, null, "Valid appends cannot erase earlier damage");
  fs.writeFileSync(file, usageRecord("new", 100)); await sleep(1050);
  assert.equal((await recovery()).model_responses, 1, "Truncation resets incompleteness");
  fs.appendFileSync(file, '{"type":'); await sleep(1050);
  assert.equal((await recovery()).model_responses, null, "An unfinished record is not exact");
  fs.appendFileSync(file, '"response_item"}\n'); await sleep(1050);
  assert.equal((await recovery()).model_responses, 1, "Completing a valid partial line recovers exactness");
  fs.unlinkSync(file); await sleep(1050); assert.equal((await state()).sessionUsage, null);
  console.log("Session usage checks passed");
} finally { await stop(); fs.rmSync(cwd, { recursive: true, force: true }); }
