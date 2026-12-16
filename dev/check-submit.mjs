import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { followFiles, parseSubmit, submit } from "../skills/grill/submit.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grill-submit-"));
const inbox = path.join(dir, "inbox.json"), first = path.join(dir, "first.json"), last = path.join(dir, "last.json");
const event = { type: "discuss", id: "root", token: "test-token" };
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
write(inbox, event);
write(first, { ...event, part: 0, more: true, questions: [] });
write(last, { ...event, part: 1, more: false, reply: "Checked." });
const options = parseSubmit(["--inbox", inbox, "--token", event.token, "--file", first, "--file", last, "--dir", dir, "--name", "test", "--hub-epoch", "captured", "--rearm"]);
const calls = [];
const runner = (exe, args) => {
  calls.push(args);
  return { status: 0, stdout: JSON.stringify(calls.length === 1 ? { ok: true, staged: true, nextPart: 1, committed: false } : { ok: true }) };
};
assert.equal(submit(options, runner).ok, true);
assert.equal(calls.length, 2);
assert.ok(!calls[0].includes("--rearm"));
assert.ok(calls[1].includes("--rearm"));
assert.ok(calls.every(args => args.includes("captured")));
write(last, { ...event, token: "stale", part: 1, more: false, reply: "Checked." });
calls.length = 0;
assert.throws(() => submit(options, runner), /identity/);
assert.equal(calls.length, 0, "Complete multipart preflight before the first apply");
write(last, { ...event, part: 1, more: false, reply: "Checked." });
for (const response of [{ status: 1, stderr: "409 stale" }, { status: 0, stdout: "not JSON" }, { status: 0, stdout: '{"ok":false}' }, { status: 0, stdout: '{"ok":true}' }]) {
  let count = 0;
  assert.equal(submit(options, () => { count++; return response; }).ok, false);
  assert.equal(count, 1, "Never continue after a rejected or uncertain intermediate part");
}
assert.throws(() => parseSubmit(["--inbox", inbox, "--inbox", inbox]), /Повтор/);
assert.throws(() => parseSubmit(["--unknown", "x"]), /аргументы/);
assert.throws(() => parseSubmit(["--wait", "4"]), /290/);
assert.throws(() => parseSubmit(["--wait", "50", "--rearm"]), /несовместим/);
const nextOptions = { ...options, rearm: false, wait: 5 };
const staged = { ok: true, staged: true, nextPart: 1, committed: false };
function sequence(values) { let index = 0; return () => ({ status: 0, stdout: JSON.stringify(values[index++]) }); }
assert.equal(submit(nextOptions, sequence([staged, { ok: true }, { phase: "off" }, { actionQueue: { paused: false }, currentWork: null }, { type: "timeout" }])).next.type, "timeout");
assert.equal(submit(nextOptions, sequence([staged, { ok: true }, { phase: "armed" }])).waitingSkipped, "monitor-active");
assert.equal(submit(nextOptions, sequence([staged, { ok: true }, { phase: "off" }, { actionQueue: { paused: true } }])).waitingSkipped, "finish-boundary");
assert.equal(submit(nextOptions, sequence([staged, { ok: true }, { phase: "off" }, { actionQueue: { paused: false }, currentWork: { type: "answer" } }])).waitingSkipped, "reserved-work");
const waitFailure = submit(nextOptions, sequence([staged, { ok: true }, { phase: "off" }, {}]));
assert.equal(waitFailure.ok, false);
assert.equal(waitFailure.applied, true);
assert.equal(waitFailure.phase, "next-event");
for (const size of [20, 7000]) {
  const nextEvent = { type: "answer", id: "next", token: "next-token", answer: "x".repeat(size), context: { full: ["Complete evidence"] } };
  const nextHeader = { type: nextEvent.type, id: nextEvent.id, token: nextEvent.token, inbox };
  let call = 0;
  const bundled = submit(nextOptions, () => {
    if (call === 4) write(inbox, nextEvent);
    return { status: 0, stdout: JSON.stringify([staged, { ok: true }, { phase: "off" }, { actionQueue: { paused: false } }, nextHeader][call++]) };
  });
  assert.equal(bundled.ok, true);
  if (size === 20) assert.deepEqual(bundled.next.event, nextEvent, "Every event field survives lossless bundling");
  else assert.equal(bundled.next.event, undefined, "Large events retain bounded file delivery");
  assert.deepEqual(JSON.parse(fs.readFileSync(inbox)), nextEvent, "The complete inbox remains on disk");
  write(inbox, event);
}
let epochCall = 0;
const epochResult = submit({ ...nextOptions, changes: true }, () => {
  const header = { type: "answer", id: "next", token: "same", hubEpoch: "captured", inbox };
  if (epochCall === 4) write(inbox, { ...header, hubEpoch: "different" });
  return { status: 0, stdout: JSON.stringify([staged, { ok: true }, { phase: "off" }, { actionQueue: { paused: false } }, header][epochCall++]) };
});
assert.equal(epochResult.ok, false);
assert.equal(epochResult.applied, true);
write(inbox, event);
let mismatchCall = 0;
const mismatch = submit(nextOptions, () => {
  if (mismatchCall === 4) write(inbox, { type: "answer", id: "next", token: "different" });
  return { status: 0, stdout: JSON.stringify([staged, { ok: true }, { phase: "off" }, { actionQueue: { paused: false } }, { type: "answer", id: "next", token: "next-token", inbox }][mismatchCall++]) };
});
assert.equal(mismatch.ok, false);
assert.equal(mismatch.applied, true, "Lost next-delivery identity must not replay the accepted result");
write(inbox, event);
let boundedCall = 0;
const boundedEvent = { type: "answer", id: "next", token: "next-token", answer: "x".repeat(2000) };
const boundedHeader = { type: "answer", id: "next", token: "next-token", inbox, sections: "x".repeat(6500) };
const bounded = submit(nextOptions, () => {
  if (boundedCall === 4) write(inbox, boundedEvent);
  return { status: 0, stdout: JSON.stringify([staged, { ok: true }, { phase: "off" }, { actionQueue: { paused: false } }, boundedHeader][boundedCall++]) };
});
assert.equal(bounded.ok, true);
assert.equal(bounded.next.event, undefined, "Combined output budget applies even when the event itself is small");
write(inbox, event);
for (const malformed of [null, [], "unexpected", 1]) {
  let call = 0;
  const failed = submit(options, () => ({ status: 0, stdout: JSON.stringify(call++ === 0 ? { ok: true, staged: true, nextPart: 1, committed: false } : malformed) }));
  assert.equal(failed.ok, false);
  assert.equal(failed.uncertain, true);
  assert.equal(failed.receipts.length, 1, "Keep confirmed intermediate receipts after malformed final JSON");
}
const cli = fileURLToPath(new URL("../skills/grill/grill.mjs", import.meta.url));
const map = path.join(dir, "live");
const child = spawn(process.execPath, [cli, "serve", "--dir", dir, "--name", "live", "--port", "0", "--lang", "en"], { cwd: dir, env: { ...process.env, GRILL_HUB_HOME: path.join(dir, "hub") }, windowsHide: true, stdio: "ignore" });
try {
  let info;
  for (let i = 0; i < 200; i++) {
    try { const saved = JSON.parse(fs.readFileSync(path.join(map, "server.json"))); if (saved.pid === child.pid) { info = saved; break; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(info, "Disposable server started");
  const api = async (route, body) => {
    const response = await fetch(`${info.url.replace(/\/$/, "")}/api/${route}`, { method: "POST", headers: { "x-grill": "1", "content-type": "application/json", "connection": "close" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  await api("init", { title: "Submission", brief: "Check publication", arch: "Node", reserve: [], questions: [{ area: "Tests", q: "What is verified?", why: "Evidence", options: ["Tested", "Unknown"] }] });
  await api("discuss", { id: "root", message: "Explain the check." });
  const wait = spawnSync(process.execPath, [cli, "wait", "--timeout", "5", "--inbox", "--dir", dir, "--name", "live"], { cwd: dir, encoding: "utf8", windowsHide: true });
  assert.equal(wait.status, 0, wait.stderr);
  const received = JSON.parse(fs.readFileSync(path.join(map, "inbox.json")));
  const identity = { type: "discuss", id: received.id, token: received.token };
  write(first, { ...identity, part: 0, more: true, questions: [] });
  write(last, { ...identity, part: 1, more: false, reply: "The real server accepted the ordered transaction." });
  await api("discuss", { id: "root", message: "Next independent explanation." });
  const applied = submit(parseSubmit(["--inbox", path.join(map, "inbox.json"), "--token", received.token, "--file", first, "--file", last, "--dir", dir, "--name", "live", "--wait", "5"]));
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.receipts.length, 2);
  assert.equal(applied.next.type, "discuss");
  assert.equal(applied.next.event.message, "Next independent explanation.");
  assert.deepEqual(applied.next.event, JSON.parse(fs.readFileSync(path.join(map, "inbox.json"))));
  // The listener consumes only the reserved event and a subsequent queued discussion.
  await api("discuss", { id: "root", message: "One more comment." });
  const lines = [];
  const listening = parseSubmit(["--follow-files", "--inbox", path.join(map, "inbox.json"), "--token", applied.next.token, "--dir", dir, "--name", "live", "--wait", "5"]);
  const final = await followFiles(listening, line => {
    lines.push(line);
    if (!line.ready) return;
    const tmp = line.file + ".tmp";
    write(tmp, { type: "discuss", id: "root", token: line.ready, reply: "Published by file " + lines.length });
    fs.renameSync(tmp, line.file);
  });
  assert.equal(lines[1].next.change.message, "One more comment.");
  assert.equal(final.next.type, "timeout");
  const saved = JSON.parse(fs.readFileSync(path.join(map, "state.json")));
  assert.deepEqual(saved.nodes.find(n => n.id === "root").chat.filter(m => m.text?.startsWith("Published by file")).map(m => m.text),
    ["Published by file 1", "Published by file 3"]);
  assert.ok(saved.nodes.find(n => n.id === "root").chat.some(m => m.text === "The real server accepted the ordered transaction."));
  assert.equal((await fetch(`${info.url.replace(/\/$/, "")}/api/state`)).status, 403);
} finally { child.kill(); }
console.log(JSON.stringify({ ok: true, directory: dir, realMultipart: true }));
