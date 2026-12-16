import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { changeView } from "../skills/grill/changes.mjs";
import { followFiles, parseSubmit } from "../skills/grill/submit.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grill-changes-"));
const inbox = path.join(dir, "inbox.json"), index = path.join(dir, "knowledge-agent-index.json");
const write = (file, obj) => fs.writeFileSync(file, JSON.stringify(obj));
const titles = Array.from({ length: 60 }, (_, i) => "n" + i + " | Title").join("\n");
const focus = [{ id: "p", answer: "before" }, { id: "q", q: "Which?", pending: { answer: "new" } }];
const prev = { contextScope: "live", type: "answer", id: "q", token: randomUUID(), context: { focus, questionTitles: titles } };
const event = { ...prev, token: randomUUID(), question: "Which?", answer: "new", knowledge: { index, revision: "1" },
  context: { focus: [focus[0], { ...focus[1], chat: ["new"] }], questionTitles: titles.replace("n0 | Title", "n0 | Changed") } };
const header = { inbox, type: event.type, token: event.token, id: event.id };
write(index, { revision: "1", ignored: ["secret"] });
fs.writeFileSync(path.join(dir, "session.md"), "original");
const view = changeView(prev, event, header);
assert.deepEqual(view.change.context.titleChanges, { remove: ["n0 | Title"], add: ["n0 | Changed"] });
assert.equal(view.from, prev.token);
assert.deepEqual(view.change.context.focus[0], { unchangedFocusId: "p" });
assert.deepEqual(view.change.context.focus[1].chat, ["new"]);
assert.equal(event.context.focus[1].pending.answer, "new");
assert.equal(view.change.answer, "new");
assert.equal(changeView(prev, { ...event, contextScope: "frozen" }, header), undefined);
assert.equal(changeView(prev, { ...event, capturedForSpec: true }, header), undefined);
assert.equal(changeView(prev, { ...event, answer: "x".repeat(16000) }, header), undefined);
assert.equal(changeView({ ...prev, hubEpoch: "other" }, event, header).from, undefined);
const key = view.background.key;
assert.equal(changeView(prev, event, header, key).background.unchanged, true);
write(index, { revision: "1", ignored: ["new"] });
assert.deepEqual(changeView(prev, event, header, key).background.sources.ignored, ["new"]);
write(index, { revision: "2" });
assert.equal(changeView(prev, event, header, key).background, undefined);

const start = { type: "discuss", id: "root", token: randomUUID(), contextScope: "live" };
const next = { ...start, token: randomUUID(), message: "Next" };
const args = ["--follow-files", "--inbox", inbox, "--token", start.token, "--wait", "5"];
assert.throws(() => parseSubmit([...args, "--file", "x"]));
assert.throws(() => parseSubmit(["--changes"]));
assert.throws(() => parseSubmit([...args, "--rearm"]));
const options = parseSubmit(args);
write(inbox, start);
const records = [];
let calls = 0;
await followFiles(options, line => {
  records.push(line);
  if (line.ready) {
    const tmp = line.file + ".tmp";
    write(tmp, { type: "discuss", id: "root", token: line.ready, reply: "Reply" });
    fs.renameSync(tmp, line.file);
  }
}, () => {
  if (calls === 3) write(inbox, next);
  const result = [{ ok: true }, { phase: "off" }, { actionQueue: { paused: false } },
    { type: next.type, token: next.token, id: next.id, inbox }, { ok: true }, { phase: "off" },
    { actionQueue: { paused: false } }, { type: "timeout" }][calls++];
  return { status: 0, stdout: JSON.stringify(result) };
});
assert.equal(calls, 8);
assert.equal(records[1].next.change.message, "Next");
assert.equal(records[2].ready, next.token);
assert.equal(records[3].next.type, "timeout");
await assert.rejects(followFiles(options), /inbox/);
await assert.rejects(followFiles({ ...options, token: next.token }), /receipt/);
for (const field of ["id", "type", "hubEpoch"]) {
  const first = { ...start, token: randomUUID() };
  write(inbox, first);
  let count = 0;
  await assert.rejects(followFiles({ ...options, token: first.token }, line => {
    if (line.ready) write(line.file, { ...first, reply: "Only once" });
    else write(inbox, { ...next, [field]: "changed" });
  }, () => {
    if (count === 3) write(inbox, next);
    const value = [{ ok: true }, { phase: "off" }, { actionQueue: { paused: false } }, { ...next, inbox }][count++];
    return { status: 0, stdout: JSON.stringify(value) };
  }), /inbox/);
  assert.equal(count, 4);
}
console.log(JSON.stringify({ ok: true, directory: dir }));
