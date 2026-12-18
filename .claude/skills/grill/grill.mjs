#!/usr/bin/env node
// grill.mjs — local map server + CLI bridge between Claude Code and the grill map in the browser.
// Node 18+, no dependencies.
//
//   node grill.mjs start [--port 4777] [--no-open] [--lang en|ru] [--locale file.json] [--continue] [--resume-stopped]   start server, set language, open browser; --continue releases a finish boundary
//   node grill.mjs init   < {"title","brief","arch","questions":[...]}   load the first questions
//   node grill.mjs wait   [--timeout 280] [--inbox [--ready]] [--inline]       block until the user does something
//   node grill.mjs watch  [--timeout 280] [--max-wait 1800] [--inbox] [--inline] wait across timeouts for one event
//   node grill.mjs monitor [--status | --stop | --event <delivery>] [--inline]  Codex event-driven wake-up
//   node grill.mjs reread                 request a whole-map review
//   node grill.mjs discuss < {"id":"...","message":"..."}  send a chat command
//   node grill.mjs node <id>... | branch <id> | index [--questions] | search <text> | search --topic <topic> | related <id> [--token <readToken>]
//   node grill.mjs state                  inspect cards to identify a chat-command target
//   node grill.mjs apply [--rearm] < {"type":"answer"|"discuss"|"question"|"idea"|"more"|"reread"|"finish"|"spec"|"notes", ...}   send agent's result to the map
//   node grill.mjs apply --file result.json --token expected [--rearm]   apply a local result without printing it
//   node grill.mjs knowledge [--compact] | knowledge-import | knowledge-retry | knowledge-skip | spec-migrate
//   node grill.mjs sources [--prepare --topic text | --browse --path dir/ | --file selection.json]
//   node grill.mjs config                                       print active session configuration
//   node grill.mjs spec                                         request an implementation plan
//   node grill.mjs transfer [--status | --prepare | --claim | --error message] [--id request]
//   node grill.mjs status | report | stop
//   node grill.mjs list                                              all grillings in --dir
//
// GET /api/maps shares list discovery; watch --inbox identifies its map with name (null for legacy).
// Every command takes [--dir .grill] [--name <name>]: the map lives in <dir>/<name>, or in <dir> itself without --name.

import { changeView } from "./changes.mjs";
import { knowledgeDelta, evidenceNode, reviewContext, deliveryNode as compactNode, focusedContext as contextProjection, branchIds, indexText, ranking, neighbours, vocabulary, applySemantics, validateDuplicates, reconcileLinks, validateLinks } from "./context.mjs";
import { validateResults } from "./result-preflight.mjs";
import { coverageResult, problemGrade } from "./followups.mjs";
import { discussionResult, discussionParts } from "./discussion.mjs";
import { actionRoutes, initializeActions, acceptAction, waitingActions, activeActions, executableActions, actionGroup, cancellation, cancelActions, archiveChanges } from "./actions.mjs";
import http from "node:http";
import fs from "node:fs";
import { finishUsage, workerDeclaration, fieldChanges, usageFields } from "./telemetry.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import { locale, revision, translate, page } from "./i18n.mjs";
import { previews } from "./preview.mjs";
import { registerBoard, updateObservation } from "./hub/registry.mjs";
import { stopFencedAgent } from "./hub/stop.mjs";
import { sessionUsage } from "./usage.mjs";
import { acquireServerLock } from "./server-lock.mjs";
import { mapSettings, processingWindow } from "./processing.mjs";
import { validateWorkerReuseSettings, validateWorkerContextAck } from "./worker-reuse.mjs";
import { currentSessionBinding, writeSessionBinding, bindSession, requestResume, codexConnection, requestWake, requestTransfer, transferBinding, ResumeError } from "./connection.mjs";
import { previewDocument } from "./preview-view.mjs";
import { knowledge, digest, agentIndex } from "./knowledge.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (n, d) => { const i = argv.indexOf("--" + n); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
const has = n => argv.includes("--" + n);
// Windows reserved device names can't be folder names
const NAME_RE = /^(?!(con|prn|aux|nul|com\d|lpt\d)$)[a-z0-9][a-z0-9-]{0,39}$/;
const NAME = opt("name", null);
if (has("name") && !NAME_RE.test(NAME ?? "") || argv.some(a => a.startsWith("--name="))) { console.error("Имя грилинга: латиница в нижнем регистре, цифры и дефис, до 40 символов (например, arch или money-model); нельзя con, prn, aux, nul, com0–9, lpt0–9"); process.exit(1); }
const BASE = path.resolve(opt("dir", ".grill"));
const DIR = NAME ? path.join(BASE, NAME) : BASE;
const STATE = path.join(DIR, "state.json");
const INFO = path.join(DIR, "server.json");
const IMAGES = path.join(DIR, "images");
const IMG_RE = /^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/;
const IMG_TYPE = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const IMG_MAX = 8 * 1024 * 1024, IMG_COUNT = 4;
// The type comes from the file signature, never from the client; SVG stays out because it can carry scripts.
const sniffImage = b => b.toString("latin1", 0, 8) === "\x89PNG\r\n\x1a\n" ? "png" : b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? "jpg" : b.toString("latin1", 0, 4) === "GIF8" ? "gif" : b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP" ? "webp" : null;
const CLI = c => `node "${path.join(HERE, "grill.mjs")}" ${c}${NAME ? " --name " + NAME : ""}`;
const START = CLI("start");
const ORDER = ["gap", "weak", "verify", "open", "ok"];
const countQ = nodes => { const c = { open: 0, ok: 0, weak: 0, gap: 0, verify: 0 }; nodes.filter(n => n.kind === "q" && !n.obsolete).forEach(n => c[n.status]++); return c; };
const samePath = (a, b) => process.platform === "win32" ? String(a).toLowerCase() === b.toLowerCase() : a === b;

const uid = () => "n" + Math.random().toString(36).slice(2, 9);
const clean = (s, m) => String(s ?? "").trim().slice(0, m);
const readJSON = f => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const atomicWrite = (file, text) => {
  const tmp = file + "." + randomUUID() + ".tmp";
  try { fs.writeFileSync(tmp, text, { flag: "wx" }); fs.renameSync(tmp, file); }
  finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
};
const freshState = () => ({ version: 0, reserve: null, reserveRevision: null, reevaluation: null, title: "", brief: "", arch: "", notes: "", nodes: [{ id: "root", parentId: null, kind: "root" }], queue: [], questionRequests: [], summary: null, finished: false, morePending: false, finishPending: false, rereadJob: null, rereadResult: null });

async function doubleClickTime() {
  const valid = value => Number.isFinite(value) && value > 0 && value <= 10000;
  const override = Number(process.env.GRILL_DOUBLE_CLICK_MS);
  if (valid(override)) return override;
  // Browsers do not expose the desktop double-click interval. Read the local host's preference.
  const commands = {
    win32: ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", 'Add-Type -TypeDefinition \'using System.Runtime.InteropServices; public static class GrillMouse { [DllImport("user32.dll")] public static extern uint GetDoubleClickTime(); }\'; [GrillMouse]::GetDoubleClickTime()']],
    darwin: ["osascript", ["-l", "JavaScript", "-e", 'ObjC.import("AppKit"); $.NSEvent.doubleClickInterval * 1000']],
    linux: /(^|:)gnome($|:)/i.test(process.env.XDG_CURRENT_DESKTOP || "") ? ["gsettings", ["get", "org.gnome.desktop.peripherals.mouse", "double-click"]] : null
  };
  try {
    const command = commands[process.platform];
    if (command) {
      const { stdout } = await promisify(execFile)(...command, { timeout: 3000, maxBuffer: 8192, windowsHide: true });
      const value = Number(stdout.trim().split(/\s+/).at(-1));
      if (valid(value)) return value;
    }
  } catch {}
  // Conservative fallback for unavailable desktop settings; an explicit environment override is supported.
  return 5000;
}

/* ============================== server ============================== */
async function serve() {
  fs.mkdirSync(DIR, { recursive: true });
  const releaseServerLock = acquireServerLock(DIR);
  process.once("exit", releaseServerLock);
  const usageReader = sessionUsage(BASE, NAME);
  let latestUsage = null;
  const baselineFile = path.join(DIR, "usage-baseline.json");
  let baseline = readJSON(baselineFile);
  function measureInterval(usage, reset = false) {
    const identity = usageReader.identity();
    const key = identity && createHash("sha256").update(identity).digest("hex");
    if (!usage) {
      if (reset || (key && baseline && key !== baseline.key)) {
        baseline = null;
        try { fs.unlinkSync(baselineFile); } catch { /* Optional telemetry. */ }
      }
      return null;
    }
    if (reset || baseline?.key !== key || (usage.tokens_complete && (!Number.isSafeInteger(baseline.total) || baseline.total < 0))) {
      baseline = { key, total: usage.tokens_complete ? usage.total_tokens : null };
      try { atomicWrite(baselineFile, JSON.stringify(baseline)); } catch { /* Optional telemetry. */ }
    }
    const sinceStart = usage.tokens_complete && baseline.total !== null && usage.total_tokens >= baseline.total
      ? usage.total_tokens - baseline.total : null;
    return { ...usage, since_start_tokens: sinceStart };
  }
  const readUsage = async (force = false) => latestUsage = measureInterval(await usageReader(force));
  await readUsage();
  const settings = config(false);
  let S = readJSON(STATE) || freshState();
  S.processing = { delaySeconds: 0, autoReread: !settings.session.deferReview, theme: "system", autoCenter: false, ...S.processing };
  let processingTimer = null;
  const lifecycleFile = path.join(DIR, "hub-lifecycle.json");
  let lifecycle = readJSON(lifecycleFile) || { managed: false, paused: false, epoch: null };
  const supersedeTransfer = () => {
    if (!S.sessionTransfer) return;
    S.supersededTransfer = { ...S.sessionTransfer, supersededAt: Date.now() };
    delete S.sessionTransfer;
  };
  // A process restart invalidates every old result, even if Stop never ran.
  if (lifecycle.managed) { supersedeTransfer(); lifecycle = { managed: true, paused: true, epoch: randomUUID(), attached: null }; atomicWrite(lifecycleFile, JSON.stringify(lifecycle)); }
  let board = null, stopping = false, registryError = null;
  const hubStatus = () => ({ id: board?.id, dir: DIR, base: BASE, name: NAME, generation: lifecycle.epoch, registryError, ...lifecycle, connected: (!lifecycle.managed || !!lifecycle.attached) && !lifecycle.paused && isListening(), waiting: waiters.some(w => !w.res.destroyed), monitorArmed: monitor?.phase === "armed", workActive: workIsCurrent(), observedAt: lastActivity || null, checkedAt: Date.now() });
  const checkEpoch = (req, body) => {
    if (stopping || lifecycle.managed && (lifecycle.paused || (body?.hubEpoch || req.headers["x-grill-epoch"]) !== lifecycle.epoch)) throw [409, "Обработка карты остановлена или эпоха устарела"];
  };
  const fence = (managed = lifecycle.managed) => {
    stopping = true;
    clearTimeout(processingTimer);
    if (managed) supersedeTransfer();
    lifecycle = { managed, paused: managed, epoch: randomUUID(), attached: null };
    atomicWrite(lifecycleFile, JSON.stringify(lifecycle));
    monitor = null; lastActivity = 0;
    for (const w of waiters.splice(0)) { clearTimeout(w.timer); send(w.res, 409, { error: "Обработка карты остановлена" }); }
    save();
  };
  // A pre-journal map that already finished keeps later actions paused until explicit continuation.
  if (!Array.isArray(S.actions) && S.finished && !S.finishPending) S.actionPaused = true;
  initializeActions(S);
  // A map saved mid-finish by a pre-journal version has no finish action: actions admitted from now on are late.
  if (S.finishPending && !S.finishHold && !S.actions.some(a => a.route === "/api/finish" && ["queued", "running"].includes(a.status))) S.finishHold = S.actions.length + 1;
  for (const task of S.actionTasks || []) if (task.status === "running") task.status = "interrupted";
  let persistedNodes = structuredClone(S.nodes);
  let transaction = false;
  S.contextStats ||= { recent: [], totals: {} };
  for (const entry of S.contextStats.recent) {
    if (entry.usageDeltaStatus === "open") { entry.usageDeltaStatus = "interrupted"; entry.closedAt = Date.now(); }
    else entry.usageDeltaStatus ||= "unknown";
  }
  S.notes = clean(S.notes, 3000);
  S.locale = has("lang") || has("locale") ? requestedLocale() : locale(S.locale, true);
  const t = text => translate(S.locale, text);
  const knowledgeError = error => {
    const message = clean(error?.message || error, 1000), separator = message.indexOf(": ");
    return separator < 0 ? t(message) : t(message.slice(0, separator)) + message.slice(separator);
  };
  S.specOwner ||= randomUUID();
  S.specFile ||= `docs/vgril/specs/grill-${NAME || "legacy"}.md`;
  S.knowledgeSession ||= randomUUID();
  const memory = knowledge(process.cwd(), BASE, DIR);
  try { memory.index(); } catch (e) { S.knowledgeResult = { status: "error", error: knowledgeError(e) }; }
  S.queue = Array.isArray(S.queue) ? S.queue : [];
  let actionsEnabled = !S.queue.length && !S.actions.some(a => ["queued", "running"].includes(a.status));
  S.reserve ??= null;
  if (S.reevaluation) S.reevaluation = { causes: S.reevaluation.causes, ids: [...S.reevaluation.ids, ...(S.reevaluation.remaining || [])] };
  S.questionRequests ||= [];
  for (const job of S.questionRequests) {
    job.stage = "queued"; delete job.token;
    if (!S.queue.some(e => e.type === "question" && e.id === job.id)) S.queue.push({ type: "question", id: job.id });
  }
  // answers and discussion messages that were being processed when the server stopped go back to the queue
  for (const n of S.nodes) {
    for (const m of n.chat || []) if (!m.id) { m.id = randomUUID(); if (m.from === "claude") m.readAt = Date.now(); }
    if (n.followup && n.followup.stage !== "blocked" || n.kind === "q" && !n.obsolete && problemGrade(n.status) && !n.gapCoverage && !n.followup) n.followup = { stage: "queued", causes: n.followup?.causes };
    if (n.analysis) {
      n.analysis = { stage: "queued", reason: n.analysis.reason, causes: n.analysis.causes };
      if (!S.queue.some(e => e.type === "idea" && e.id === n.id)) S.queue.push({ type: "idea", id: n.id });
    }
    if (n.pending) {
      n.pending.stage = "queued";
      if (!S.queue.some(e => e.type === "answer" && e.id === n.id)) S.queue.push({ type: "answer", id: n.id });
    }
    if (n.discuss) {
      n.discuss = "queued";
      if (!S.queue.some(e => e.type === "discuss" && e.id === n.id)) S.queue.push({ type: "discuss", id: n.id });
    }
  }
  let waiters = [];
  let lastActivity = 0;
  // Delivery identity is process-local: recovery queues work, but does not execute it.
  let currentWork = null;
  const transferring = () => S.sessionTransfer && S.sessionTransfer.phase !== "attached";
  const transferStatus = () => S.sessionTransfer ? { ...S.sessionTransfer, ...(S.sessionTransfer.error ? { error: t(S.sessionTransfer.error) } : {}) } : null;
  // A monitor is a process-local, one-event subscription, never a second waiter.
  let monitor = null;
  let applying = false;
  let activeStats = null;
  const queueLength = () => executableActions(S).length + S.queue.length + (S.knowledgeJob && !S.queue.some(e => e.type === "knowledge") ? 1 : 0) + (S.reevaluation ? 1 : 0) + (S.specJob?.reviewIds?.length ? 1 : 0);
  const sessionHint = () => latestUsage?.last_input_tokens > settings.session.rolloverTokens ? "rollover" : null;
  function closeStats() {
    if (!activeStats) return;
    const entry = activeStats, total = S.contextStats.totals[entry.type];
    finishUsage(entry, latestUsage, usageReader.identity());
    if (entry.usage) {
      total.usage ||= Object.fromEntries(usageFields.map(k => [k, 0]));
      for (const k of usageFields) total.usage[k] += entry.usage[k];
    }
    delete entry.usageSession;
    activeStats = null; save();
  }
  function rearmMonitor(finish = false) {
    closeStats();
    if (finish && (S.actionPaused || queueLength() === 0)) { monitor = null; return { phase: "stopped", drained: true }; }
    if (workIsCurrent()) return monitorStatus();
    currentWork = null;
    monitor = { phase: "armed", owner: monitor.owner, delivery: null, event: null };
    return monitorStatus();
  }
  const monitorStatus = () => monitor ? monitor.completed ? { phase: "ready", delivery: null, error: null } : { phase: monitor.phase, delivery: monitor.delivery, error: monitor.error || null } : { phase: "off", delivery: null, error: null };
  function workIsCurrent() {
    if (!currentWork) return false;
    const { type, id, token, capturedForSpec } = currentWork;
    const n = S.nodes.find(n => n.id === id);
    if (type === "more") return S.morePending;
    if (type === "finish") return S.finishPending && S.finishToken === token && S.finishRevision === mapRevision() && rereadReady() && !S.rereadJob && !S.knowledgeJob;
    if (type === "discuss") return n?.discuss === "thinking" && n.discussToken === token;
    const job = type === "followup" ? (capturedForSpec ? S.specJob?.gradingNodes : S.nodes)?.find(n => n.id === id)?.followup : type === "answer" ? n?.pending : type === "preview" ? n?.job
      : type === "idea" ? capturedForSpec ? S.specJob?.ideaWork : n?.analysis
      : type === "reevaluate" ? capturedForSpec ? S.specJob?.reviewWork : S.reevaluation
      : type === "question" ? S.questionRequests.find(j => j.id === id)
      : type === "reread" ? S.rereadJob : type === "spec" ? S.specJob : type === "knowledge" ? S.knowledgeJob : null;
    return !!job && job.token === token && (type === "reevaluate" || job.stage === "thinking");
  }

  const syncFollowups = () => {
    for (const nodes of [S.nodes, S.specJob?.gradingNodes || []]) for (const n of nodes) {
      if (n.obsolete) delete n.followup;
      else if (problemGrade(n.status) && n.gapCoverage?.gaps.some(g => g.questionIds.some(id => !nodes.some(q => q.id === id && !q.obsolete)))) { delete n.gapCoverage; n.followup = { stage: "queued", causes: [schedulingCause("followup", "clarification-invalidated", [n.id])] }; }
    }
    for (const n of S.nodes) if (n.followup?.stage === "queued" && ![...(S.reevaluation?.ids || []), ...(S.reevaluation?.remaining || [])].includes(n.id) && !S.queue.some(e => e.type === "followup" && e.id === n.id)) S.queue.push({ type: "followup", id: n.id });
    S.queue = S.queue.filter(e => e.type !== "followup" || S.nodes.some(n => n.id === e.id && n.followup?.stage === "queued"));
  };
  const save = () => {
    syncFollowups();
    if (currentWork && !workIsCurrent()) {
      currentWork = null;
      // Some mutations only save (chat reset, deletion, previews). Recover after
      // their complete transaction, not recursively from the middle of apply.
      if (monitor) queueMicrotask(pump);
    }
    if (transaction) return;
    archiveChanges(S, persistedNodes);
    S.version++; const t = STATE + ".tmp"; fs.writeFileSync(t, JSON.stringify(S, null, 2)); fs.renameSync(t, STATE); persistedNodes = structuredClone(S.nodes);
    try { preview.cleanup(); } catch (error) { S.cleanupError = clean(error.message || error, 1000); }
    pruneImages();
    if (board) {
      const counts = countQ(S.nodes);
      try { updateObservation(board.id, { title: S.title, finished: !!S.finished, counts: { closed: counts.ok, open: counts.open + counts.weak + counts.gap + counts.verify }, checkedAt: Date.now(), server: stopping ? "stopped" : "running" }); registryError = null; }
      catch (error) { registryError = error.message; }
    }
  };
  const preview = previews(DIR, () => S, save, enqueue, t);
  const writeSession = () => atomicWrite(path.join(DIR, "session.md"), `<!-- Generated by grill.mjs. Do not edit: changes are overwritten. -->
# ${S.title || t("Проект")}
Language: ${S.locale.language}
## Brief
${S.brief}
## Architecture
${S.arch}
## Agent notes
${S.notes || "—"}
`);
  // Files no chat references (reset chats, deleted branches, interrupted writes) are removed; a frozen spec context still counts.
  const pruneImages = () => {
    if (transaction) return;
    const used = new Set([...[...S.nodes, ...S.archive.flatMap(a => a.node ? [a.node] : a.nodes || []), ...(S.specJob?.gradingNodes || [])].flatMap(n => (n.chat || []).flatMap(m => m.images || [])), ...S.archive.flatMap(a => a.input?.images || [])]);
    let files; try { files = fs.readdirSync(IMAGES); } catch { return; }
    for (const f of files) if (IMG_RE.test(f) && !used.has(f) || /\.(png|jpg|gif|webp)\.[^.]+\.tmp$/.test(f)) try { fs.unlinkSync(path.join(IMAGES, f)); } catch {}
  };
  const recoverSpec = () => {
    if (!S.specJob) return;
    if (S.specJob.stage !== "refresh") S.specJob.stage = "queued";
    S.specJob.token = null; delete S.specJob.ideaWork; delete S.specJob.reviewWork;
    for (const n of S.specJob.gradingNodes || []) if (n.followup || n.kind === "q" && !n.obsolete && problemGrade(n.status) && !n.gapCoverage) n.followup = { stage: "queued", causes: n.followup?.causes || S.specJob.followupCauses?.[n.id] };
    S.specJob.ideaWaiting ||= [];
    if (!S.queue.some(e => e.type === "spec")) S.queue.unshift({ type: "spec" });
  };
  recoverSpec();
  const cancelStoppedReread = () => {
    if (!(S.finished || S.finishPending) || !S.rereadJob || S.rereadJob.manual) return false;
    S.rereadJob = null;
    S.queue = S.queue.filter(e => e.type !== "reread");
    return true;
  };
  const recoverReread = () => {
    cancelStoppedReread();
    if (!S.rereadJob) return;
    S.rereadJob.stage = "queued"; delete S.rereadJob.token; delete S.rereadJob.revision;
    if (!S.queue.some(e => e.type === "reread")) S.queue.push({ type: "reread" });
  };
  recoverReread();
  function recoverKnowledge() {
    if (S.morePending && !S.queue.some(e => e.type === "more")) S.queue.push({ type: "more" });
    if (S.knowledgeJob) S.knowledgeJob.operation ||= randomUUID();
    if (S.knowledgeJob?.stage === "thinking") { S.knowledgeJob.stage = "queued"; delete S.knowledgeJob.token; }
    if (S.knowledgeJob?.stage === "queued" && !S.queue.some(e => e.type === "knowledge")) S.queue.push({ type: "knowledge" });
    if (S.finishPending && !S.queue.some(e => e.type === "finish")) S.queue.push({ type: "finish" });
    delete S.finishToken;
  }
  recoverKnowledge();
  save();
  writeSession();
  pruneImages();
  const get = id => S.nodes.find(n => n.id === id);
  const kids = id => S.nodes.filter(n => n.parentId === id);
  const desc = id => kids(id).flatMap(k => [k.id, ...desc(k.id)]);
  const depth = n => { let d = 0; while (n && n.parentId) { d++; n = get(n.parentId); } return d; };
  const anc = n => { const a = []; let p = get(n.parentId); while (p && p.kind !== "root") { a.unshift(p); p = get(p.parentId); } return a; };
  const rootOf = n => { let p = n; while (p.parentId && p.parentId !== "root") p = get(p.parentId); return p; };
  const qs = () => S.nodes.filter(n => n.kind === "q");
  const specNode = n => {
    const { topics, relates, decision, chatDigest, semanticsStale, ...evidence } = n;
    n = evidence;
    if (n.kind === "preview") { const snap = n.snapshot ? n : preview.snapshot(n); return { ...snap, link: snap.snapshot ? `http://127.0.0.1:${port}/#preview=${snap.snapshot}` : null }; }
    const { chat, discuss, discussToken, discussRevision, discussMapRevision, discussDraft, options, pending, analysis, followup, ...rest } = n;
    return { ...rest, ...(n.kind === "idea" ? { chat: chat || [] } : {}), ...(pending ? { answer: null, verdict: null, status: "open", awaiting: true } : {}) };
  };
  const specLocked = id => S.specJob?.waiting.includes(id);
  const subtree = (nodes, id) => {
    const ids = new Set([id]);
    for (let size = -1; size !== ids.size;) { size = ids.size; for (const n of nodes) if (ids.has(n.parentId)) ids.add(n.id); }
    return nodes.filter(n => ids.has(n.id));
  };
  // Processing stages and delivery credentials do not change a question's meaning.
  const contextNode = evidenceNode;
  const deliveryNode = (node, history = true) => compactNode(node, history, IMAGES);
  const focusedContext = (nodes, id, text, options = {}) => {
    const context = contextProjection(nodes, id, text, { ...options, imageDirectory: IMAGES });
    boundBranch([...context.focus, ...context.related]);
    return context;
  };
  const branchRevision = id => createHash("sha256").update(JSON.stringify([
    subtree(S.nodes, id).map(contextNode), anc(get(id)).map(contextNode),
    S.questionRequests.filter(j => subtree(S.nodes, id).some(n => n.id === j.parentId)).map(j => [j.id, j.parentId, j.q])
  ])).digest("hex");
  const boundBranch = nodes => {
    if (nodes.length > 500 || JSON.stringify(nodes).length > 600000) throw [400, "Ветка слишком большая для обработки", "context-limit"];
  };
  function writeSpec(markdown) {
    // Only fixed project-local paths; never follow links into another directory/file.
    let dir = process.cwd();
    for (const part of S.specFile.split("/").slice(0, -1)) {
      dir = path.join(dir, part);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir);
      const stat = fs.lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Путь спеки должен содержать обычные каталоги");
    }
    const file = path.join(dir, path.basename(S.specFile));
    const marker = `<!-- grill-owner: ${S.specOwner} -->`;
    const checkOwner = () => {
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || fs.readFileSync(file, "utf8").split(/\r?\n/, 1)[0] !== marker) throw new Error("Файл спеки принадлежит другому документу");
      } catch (e) { if (e.code !== "ENOENT") throw e; }
    };
    checkOwner();
    const tmp = file + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(tmp, marker + "\n\n> " + t("Создано из карты грилинга. Обновление полностью заменяет файл, включая ручные правки.") + "\n\n" + markdown + "\n", { flag: "wx" });
      checkOwner();
      fs.renameSync(tmp, file);
    } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  }
  const isListening = () => monitor?.phase === "armed" || waiters.some(w => !w.res.destroyed) || Date.now() - lastActivity < 180000;
  // A running rebuild always locks answers. A requested one locks them only while an agent can reach it, and an automatic one never does, so edits in a row join a single run.
  const rereadLocked = () => !!S.rereadJob && (S.rereadJob.stage === "thinking" || !!S.rereadJob.manual && isListening());
  const rereadThinking = () => S.rereadJob?.stage === "thinking";
  // The rebuild reads a settled map: submitted work goes first and a running specification finishes.
  const rereadReady = () => !S.specJob && !S.reevaluation && !S.questionRequests.length && !S.nodes.some(n => n.pending || n.discuss || n.analysis || n.job || n.followup?.stage === "queued" || n.followup?.stage === "thinking");
  const mapRevision = () => createHash("sha256").update(JSON.stringify([S.brief, S.arch, S.nodes.map(contextNode), S.questionRequests.map(j => j.id)])).digest("hex");
  function schedulingCause(kind, reason, nodeIds = []) {
    return { kind, reason, nodeIds, actionIds: activeActions(S).map(a => a.id), ...(currentWork ? { deliveryTraceId: (S.actionTasks || []).find(t => t.id === currentWork.token)?.deliveryTraceId } : {}) };
  }
  const traceJob = (work, state = S) => {
    const node = (work?.capturedForSpec ? state.specJob?.gradingNodes : state.nodes)?.find(n => n.id === work?.id);
    return work?.type === "reevaluate" ? (work.capturedForSpec ? state.specJob?.reviewWork : state.reevaluation) : work?.type === "reread" ? state.rereadJob : work?.type === "knowledge" ? state.knowledgeJob : work?.type === "idea" ? (work.capturedForSpec ? state.specJob?.ideaWork : node?.analysis) : work?.type === "followup" ? node?.followup : null;
  };
  const addCause = (job, cause) => { job.causes ||= []; if (!job.causes.some(c => JSON.stringify(c) === JSON.stringify(cause))) job.causes.push(cause); };
  function requestKnowledge(reason) {
    if (!S.knowledgeJob) S.knowledgeJob = { stage: "queued", operation: randomUUID(), reason, requestedAt: Date.now() };
    addCause(S.knowledgeJob, schedulingCause("knowledge", reason));
    if (reason === "finish") S.knowledgeJob.reason = reason;
    if (S.knowledgeJob.stage === "queued" && !S.queue.some(e => e.type === "knowledge")) S.queue.push({ type: "knowledge" });
  }
  function knowledgeContext() {
    try {
      const index = memory.index();
      return { ...memory.indexPaths(), revision: index.revision, documents: index.documents.length, maps: index.maps.length, warnings: index.warnings };
    } catch (e) { return { error: e.message }; }
  }
  function knowledgeBasis(index, author, writes = []) {
    const versions = new Map(index.documents.map(d => [d.path, d.version]));
    for (const file of writes) versions.set(file.path, digest(file.text));
    return digest(JSON.stringify([S.knowledgeSession, S.title, S.brief, S.arch, author, deliveryRevisions(false),
      index.selection, index.ignored, [...versions].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]));
  }
  function applyKnowledge(b) {
    const j = S.knowledgeJob;
    if (!j || j.stage !== "thinking" || b.token !== j.token) throw [409, "Результат устарел, получите событие через wait"];
    if (j.revision !== mapRevision()) { j.stage = "queued"; delete j.token; requestKnowledge(j.reason); save(); throw [409, "Карта изменилась, получите событие через wait"]; }
    const error = clean(b.error, 1000);
    if (error || b.questions?.length) {
      if (b.questions !== undefined && (!Array.isArray(b.questions) || b.questions.length > 3)) throw [400, "Не более трёх вопросов о знаниях"];
      const questions = (b.questions || []).map((o, i) => mkQ(o, "root", { prio: Math.max(0, ...qs().map(n => n.prio || 0)) + i + 1 })).filter(Boolean);
      if (b.questions?.length && questions.length !== b.questions.length) throw [400, "Некорректный вопрос о знаниях"];
      validateDuplicates(S.nodes, [...S.nodes, ...questions]);
      S.nodes.push(...questions);
      j.stage = "blocked"; delete j.token;
      S.knowledgeResult = { status: "error", error: error || t("Нужно уточнение знаний на карте"), questions: questions.map(n => n.id), at: Date.now() };
      save(); return { ok: false, error: S.knowledgeResult.error };
    }
    if (Array.isArray(b.files)) b = { ...b, files: b.files.map(file => {
      try { file = memory.edit(file, path.relative(process.cwd(), STATE).replaceAll("\\", "/"), S.knowledgeSession); } catch (e) { throw [400, e.message]; }
      if (typeof file?.text !== "string") throw [400, "Нужен текст документа знаний"];
      let record;
      try { record = memory.parse(file.text); } catch (e) { throw [400, e.message]; }
      const previous = memory.read(file.path), oldSources = previous.text ? memory.parse(previous.text).sources : [];
      let injected = false;
      for (const source of record.sources) {
        if (oldSources.some(old => JSON.stringify(old) === JSON.stringify(source))) continue;
        if (source.path !== path.relative(process.cwd(), STATE).replaceAll("\\", "/") || source.session !== S.knowledgeSession) continue;
        const node = j.nodes.find(n => n.id === source.card);
        if (!node || source.version !== digest(JSON.stringify(node))) throw [400, "Неизвестная версия источника карточки"];
        source.snapshot = JSON.stringify(node); injected = true;
      }
      return injected ? { ...file, text: file.text.replace(/^(<!-- vgril:1 -->\r?\n```json\r?\n)[\s\S]*?(\r?\n```\r?\n)/, (_, start, end) => start + JSON.stringify(record, null, 2) + end) } : { ...file };
    }) };
    try {
      if (!Array.isArray(b.files)) throw new Error("Нужен массив files, включая пустой после проверки");
      const index = memory.index();
      if (index.warnings.length || index.documentsRevision !== j.documentsRevision) throw new Error("Документы изменились или недоступны; перечитайте индекс и повторите сохранение");
      const validatedSources = [];
      for (const file of b.files) {
        const record = memory.parse(file.text);
        const previous = memory.read(file.path);
        const oldSources = previous.text ? memory.parse(previous.text).sources : [];
        for (const source of record.sources) {
          if (oldSources.some(old => JSON.stringify(old) === JSON.stringify(source))) continue;
          if (source.path === path.relative(process.cwd(), STATE).replaceAll("\\", "/") && source.session === S.knowledgeSession) {
            const node = j.nodes.find(n => n.id === source.card);
            if (!node || source.version !== digest(JSON.stringify(node)) || source.snapshot !== JSON.stringify(node)) throw new Error("Снимок карточки не соответствует доставленному источнику");
            validatedSources.push(JSON.stringify(source));
          }
        }
        if (!previous.text && record.type === "term" && record.sources.some(s => s.session === S.knowledgeSession) && !(record.author?.name?.trim() && record.author.name.length <= 200 && record.author.session === S.knowledgeSession && /^\d{4}-\d{2}-\d{2}/.test(record.author.date))) throw new Error("Нужно уточнить имя автора термина на карте");
      }
      const checkpoint = j.reason === "import" ? null : { basis: knowledgeBasis(index, j.author, b.files),
        versions: Object.fromEntries(j.nodes.map(n => [n.id, digest(JSON.stringify(n))])) };
      const result = memory.commit(b.files, validatedSources, j.documentsRevision, j.operation);
      S.knowledgeResult = { status: "saved", at: Date.now(), revision: j.revision, ...result };
      S.knowledgeCheckpoint = checkpoint;
      S.knowledgeSeen = Object.fromEntries(j.nodes.filter(n => n.answer).map(n => [n.id, digest(JSON.stringify(n))]));
      S.knowledgeJob = null; save(); return { ok: true, ...result };
    } catch (e) {
      j.stage = "blocked"; delete j.token;
      S.knowledgeResult = { status: "error", error: knowledgeError(e), at: Date.now() };
      save(); return { ok: false, error: S.knowledgeResult.error };
    }
  }
  const requestReread = (manual, edit) => {
    if (!manual && (S.finished || S.finishPending)) return;
    if (S.rereadJob) {
      addCause(S.rereadJob, schedulingCause("reread", manual ? "manual" : "answer-edit", edit ? [edit] : []));
      if (manual) S.rereadJob.manual = true;
      if (edit && !S.rereadJob.edits.includes(edit)) S.rereadJob.edits.push(edit);
      save(); return;
    }
    S.rereadResult = null;
    // edits: answer edits not yet graded. A withdrawn edit changed nothing, so it must not cost a run.
    S.rereadJob = { stage: "queued", manual: !!manual, edits: edit ? [edit] : [], settled: false, requestedAt: Date.now() };
    addCause(S.rereadJob, schedulingCause("reread", manual ? "manual" : "answer-edit", edit ? [edit] : []));
    if (manual) for (const cause of S.deferredReview?.causes || []) if (cause.kind === "reread") addCause(S.rereadJob, cause);
    enqueue({ type: "reread" });
  };
  const dropEdit = id => {
    const job = S.rereadJob;
    if (!job?.edits.includes(id)) return;
    job.edits = job.edits.filter(x => x !== id);
    if (!job.manual && !job.settled && !job.edits.length && job.stage === "queued") { S.rereadJob = null; S.queue = S.queue.filter(e => e.type !== "reread"); }
  };
  const maxPrio = () => Math.max(0, ...kids("root").map(n => n.prio || 0));
  const mkQ = (o, parentId, extra) => {
    const q = clean(o && o.q, 220); if (!q) return null;
    const options = (Array.isArray(o.options) ? o.options : []).map(x => clean(x, 120)).filter(Boolean).slice(0, 4);
    let recommendation = null;
    if (o.recommendation != null) {
      const option = clean(o.recommendation.option, 120), reason = clean(o.recommendation.reason, 260);
      if (!options.includes(option) || !reason) throw [400, "Рекомендация должна ссылаться на вариант и содержать объяснение"];
      recommendation = { option, reason };
    }
    const id = uid();
    return { id, parentId, kind: "q", status: "open", q, why: clean(o.why, 260), area: clean(o.area, 30),
      options, recommendation, ...(o.allowSimilar !== undefined ? { _allowSimilar: structuredClone(o.allowSimilar) } : {}), ...(extra || {}) };
  };

  const reserveList = (value, nodes) => {
    if (!Array.isArray(value) || value.length > 100) throw [400, "Резерв должен содержать не больше 100 кандидатов"];
    const ids = new Set(), texts = new Set(nodes.filter(n => n.kind === "q" && !n.obsolete).map(n => n.q.toLocaleLowerCase()));
    return value.map(o => {
      const id = clean(o?.id, 81), parentId = clean(o?.parentId || "root", 80), q = mkQ(o, parentId);
      if (!/^[a-zA-Z0-9-]{1,80}$/.test(id) || ids.has(id) || !q || texts.has(q.q.toLocaleLowerCase()) || !nodes.some(n => n.id === parentId && ["root", "q", "idea"].includes(n.kind) && !n.obsolete)) throw [400, "Некорректный или повторный кандидат резерва"];
      ids.add(id); texts.add(q.q.toLocaleLowerCase());
      const { kind, status, ...candidate } = q; return { ...candidate, id };
    });
  };
  const coverage = () => {
    const shown = qs().filter(n => !n.obsolete).length, reserve = S.reserve === null ? null : S.reserve.length;
    return { shown, reserve, percent: reserve === null || !shown || S.reserveRevision !== mapRevision() ? null : Math.round(100 * shown / (shown + reserve)), stale: reserve !== null && S.reserveRevision !== mapRevision() };
  };
  const recordVerdict = (n, status, verdict) => {
    const history = n.verdictHistory || (n.verdict ? [{ status: n.status, verdict: n.verdict, at: n.reviewedAt || 0 }] : []);
    if (history.length >= 1000) throw [400, "История вердиктов достигла предела 1000"];
    n.verdictHistory = [...history, { status, verdict, at: Date.now() }];
    if (n.kind === "q" && (problemGrade(status) || problemGrade(n.status) || n.followup)) { n.followup = { stage: "queued", causes: [schedulingCause("followup", "grade-needs-coverage", [n.id])] }; delete n.gapCoverage; }
    n.status = status; n.verdict = verdict;
  };
  const cover = (nodes, id, input) => coverageResult(nodes, id, input, { mkQ, clean });
  const validateCoverageTree = (before, nodes) => {
    validateDuplicates(before, nodes);
    const roots = new Set();
    for (const n of nodes) {
      const old = before.find(x => x.id === n.id);
      if (old && JSON.stringify(old.supplements || []) === JSON.stringify(n.supplements || []) && JSON.stringify(old.gapCoverage) === JSON.stringify(n.gapCoverage)) continue;
      let root = n; while (root.parentId && root.parentId !== "root") root = nodes.find(x => x.id === root.parentId);
      if (root.kind !== "root") roots.add(root.id);
    }
    for (const id of roots) boundBranch(subtree(nodes, id));
  };
  const ancestorIds = (nodes, id) => {
    const ids = []; let n = nodes.find(n => n.id === id);
    while ((n = nodes.find(x => x.id === n?.parentId))) if (n.kind === "q" && n.answer && !n.obsolete) ids.push(n.id);
    return ids;
  };
  const inlineAncestors = (nodes, id, b, allowed = ancestorIds(nodes, id)) => {
    if (b.reviewAncestors !== undefined && typeof b.reviewAncestors !== "boolean") throw [400, "reviewAncestors должен быть boolean"];
    if (b.ancestors === undefined) return false;
    if (b.reviewAncestors === true || !Array.isArray(b.ancestors) || b.ancestors.length > allowed.length) throw [400, "Некорректные оценки родителей"];
    const seen = new Set();
    for (const a of b.ancestors) {
      if (!allowed.includes(a?.id) || seen.has(a.id) || !["ok", "weak", "gap", "verify"].includes(a.status) || typeof a.verdict !== "string" || !a.verdict.trim() || a.verdict.trim().length > 400) throw [400, "Некорректная оценка родителя"];
      seen.add(a.id); recordVerdict(nodes.find(n => n.id === a.id), a.status, clean(a.verdict, 400));
      cover(nodes, a.id, a.coverage);
    }
    return true;
  };
  // These marks survive restarts but never keep an ordinary answer action running.
  function deferCheck(kind, ids, changed) {
    const pending = S.deferredReview ||= { ids: [], causes: [] };
    if (kind === "reread") pending.reread = true;
    else pending.ids = [...new Set([...pending.ids, ...ids])];
    addCause(pending, schedulingCause(kind, kind === "reread" ? "answer-edit" : "descendant-change", changed));
  }
  const queueReview = (nodes, id, captured = false) => {
    const ids = ancestorIds(nodes, id); if (!ids.length) return;
    if (!captured && settings.session.deferReview) return deferCheck("reevaluate", ids, [id]);
    const causes = captured ? S.specJob.reviewCauses : S.reevaluation?.causes;
    if (captured) S.specJob.reviewIds = [...new Set([...(S.specJob.reviewIds || []), ...ids])];
    else S.reevaluation = { causes, ids: [...new Set([...(S.reevaluation?.ids || []), ...(S.reevaluation?.remaining || []), ...ids])] };
    const holder = { causes }; addCause(holder, schedulingCause("reevaluate", "descendant-change", [id]));
    if (captured) S.specJob.reviewCauses = holder.causes; else S.reevaluation.causes = holder.causes;
  };
  function reviewPayload(captured = false) {
    const nodes = captured ? S.specJob.gradingNodes : S.nodes;
    const ids = (captured ? S.specJob.reviewIds : [...S.reevaluation.ids, ...(S.reevaluation.remaining || [])]).filter(id => nodes.some(n => n.id === id && n.kind === "q" && n.answer && !n.obsolete));
    ids.sort((a, b) => ancestorIds(nodes, b).length - ancestorIds(nodes, a).length);
    // Deliver complete affected branches in independent batches; unrelated map size is immaterial.
    const highest = ids.filter(id => !ancestorIds(nodes, id).some(parent => ids.includes(parent)));
    const branch = highest.length ? subtree(nodes, highest[0]) : [];
    let batch = ids.filter(id => branch.some(n => n.id === id));
    let context = reviewContext(nodes, batch, IMAGES);
    // Share one evidence read and one validated response within the same live action.
    // A large next branch must never block the first one or force a partial branch.
    if (!captured && activeActions(S).length === 1) {
      for (const root of highest.slice(1, 4)) {
        const next = new Set(subtree(nodes, root).map(n => n.id));
        const combined = ids.filter(id => batch.includes(id) || next.has(id));
        if (combined.length > 12) break;
        const proposed = reviewContext(nodes, combined, IMAGES);
        if (proposed.nodes.length > 500 || JSON.stringify(proposed).length > 60000) break;
        batch = combined;
        context = proposed;
      }
    }
    try {
      boundBranch(context.nodes);
      if (JSON.stringify(context.nodes).length > 600000) throw [400, "Ветка слишком большая для обработки", "context-limit"];
    } catch (error) {
      if (error[2] !== "context-limit") throw error;
      if (captured) {
        S.specError = t(error[1]); S.specJob = null; S.queue = S.queue.filter(e => e.type !== "spec");
      } else {
        S.reevaluationError = { ids: batch, error: t(error[1]), at: Date.now() };
        const remaining = ids.filter(id => !batch.includes(id));
        S.reevaluation = remaining.length ? { causes: S.reevaluation.causes, ids: remaining } : null;
      }
      save(); throw error;
    }
    const job = { causes: captured ? S.specJob.reviewCauses : S.reevaluation.causes, ids: batch, remaining: ids.filter(id => !batch.includes(id)), token: randomUUID(), revision: mapRevision() };
    if (captured) S.specJob.reviewWork = job; else S.reevaluation = job;
    return { type: "reevaluate", token: job.token, capturedForSpec: captured, ids: job.ids, nodes: context.nodes, index: context.index, ...(captured ? { readToken: job.token } : {}), title: captured ? S.specJob.title : S.title, brief: captured ? S.specJob.brief : S.brief, arch: captured ? S.specJob.arch : S.arch };
  }
  function applyReview(b) {
    const captured = b.capturedForSpec === true, job = captured ? S.specJob?.reviewWork : S.reevaluation;
    if (!job?.token || job.token !== b.token) throw [409, "Результат устарел, получите событие через wait"];
    if (!captured && job.revision !== mapRevision()) { S.reevaluation = { causes: job.causes, ids: [...job.ids, ...(job.remaining || [])] }; save(); throw [409, "Карта изменилась, получите событие через wait"]; }
    if (!Array.isArray(b.assessments) || b.assessments.length !== job.ids.length) throw [400, "Нужна оценка каждого родителя"];
    const nodes = structuredClone(captured ? S.specJob.gradingNodes : S.nodes), seen = new Set();
    for (const a of b.assessments) {
      if (!job.ids.includes(a?.id) || seen.has(a.id) || !["ok", "weak", "gap", "verify"].includes(a.status) || !clean(a.verdict, 400)) throw [400, "Некорректная оценка родителя"];
      seen.add(a.id); recordVerdict(nodes.find(n => n.id === a.id), a.status, clean(a.verdict, 400));
      cover(nodes, a.id, a.coverage);
    }
    validateCoverageTree(captured ? S.specJob.gradingNodes : S.nodes, nodes);
    if (!captured && S.reevaluationError) {
      S.reevaluationError.ids = S.reevaluationError.ids.filter(id => !seen.has(id));
      if (!S.reevaluationError.ids.length) S.reevaluationError = null;
    }
    if (!captured && S.deferredReview) {
      const pending = S.deferredReview;
      pending.ids = pending.ids.filter(id => !seen.has(id));
      if (!pending.ids.length && !pending.reread) delete S.deferredReview;
    }
    if (captured) { S.specJob.gradingNodes = nodes; S.specJob.nodes = nodes.map(specNode); S.specJob.reviewIds = job.remaining; delete S.specJob.reviewWork; }
    else { S.nodes = preview.branchCopies(nodes); S.reevaluation = job.remaining.length ? { causes: job.causes, ids: job.remaining } : null; }
    save(); return { ok: true };
  }
  function followupPayload(id, captured = false) {
    const nodes = captured ? S.specJob.gradingNodes : S.nodes, n = nodes.find(n => n.id === id);
    if (!n?.followup || n.obsolete) return null;
    const context = focusedContext(nodes, id, n.verdict, { index: true });
    n.followup = { causes: n.followup.causes, stage: "thinking", token: randomUUID(), revision: mapRevision() };
    return { type: "followup", id, token: n.followup.token, capturedForSpec: captured, context,
      ...(captured ? { readToken: n.followup.token } : {}), title: captured ? S.specJob.title : S.title, brief: captured ? S.specJob.brief : S.brief, arch: captured ? S.specJob.arch : S.arch };
  }
  function applyFollowup(b) {
    const captured = b.capturedForSpec === true, original = captured ? S.specJob?.gradingNodes : S.nodes;
    const n = original?.find(n => n.id === b.id), job = n?.followup;
    if (!job || job.stage !== "thinking" || b.token !== job.token) throw [409, "Результат устарел, получите событие через wait"];
    if (!captured && job.revision !== mapRevision()) { n.followup = { stage: "queued", causes: n.followup?.causes }; save(); throw [409, "Карта изменилась, получите событие через wait"]; }
    if (b.coverage === undefined || !["ok", "weak", "gap", "verify"].includes(b.status) || !clean(b.verdict, 400)) throw [400, "Нужна проверка пробелов"];
    const nodes = structuredClone(original), target = nodes.find(n => n.id === b.id);
    recordVerdict(target, b.status, clean(b.verdict, 400)); cover(nodes, b.id, b.coverage);
    validateCoverageTree(original, nodes);
    if (captured) { S.specJob.gradingNodes = nodes; S.specJob.nodes = nodes.map(specNode); }
    else S.nodes = preview.branchCopies(nodes);
    queueReview(nodes, b.id, captured);
    if (captured) { const idea = ideaOf(nodes, b.id); if (idea && !S.specJob.ideaWaiting.includes(idea.id)) S.specJob.ideaWaiting.push(idea.id); }
    else queueIdea(ideaOf(nodes, b.id));
    save(); return { ok: true };
  }
  const ideaOf = (nodes, id) => {
    let n = nodes.find(x => x.id === id);
    while (n && n.kind !== "idea") n = nodes.find(x => x.id === n.parentId);
    return n;
  };
  const queueIdea = (n, reason = "answers") => {
    if (!n) return;
    n.analysisStarted = true;
    const causes = n.analysis?.causes;
    n.analysis = { causes, stage: "queued", reason: reason === "edit" || n.analysis?.reason === "edit" ? "edit" : reason };
    addCause(n.analysis, schedulingCause("idea", reason, [n.id]));
    if (!S.queue.some(e => e.type === "idea" && e.id === n.id)) S.queue.push({ type: "idea", id: n.id });
  };
  const settled = () => !S.questionRequests.length && !S.nodes.some(n => n.pending || n.discuss);
  const captureSpec = () => {
    const waiting = qs().filter(n => n.pending).map(n => n.id);
    const ideaWaiting = [...new Set([...S.nodes.filter(n => n.analysis).map(n => n.id), ...waiting.map(id => ideaOf(S.nodes, id)?.id).filter(Boolean)])];
    return { followupCauses: Object.fromEntries(S.nodes.filter(n => n.followup?.causes).map(n => [n.id, n.followup.causes])), reviewCauses: S.reevaluation?.causes, ideaCauses: Object.fromEntries(S.nodes.filter(n => n.analysis?.causes).map(n => [n.id, n.analysis.causes])), stage: "queued", token: null, requestedAt: Date.now(), title: S.title, brief: S.brief, arch: S.arch,
      reviewIds: [...new Set([...(S.reevaluation?.ids || []), ...(S.reevaluation?.remaining || []), ...waiting.flatMap(id => ancestorIds(S.nodes, id))])], nodes: S.nodes.map(specNode), gradingNodes: structuredClone(S.nodes.map(n => n.kind === "preview" ? specNode(n) : contextNode(n))), waiting, ideaWaiting, ideaReasons: Object.fromEntries(S.nodes.filter(n => n.analysis).map(n => [n.id, n.analysis.reason])) };
  };
  const specNodes = nodes => {
    const excluded = new Set(nodes.filter(n => n.kind === "idea" && n.status !== "ok").flatMap(n => subtree(nodes, n.id).map(x => x.id)));
    return nodes.filter(n => !excluded.has(n.id));
  };
  const ideaBusy = id => {
    const branch = subtree(S.nodes, id), ids = new Set(branch.map(n => n.id));
    return !!S.rereadJob || !!S.reevaluation || branch.some(n => n.pending || n.discuss || n.analysis) || S.questionRequests.some(j => ids.has(j.parentId)) || !!S.specJob?.nodes.some(n => ids.has(n.id));
  };
  // Idea revisions use the entire map: evidence in another branch can invalidate the conclusion.
  function ideaPayload(id, captured = false) {
    const nodes = captured ? S.specJob.gradingNodes : S.nodes, n = nodes.find(x => x.id === id);
    if (!n || !captured && !n.analysis) return null;
    const context = focusedContext(nodes, id, n.text, { index: true, ancestors: false });
    const job = { causes: captured ? S.specJob.ideaCauses?.[id] : n.analysis.causes, id, stage: "thinking", token: randomUUID(), revision: mapRevision(), reason: captured ? S.specJob.ideaReasons?.[id] || "snapshot" : n.analysis.reason };
    if (captured) S.specJob.ideaWork = job; else n.analysis = job;
    return { type: "idea", id, token: job.token, capturedForSpec: captured, reason: job.reason, title: captured ? S.specJob.title : S.title,
      brief: captured ? S.specJob.brief : S.brief, arch: captured ? S.specJob.arch : S.arch,
      context: { ...context, ...(captured ? { readToken: job.token } : {}) } };
  }
  function applyIdea(b) {
    const captured = b.capturedForSpec === true, n = get(b.id), job = captured ? S.specJob?.ideaWork : n?.analysis;
    if (!job || job.stage !== "thinking" || job.token !== b.token || job.id !== b.id) throw [409, "Результат устарел, получите событие через wait"];
    if (!captured && job.revision !== mapRevision()) {
      queueIdea(n, job.reason); save(); throw [409, "Карта изменилась, получите событие через wait"];
    }
    const source = captured ? S.specJob.gradingNodes : S.nodes, next = structuredClone(source), idea = next.find(x => x.id === b.id);
    const verdict = clean(b.verdict, 400);
    if (!ORDER.includes(b.status) || !verdict) throw [400, "Нужны статус идеи и объяснение"];
    const branch = subtree(next, idea.id).filter(x => x.kind === "q"), ids = new Set(branch.map(x => x.id));
    if (b.audit !== undefined && (!Array.isArray(b.audit) || b.audit.length !== branch.length) || job.reason === "edit" && !Array.isArray(b.audit)) throw [400, "Нужна проверка каждой карточки"];
    const audited = new Set(), drop = new Set();
    for (const a of b.audit || []) {
      const q = next.find(x => x.id === a?.id), reason = clean(a?.reason, 400);
      if (!ids.has(a?.id) || audited.has(a.id) || !reason || !["keep", "obsolete", "restore", "remove"].includes(a.action)) throw [400, "Некорректная проверка карточки"];
      audited.add(a.id);
      if (a.action !== "keep" && q.conflictOf?.length) throw [400, "Расхождение решает только ответ пользователя"];
      if (a.action === "remove") {
        if (q.answer || q.chat?.length || q.mergedFrom?.length) throw [400, "Убрать можно только вопрос без ответа и обсуждения"];
        drop.add(q.id);
      }
      if (a.action === "obsolete") q.obsolete = { reason, sources: [{ id: idea.id, q: idea.text }] };
      if (a.action === "restore") { if (!q.obsolete) throw [400, "Карточка не устарела"]; delete q.obsolete; }
    }
    if (b.children !== undefined && (!Array.isArray(b.children) || b.children.length > 4)) throw [400, "Некорректные вопросы идеи"];
    const children = (b.children || []).map(o => {
      const q = mkQ({ ...o, area: o?.area || "" }, idea.id);
      if (!q || q.options.length < 2) throw [400, "Новому вопросу нужны текст и не менее двух вариантов"];
      return q;
    });
    const result = next.filter(x => !drop.has(x.id)); result.push(...children);
    preview.reconcile(source, result);
    if (result.some(x => drop.has(x.parentId))) throw [400, "Родитель не найден или обнаружен цикл"];
    if (b.status === "ok" && subtree(result, idea.id).some(x => x.kind === "q" && !x.obsolete && (x.pending || ["open", "gap"].includes(x.status)))) throw [400, "Сначала разберите открытые вопросы и дыры"];
    recordVerdict(idea, b.status, verdict);
    Object.assign(idea, { analysis: null, reviewedAt: Date.now() });
    validateDuplicates(source, result);
    reconcileLinks(source, result);
    applySemantics(result, idea.id, b.semantics, clean);
    validateLinks(result);
    focusedContext(result, idea.id, idea.text, { index: true, ancestors: false });
    if (captured) {
      S.specJob.gradingNodes = result; S.specJob.nodes = result.map(specNode);
      S.specJob.ideaWaiting = S.specJob.ideaWaiting.filter(id => id !== idea.id); delete S.specJob.ideaWork;
      // Frozen conclusions never overwrite later live work; the live idea has its own delivery.
    } else S.nodes = preview.branchCopies(result);
    save(); pruneImages(); return { ok: true, added: children.length };
  }

  // Only adjacent first answers to independent open root leaves can share work.
  // Extra actions stay queued and cancellable until the original token commits.
  function answerOffer(id) {
    const running = activeActions(S), first = running[0];
    if (running.length !== 1 || first.route !== "/api/answer" || first.body.id !== id ||
        first.retryOf || first.resume || S.specJob || S.knowledgeJob || S.rereadJob ||
        S.reevaluation || S.finishPending || S.queue.length || S.questionRequests.length) return [];
    const eligible = n => n?.kind === "q" && n.status === "open" && n.parentId === "root" &&
      !n.answer && !n.obsolete && !n.chat?.length && !n.conflictOf?.length && !n.relates?.length &&
      !S.nodes.some(x => x.parentId === n.id || x.relates?.some(r => r.id === n.id) ||
        x.conflictOf?.includes(n.id) || x.gapCoverage?.gaps?.some(g => g.questionIds.includes(n.id)));
    if (!eligible(get(id)) || S.nodes.some(n => n.kind === "preview")) return [];
    const offers = [], seen = new Set([id]), waiting = executableActions(S);
    for (const a of waiting.slice(0, 4)) {
      const n = get(a.body.id);
      if (a.sequence !== first.sequence + offers.length + 1 || a.route !== "/api/answer" ||
          a.retryOf || a.resume || a.dependencies.length || seen.has(a.body.id) || !eligible(n) || n.pending ||
          S.processing.delaySeconds && a.sequence > (S.processingReleasedThrough || 0) ||
          actionGroup(S, a).length !== 1) break;
      const item = { actionId: a.id, id: n.id, question: n.q, answer: clean(a.body.answer, 3000), card: deliveryNode(n) };
      if (!item.answer || JSON.stringify(item).length > 8000) break;
      seen.add(n.id);
      offers.push(item);
    }
    return offers;
  }

  function payload(e) {
    if (e.type === "followup") return followupPayload(e.id);
    if (e.type === "knowledge") {
      const j = S.knowledgeJob; if (!j || j.stage !== "queued") return null;
      boundBranch(S.nodes);
      const index = memory.index();
      if (index.warnings.length) throw [400, index.warnings.join("; ").slice(0, 1000)];
      j.documentsRevision = index.documentsRevision;
      j.author = memory.author();
      j.stage = "thinking"; j.token = randomUUID(); j.revision = mapRevision(); j.nodes = structuredClone(S.nodes.map(contextNode));
      const sources = j.nodes.map(n => ({ card: n.id, version: digest(JSON.stringify(n)) }));
      let nodes = j.nodes.map(n => deliveryNode(n, false));
      let incremental = {};
      if (j.reason === "reread" && S.knowledgeResult?.status === "saved" && S.knowledgeCheckpoint?.basis === knowledgeBasis(index, j.author)) {
        const delta = knowledgeDelta(S.nodes, sources, S.knowledgeCheckpoint.versions);
        if (delta) {
          const subset = nodes.filter(n => delta.include.has(n.id));
          const hints = { changedIds: delta.changed, index: delta.index };
          if (JSON.stringify({ nodes: subset, ...hints }).length < JSON.stringify({ nodes }).length) {
            nodes = subset;
            incremental = hints;
          }
        }
      }
      return { type: "knowledge", token: j.token, reason: j.reason, title: S.title, brief: S.brief, arch: S.arch, session: S.knowledgeSession, author: j.author, date: new Date().toISOString(),
        sourcePath: path.relative(process.cwd(), STATE).replaceAll("\\", "/"), map: NAME, nodes, sources, ...incremental };
    }
    if (e.type === "preview") return preview.payload(e.id);
    if (e.type === "idea") return ideaPayload(e.id);
    if (e.type === "spec") {
      const j = S.specJob; if (!j) return null;
      j.stage = "thinking"; j.token = randomUUID();
      return { type: "spec", token: j.token, path: S.specFile, requestedAt: j.requestedAt, title: j.title, brief: j.brief, arch: j.arch, nodes: specNodes(j.nodes) };
    }
    if (e.type === "answer") {
      const n = get(e.id); if (!n || !n.pending) return null;
      boundBranch(subtree(S.nodes, n.id));
      n.pending.stage = "thinking"; n.pending.token = randomUUID(); n.pending.revision = branchRevision(n.id);
      n.pending.coverageRevision = mapRevision();
      n.pending.ancestorRevision = branchRevision(ancestorIds(S.nodes, n.id).at(-1) || n.id);
      const source = specLocked(n.id) ? S.specJob.gradingNodes || S.specJob.nodes : S.nodes;
      const branch = []; let parent = source.find(x => x.id === n.parentId);
      while (parent && parent.kind !== "root") { branch.unshift(parent); parent = source.find(x => x.id === parent.parentId); }
      const batch = answerOffer(n.id);
      const context = focusedContext(source, n.id, n.pending.answer, { titles: true });
      if (!specLocked(n.id)) {
        // Include only likely duplicate/evidence candidates. Keep title navigation
        // and omitted graph IDs intact, even when a complete card does not fit.
        const delivered = new Set([n.id, ...batch.map(b => b.id), ...context.focus.map(c => c.id), ...context.related.map(c => c.id)]);
        const query = [n.q, n.pending.answer, ...batch.flatMap(b => [b.question, b.answer])].join(" ");
        const matches = [];
        const { focus, questionTitles, ...navigation } = context;
        let remaining = 2150 - JSON.stringify(navigation).length;
        for (const { node } of ranking(source.filter(c => c.kind === "q"), query).filter(hit => !delivered.has(hit.node.id)).slice(0, 5)) {
          const card = deliveryNode(node), size = JSON.stringify(card).length;
          if (size <= remaining) { matches.push(card); remaining -= size; }
        }
        if (matches.length) context.matches = matches;
      }
      return { type: "answer", ...(batch.length ? { batch } : {}), id: n.id, token: n.pending.token, question: n.q, why: n.why, area: n.area, level: depth(n), priority: rootOf(n).prio,
        answer: n.pending.answer, previousAnswer: n.answer || null, previews: preview.savedContext(n.id, source),
        ancestorIds: ancestorIds(source, n.id),
        context: { ...context, ancestorIndex: indexText(source.filter(x => ancestorIds(source, n.id).includes(x.parentId) && !branchIds(source, n.id).has(x.id)), new Set(), false, false), ...(specLocked(n.id) ? { readToken: n.pending.token } : {}) }, capturedForSpec: !!specLocked(n.id),
        questionRequests: S.questionRequests.filter(j => subtree(S.nodes, n.id).some(x => x.id === j.parentId)).map(j => ({ id: j.id, parentId: j.parentId, q: j.q })),
        protectedIds: specLocked(n.id) ? subtree(S.nodes, n.id).filter(x => !source.some(s => s.id === x.id && JSON.stringify(contextNode(s)) === JSON.stringify(contextNode(x)))).map(x => x.id) : [],
        };
    }
    if (e.type === "discuss") {
      const n = get(e.id); if (!n || !n.discuss) return null;

      delete n.discussDraft; delete n.discussError;
      n.discuss = "thinking"; n.discussToken = randomUUID();
      n.discussMapRevision = mapRevision();
      n.discussRevision = branchRevision(n.id);
      const conversationId = n.kind === "root" ? n.discussConversation || n.chat?.at(-1)?.conversationId || "main" : null;
      const chat = (n.chat || []).filter(m => !conversationId || (m.conversationId || "main") === conversationId); let i = chat.length; while (i && chat[i - 1].from === "user") i--;
      const newMessages = n.discussMessageIds ? chat.filter(m => n.discussMessageIds.includes(m.id)) : chat.slice(i);
      return { type: "discuss", id: n.id, token: n.discussToken, scope: n.kind === "root" ? "project" : n.kind === "idea" ? "idea" : "question", question: n.kind === "root" ? S.title : n.text || n.q, area: n.area, level: depth(n), priority: n.kind === "root" ? null : rootOf(n).prio,
        ...(conversationId ? { conversationId } : {}),
        context: focusedContext(S.nodes.map(x => x.id === n.id ? { ...x, chat } : x), n.id, newMessages.map(m => m.text).join(" "), { index: true, descendants: n.kind !== "root" }),
        message: newMessages.map(m => m.quote ? `[Про ${m.about === "verdict" ? "вердикт" : m.about === "question" ? "вопрос" : "вариант ответа"} «${m.quote}»]${m.text ? " " + m.text : ""}` : m.text).filter(Boolean).join("\n\n"),
        images: newMessages.flatMap(m => (m.images || []).map(f => path.join(IMAGES, f))),
        };
    }
    if (e.type === "question") {
      const job = S.questionRequests.find(j => j.id === e.id), parent = job && get(job.parentId);
      if (!parent) return null;
      job.stage = "thinking"; job.token = randomUUID(); job.revision = branchRevision(parent.id);
      return { type: "question", id: job.id, token: job.token, parentId: parent.id, question: job.q,
        context: focusedContext(S.nodes, parent.id, job.q, { descendants: false, titles: true }) };
    }
    if (e.type === "reread") {
      const j = S.rereadJob; if (!j) return null;
      j.mode = !j.manual && S.rereadSeen ? "incremental" : "full";
      const changed = S.nodes.filter(n => j.mode === "full" || S.rereadSeen[n.id] !== digest(JSON.stringify(contextNode(n))));
      const focus = changed.filter(n => n.kind === "q");
      const fullIds = new Set(changed.map(n => n.id));
      const related = j.mode === "incremental" ? neighbours(S.nodes, [...fullIds]).map(x => get(x.id)).filter(n => n.kind === "q") : [];
      related.forEach(n => fullIds.add(n.id));
      j.auditIds = [...focus, ...related].map(n => n.id);
      const chat = get("root").chat || [], cursor = S.rereadChatCursor;
      const start = j.mode === "incremental" && cursor ? chat.findIndex(m => m.id === cursor) + 1 : 0;
      if (j.mode === "full") boundBranch(S.nodes);
      else boundBranch([...focus.map(n => deliveryNode(n)), ...related.map(n => deliveryNode(n, false)), ...S.nodes.filter(n => n.kind === "idea").map(n => deliveryNode(n, false)), { chat: chat.slice(start) }]);
      j.stage = "thinking"; j.token = randomUUID(); j.revision = mapRevision();
      return { type: "reread", token: j.token, reserve: S.reserve, coverage: coverage(), title: S.title, brief: S.brief, arch: S.arch, ...archiveEvidence(),
        context: { mode: j.mode, focus: focus.map(n => deliveryNode(n)), related: related.map(n => deliveryNode(n, false)), relatedOmitted: [], index: indexText(S.nodes, new Set([...j.auditIds, ...S.nodes.filter(n => n.kind !== "q").map(n => n.id)])), vocabulary: vocabulary(S.nodes) },
        ideas: S.nodes.filter(n => n.kind === "idea").map(n => deliveryNode(n, false)),
        projectChat: chat.slice(start).map(({ at, readAt, ...m }) => ({ ...m, ...(m.images ? { images: m.images.map(f => path.join(IMAGES, f)) } : {}) })) };

    }
    if (e.type === "more") return { type: "more", mainQuestions: kids("root").filter(n => n.kind === "q").sort((a, b) => a.prio - b.prio).map(r => ({ priority: r.prio, area: r.area, q: r.q, status: r.status, answer: r.answer || null, obsolete: r.obsolete || null })) };
    if (e.type === "finish") {
      if (!S.finishPending) return null;
      S.finishToken = randomUUID(); S.finishRevision = mapRevision();
      const c = counts();
      return { type: "finish", token: S.finishToken, counts: c, ideas: S.nodes.filter(n => n.kind === "idea").map(specNode), problems: qs().filter(n => !n.obsolete && ["gap", "weak", "verify"].includes(n.status)).map(n => ({ status: n.status, area: n.area, q: n.q, answer: n.answer, verdict: n.verdict })) };
    }
    return null;
  }
  const counts = () => countQ(S.nodes);
  function recordContext(p) {
    // Count serialized field values, including repeated context, without changing the event.
    const size = value => value === undefined ? 0 : JSON.stringify(value).length;
    const sum = keys => keys.reduce((total, key) => total + size(p[key]), 0);
    const entry = { type: p.type, deliveryTraceId: p.deliveryTraceId, actionIds: p.actionIds, contextScope: p.contextScope, mapRevision: p.mapRevision, evidenceRevision: p.evidenceRevision, causes: p.causes, workerSessionIds: [], workerAttribution: "missing", usageDeltaStatus: "open", usageTreeComplete: latestUsage?.tree?.complete, usageTokensComplete: latestUsage?.tokens_complete, at: Date.now(), characters: size(p),
      focus: sum(["batch", "question", "why", "answer", "previousAnswer", "pendingAnswer", "verdict", "options", "branch", "branchSnapshot", "parent", "idea", "message", "messages", "history", "images", "previews"]) + size(p.context?.focus ?? p.context),
      related: sum(["nodes", "ideas", "projectChat", "sources", "mainQuestions", "problems"]) + size(p.context?.related),
      index: size(p.context?.index) + size(p.context?.relatedIndex) + size(p.context?.relatedIds) + size(p.context?.questionTitles) + size(p.context?.ancestorIndex) + size(p.index), requests: 0,
      ...(latestUsage ? { usageStart: Object.fromEntries(usageFields.map(k => [k, latestUsage[k]])) } : {}) };
    const stats = S.contextStats ||= { recent: [], totals: {} };
    activeStats = entry;
    if (entry.usageStart) Object.defineProperty(entry, "usageSession", { value: usageReader.identity(), configurable: true });
    stats.recent.push(entry); stats.recent = stats.recent.slice(-200);
    const total = stats.totals[p.type] ||= { count: 0, characters: 0, focus: 0, related: 0, index: 0 };
    total.count++;
    for (const key of ["characters", "focus", "related", "index"]) total[key] += entry[key];
  }
  function deliveryRevisions(checkKnowledge = true) {
    const knowledgeIndex = checkKnowledge ? memory.index() : null;
    const instructionFiles = [...fs.readdirSync(HERE).filter(file => file.endsWith(".md")).sort(), ...fs.readdirSync(path.join(HERE, "events")).filter(file => file.endsWith(".md")).sort().map(file => `events/${file}`)];
    const instructions = instructionFiles.map(file => [file, fs.readFileSync(path.join(HERE, file), "utf8")]);
    for (let directory = process.cwd();;) {
      const file = path.join(directory, "AGENTS.md");
      if (fs.existsSync(file)) instructions.push([file, fs.readFileSync(file, "utf8")]);
      const parent = path.dirname(directory); if (parent === directory) break; directory = parent;
    }
    return { projectRevision: digest(JSON.stringify([S.brief || "", S.arch || ""])),
      policyRevision: digest(S.locale.language),
      ...(knowledgeIndex ? { knowledgeRevision: digest(JSON.stringify([knowledgeIndex.ignored, knowledgeIndex.documentsRevision])) } : {}),
      instructionRevision: digest(JSON.stringify(instructions)) };
  }
  function takeEvent() {
    if (transferring() || lifecycle.managed && lifecycle.paused) return null;
    if (workIsCurrent()) return null;
    advanceActions();
    if (S.actionPaused) return null;
    const context = knowledgeContext();
    const deliver = p => {
      const revisions = deliveryRevisions();
      if (!p.token) p.token = randomUUID();
      const job = traceJob(p);
      const { token, readToken, ...evidence } = p;
      const evidenceRevision = createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
      Object.assign(p, { deliveryTraceId: randomUUID(), actionIds: activeActions(S).map(a => a.id), contextScope: p.capturedForSpec || p.type === "spec" ? "frozen" : "live", mapRevision: mapRevision(), evidenceRevision, causes: structuredClone(job?.causes || [{ kind: "unknown" }]) });
      (S.actionTasks ||= []).push({ deliveryTraceId: p.deliveryTraceId, contextScope: p.contextScope, mapRevision: p.mapRevision, evidenceRevision: p.evidenceRevision, causes: p.causes, workerSessionIds: [], workerAttribution: "missing", id: p.token, type: p.type, target: p.id, actionIds: activeActions(S).map(a => a.id), status: "running", at: Date.now() });
      currentWork = { type: p.type, id: p.id, token: p.token, capturedForSpec: p.capturedForSpec, revisions };
      if (p.batch) currentWork.batch = p.batch;
      closeStats();
      const event = { ...p, ...(lifecycle.managed ? { hubEpoch: lifecycle.epoch } : {}), knowledge: context, language: S.locale.language, ...(sessionHint() ? { sessionHint: sessionHint() } : {}) };
      recordContext(event);
      save(); return event;
    };
    if (S.knowledgeJob?.stage === "blocked" && S.knowledgeResult?.questions?.length && S.knowledgeResult.questions.every(id => get(id)?.answer && !get(id)?.pending && !get(id)?.discuss)) {
      S.knowledgeJob.stage = "queued"; requestKnowledge(S.knowledgeJob.reason); save();
    }
    if (S.finishPending && !S.knowledgeJob && S.knowledgeResult?.status !== "skipped" && S.knowledgeResult?.revision !== mapRevision()) { requestKnowledge("finish"); save(); }
    if (cancelStoppedReread()) save();
    const reviewDelivery = captured => {
      const before = structuredClone(S);
      try { return deliver(reviewPayload(captured)); }
      catch (error) { if (!activeActions(S).length) throw error; abandonAction(error[1] || error.message || String(error), before, { type: "reevaluate", capturedForSpec: captured }); save(); return takeEvent(); }
    };
    syncFollowups();
    const frozenFollowup = S.specJob?.gradingNodes?.find(n => n.followup && !n.obsolete);
    if (frozenFollowup && !S.specJob.waiting.length) {
      try { return deliver(followupPayload(frozenFollowup.id, true)); }
      catch (error) { abandonAction(error[1] || String(error), S, { type: "followup", id: frozenFollowup.id, capturedForSpec: true }); save(); return takeEvent(); }
    }
    if (S.specJob && S.specJob.stage !== "refresh" && !S.specJob.waiting.length && S.specJob.reviewIds?.length) return reviewDelivery(true);
    // Forwarded chats can introduce further targets after a manual review was requested.
    if (S.rereadJob?.manual && settled() && !rereadThinking()) drainParents();
    if (!S.specJob && S.reevaluation && settled() && !rereadThinking()) return reviewDelivery(false);
    if (S.processing.autoReread && !waitingActions(S).length && !activeActions(S).length && !S.finished && !S.finishPending && !S.rereadJob && rereadReady() && !S.queue.length && qs().some(n => !n.obsolete) && !qs().some(n => !n.obsolete && n.status === "open") && S.autoRereadRevision !== mapRevision()) {
      S.autoRereadRevision = mapRevision();
      S.rereadJob = { stage: "queued", manual: false, edits: [], settled: true, requestedAt: Date.now() };
      addCause(S.rereadJob, schedulingCause("reread", "no-open-questions"));
      S.queue.push({ type: "reread" }); save();
    }
    if (S.specJob?.stage === "refresh" && settled() && !S.nodes.some(n => n.analysis) && !rereadThinking()) S.specJob = captureSpec();
    // Captured answers must be graded before the snapshot can be delivered, including after restart.
    if (S.specJob?.waiting.length) {
      const i = S.queue.findIndex(e => e.type === "answer" && specLocked(e.id));
      if (i > 0) S.queue.unshift(...S.queue.splice(i, 1));
    }
    if (S.specJob && S.specJob.stage !== "refresh" && !S.specJob.waiting.length && S.specJob.ideaWaiting?.length) {
      const id = S.specJob.ideaWaiting[0];
      try { return deliver(ideaPayload(id, true)); }
      catch (error) { if (!activeActions(S).length) throw error; abandonAction(error[1] || error.message || String(error), S, { type: "idea", id, capturedForSpec: true }); save(); return takeEvent(); }
    }
    for (;;) {
      const i = S.queue.findIndex(e => e.type === "knowledge" ? rereadReady() && !S.rereadJob && S.knowledgeJob?.stage === "queued" : e.type === "finish" ? !S.knowledgeJob && rereadReady() && !S.rereadJob && !S.queue.some(x => !["finish", "knowledge"].includes(x.type)) : e.type === "discuss" ? !get(e.id)?.pending : e.type === "reread" ? rereadReady() : e.type === "idea" ? settled() && !rereadThinking() : e.type === "spec" ? S.specJob?.stage !== "refresh" && !S.specJob?.waiting.length && !S.specJob?.ideaWaiting?.length : true);
      if (i < 0) return null;
      const [e] = S.queue.splice(i, 1); let p;
      try { p = payload(e); if (p) return deliver(p); } catch (error) {
        if (activeActions(S).length || e.type === "followup") { abandonAction(error[1] || error.message || String(error), S, e); save(); advanceActions(); continue; }
        if (e.type === "knowledge") { S.knowledgeJob.stage = "blocked"; S.knowledgeResult = { status: "error", error: knowledgeError(error[1] || String(error)) }; save(); }
        else if (e.type === "discuss" && error[2] === "context-limit") {
          // Preserve the messages, but release this failed delivery so other work can drain.
          const n = get(e.id);
          n.discuss = null; n.discussError = t(error[1] || String(error));
          delete n.discussToken; delete n.discussRevision; delete n.discussMapRevision; delete n.discussDraft;
          save();
        }
        else if (e.type === "reread" && error[2] === "context-limit") {
          // Failed full-map context must not retain an answer lock or retry automatically.
          S.rereadJob = null; S.rereadResult = { at: Date.now(), error: t(error[1] || String(error)) };
          S.autoRereadRevision = mapRevision(); save();
        } else S.queue.splice(i, 0, e);
        throw error;
      }
    }
  }
  function recoverDeliveries() {
    recoverKnowledge(); save();
    preview.recover();
    for (const job of S.questionRequests.filter(j => j.stage === "thinking")) {
      job.stage = "queued"; delete job.token;
      if (!S.queue.some(e => e.type === "question" && e.id === job.id)) S.queue.unshift({ type: "question", id: job.id });
      save();
    }
    if (S.specJob?.stage === "thinking" || S.specJob?.ideaWork || S.specJob?.reviewWork) { recoverSpec(); save(); }
    for (const n of S.nodes.filter(n => n.analysis?.stage === "thinking")) { queueIdea(n, n.analysis.reason); save(); }
    if (rereadThinking()) { recoverReread(); save(); }
    // Claude works strictly wait → grade → apply → wait, so anything still in "thinking" when a new wait arrives
    // was taken by a session that died: put it back in front of the queue (assumes one Claude session per map)
    for (const n of S.nodes) if (n.followup?.stage === "thinking") n.followup = { stage: "queued", causes: n.followup?.causes };
    syncFollowups();
    const lost = S.nodes.filter(n => n.pending && n.pending.stage === "thinking" || n.discuss === "thinking");
    for (const n of lost.reverse()) {
      if (n.pending && n.pending.stage === "thinking") { n.pending.stage = "queued"; if (!S.queue.some(e => e.type === "answer" && e.id === n.id)) S.queue.unshift({ type: "answer", id: n.id }); }
      if (n.discuss === "thinking") { n.discuss = "queued"; if (!S.queue.some(e => e.type === "discuss" && e.id === n.id)) S.queue.unshift({ type: "discuss", id: n.id }); }
    }
    if (lost.length) save();
  }
  function requeue(ev) {
    if (ev.type === "answer") { const n = get(ev.id); if (n && n.pending) n.pending.stage = "queued"; S.queue.unshift({ type: "answer", id: ev.id }); }
    else S.queue.unshift({ type: ev.type });
  }
  function pump() {
    // apply may enqueue follow-up work before completing its current transaction.
    if (stopping || applying || transaction || lifecycle.managed && lifecycle.paused) return;
    // Browser edits can invalidate reserved work before the host fetches/applies it.
    // Keep that active subscription armed; completed work still needs explicit re-arm.
    if (monitor?.event && !monitor.completed && !workIsCurrent()) {
      if (monitor.event.type === "finish" && S.finishPending) {
        delete S.finishToken;
        if (!S.queue.some(e => e.type === "finish")) S.queue.push({ type: "finish" });
        save();
      }
      currentWork = null;
      monitor = { phase: "armed", owner: monitor.owner, delivery: null, event: null };
    }
    waiters = waiters.filter(w => !w.res.destroyed);
    while (waiters.length) {
      // A reread may have to wait, so a waiter keeps its timer until an event really exists.
      const ev = takeEvent(); if (!ev) break;
      const w = waiters.shift(); clearTimeout(w.timer);
      lastActivity = Date.now();
      send(w.res, 200, ev);
    }
    if (monitor?.phase === "armed" && !currentWork) {
      const subscription = monitor;
      try {
        if (codexConnection(BASE, NAME).id !== subscription.owner) throw new Error("Сессия карты изменилась. Включите монитор заново.");
        const event = takeEvent();
        if (!event) return;
        subscription.event = event;
        subscription.delivery = randomUUID();
        subscription.phase = "notifying";
        lastActivity = Date.now();
        void requestWake(BASE, NAME, subscription.owner, subscription.delivery, subscription.event?.hubEpoch).then(result => {
          if (monitor !== subscription) return;
          subscription.phase = result.resumeWarning ? "failed" : "pending";
          if (result.resumeWarning) subscription.error = "Сообщение отправлено, но пробуждение Codex не подтверждено. Продолжите в сессии.";
        }, () => {
          if (monitor !== subscription) return;
          subscription.phase = "failed";
          subscription.error = "Не удалось подтвердить отправку события в Codex. Продолжите в сессии; событие сохранено.";
        });
      } catch (error) {
        subscription.phase = "failed";
        subscription.error = clean(Array.isArray(error) ? error[1] : error.message, 1000);
      }
    }
  }
  function enqueue(e) { S.queue.push(e); save(); pump(); }

  function report() {
    const LABEL = Object.fromEntries(Object.entries({ open: "Открыт", ok: "Закрыт", weak: "Слабо", gap: "Дыра", verify: "Проверить" }).map(([k, v]) => [k, t(v)]));
    let md = `# ${t("Грилинг:")} ${S.title || t("проект")}\n\n**${t("Бриф:")}** ${S.brief}\n\n**MVP-${t("архитектура:")}** ${S.arch || "—"}\n\n`;
    const answerHistory = (n, ind = "") => (n.answerHistory || []).map(h => `${ind}- ${t("История ответов")}: ${h.answer}\n${h.source ? `${ind}  - ${t("Ответ из обсуждения:")} ${h.source.q || h.source.id}\n` : ""}`).join("");
    const supplements = (n, ind = "") => [...(n.supplementHistory || []).flatMap(h => h.sources), ...(n.supplements || [])].map(x => `${ind}- ${t("Дополнения ответа")}: ${x.contribution}\n${ind}  - ${t("Источник:")} ${x.q} (${x.id}): ${x.answer}\n`).join("");
    const merged = (sources, ind = "") => (sources || []).map(m => `${ind}- ${t("Сведено из:")} ${m.q}: ${m.answer}\n` +
      (m.verdict ? `${ind}  - ${t("Вердикт:")} ${m.verdict}\n` : "") +
      (m.verdictHistory || []).map(h => `${ind}  - ${t("История вердиктов")}: [${LABEL[h.status]}] ${h.verdict}\n`).join("") + answerHistory(m, ind + "  ") + (m.answerSource ? `${ind}  - ${t("Ответ из обсуждения:")} ${m.answerSource.q || m.answerSource.id}\n` : "") + supplements(m, ind + "  ") + merged(m.mergedFrom, ind + "  ")).join("");
    const c = counts(); md += `${t("Итого:")} ${ORDER.map(s => `${LABEL[s]} ${c[s]}`).join(" · ")}\n\n`;
    if (S.summary) md += `## ${t("Итог")}\n\n${S.summary}\n\n`;
    md += `## ${t("Карта вопросов")}\n\n`;
    kids("root").sort((a, b) => a.prio - b.prio).forEach(r => {
      if (r.kind === "preview") { md += `### ${t("Превью")} · ${r.q}\n${r.commit || ""}\n\n`; return; }
      md += r.kind === "idea" ? `### ${t("Идея")} · [${t(r.status === "open" ? "Открыта" : r.status === "ok" ? "Закрыта" : LABEL[r.status])}]\n${r.text}\n` : `### P${r.prio} · ${r.area} · [${LABEL[r.status]}]\n${r.q}\n`;
      if (r.kind === "idea") for (const m of r.chat || []) md += `- ${t(m.from === "user" ? "Вы" : "Агент")}: ${m.quote ? "«" + m.quote + "» " : ""}${m.text}${m.images?.length ? " [" + m.images.join(", ") + "]" : ""}\n`;
      if (r.answer) md += `- ${t("Ответ:")} ${r.answer}\n`; if (r.verdict) md += `- ${t("Вердикт:")} ${r.verdict}\n`;
      md += answerHistory(r);
      if (r.answerSource) md += `- ${t("Ответ из обсуждения:")} ${r.answerSource.id}\n`;
      for (const h of r.verdictHistory || []) md += `- ${t("Вердикт:")} [${LABEL[h.status]}] ${h.verdict}\n`;
      if (r.obsolete) md += `- ${t("Устарело:")} ${r.obsolete.reason}\n`;
      md += supplements(r);
      md += merged(r.mergedFrom);
      const walk = (id, ind) => kids(id).forEach(k => {
        md += `${ind}- [${k.kind === "preview" ? t("Превью") : LABEL[k.status]}] ${k.q}${k.commit ? " · " + k.commit : ""}\n`;
        if (k.answer) md += `${ind}  - ${t("Ответ:")} ${k.answer}\n`; if (k.verdict) md += `${ind}  - ${t("Вердикт:")} ${k.verdict}\n`;
        md += answerHistory(k, ind + "  ");
        if (k.answerSource) md += `${ind}  - ${t("Ответ из обсуждения:")} ${k.answerSource.id}\n`;
        for (const h of k.verdictHistory || []) md += `${ind}  - ${t("Вердикт:")} [${LABEL[h.status]}] ${h.verdict}\n`;
        if (k.obsolete) md += `${ind}  - ${t("Устарело:")} ${k.obsolete.reason}\n`;
        md += supplements(k, ind + "  ");
        md += merged(k.mergedFrom, ind + "  ");
        if (r.kind === "idea") for (const m of k.chat || []) md += `${ind}  - ${t(m.from === "user" ? "Вы" : "Агент")}: ${m.quote ? "«" + m.quote + "» " : ""}${m.text}${m.images?.length ? " [" + m.images.join(", ") + "]" : ""}\n`;
        walk(k.id, ind + "  ");
      });
      walk(r.id, ""); md += "\n";
    });
    return md;
  }

  function applyBatch(b) {
    if (!currentWork || currentWork.token !== b.token || currentWork.id !== b.id || currentWork.type !== "answer" ||
        !workIsCurrent()) throw [409, "Результат устарел, получите событие через wait"];
    const offered = currentWork.batch;
    if (!offered || JSON.stringify(answerOffer(b.id).slice(0, offered.length)) !== JSON.stringify(offered))
      throw [400, "Очередь изменилась, отправьте оценку только первого ответа"];
    try { validateResults(currentWork, [b], b.token); }
    catch (error) { throw [400, error.message]; }
    const actions = executableActions(S).slice(0, offered.length);
    const primary = activeActions(S)[0];
    const { batch, ...single } = b;
    const result = apply(single);
    try {
      for (const [i, a] of actions.entries()) {
        if (underlyingWork()) throw [400, "Появилась зависимая работа"];
        a.status = "running"; a.startedAt = Date.now(); a.group = primary.id;
        actionRoute(a.route, structuredClone(a.body), { capture: (code, value) => {
          if (code >= 400) throw [code, value.error];
          a.result = value;
        } });
        const queued = S.queue.shift();
        if (queued?.type !== "answer" || queued.id !== a.body.id) throw [400, "Очередь изменилась"];
        const next = payload(queued);
        const receipt = apply({ ...batch[i], type: "answer", token: next.token });
        result.added += receipt.added;
      }
      if (underlyingWork()) throw [400, "Появилась зависимая работа"];
    } catch (error) {
      // Even a later internal conflict must roll back the entire outer transaction.
      throw [400, clean(error[1] || error.message, 500) + ". Отправьте оценку только первого ответа"];
    }
    const ids = [primary.id, ...actions.map(a => a.id)];
    const task = S.actionTasks.find(t => t.id === b.token);
    const stats = S.contextStats.recent.find(r => r.deliveryTraceId === task?.deliveryTraceId);
    if (task) task.actionIds = ids;
    if (stats) stats.actionIds = ids;
    return { ...result, actionIds: ids };
  }

  function apply(b) {
    if (b.type === "answer" && b.batch !== undefined) return applyBatch(b);
    lastActivity = Date.now();
    if (b.type === "failure") {
      if (!currentWork || b.token !== currentWork.token || !workIsCurrent()) throw [409, "Результат устарел, получите событие через wait"];
      const error = clean(b.error, 1000);
      if (!error) throw [400, "Нужен текст"];
      abandonAction(error);
      save(); return { ok: false, error };
    }
    if (b.type === "knowledge") return applyKnowledge(b);
    if (b.type === "preview") return preview.apply(b);
    if (b.type === "idea") return applyIdea(b);
    if (b.type === "reevaluate") return applyReview(b);
    if (b.type === "followup") return applyFollowup(b);
    if (b.type === "notes") {
      S.notes = clean(b.text, 3000); save(); writeSession(); return { ok: true };
    }
    if (b.type === "spec") {
      const j = S.specJob;
      if (!j || j.stage !== "thinking" || b.token !== j.token) throw [409, "Запрос спеки устарел, получите событие через wait"];
      const markdown = clean(b.markdown, 100001);
      let error = clean(b.error, 1000);
      if (!error && (!markdown || markdown.length > 100000)) throw [400, "Нужен markdown от 1 до 100000 символов"];
      if (!error) {
        try { writeSpec(markdown); S.specUpdatedAt = Date.now(); }
        catch (e) { error = clean(e.message, 1000); }
      }
      error = error ? t(error) : ""; S.specError = error || null; S.specJob = null; save();
      return { ok: !error, path: S.specFile, ...(error ? { error } : {}) };
    }
    if (b.type === "answer") {
      const n = get(b.id); if (!n || n.kind !== "q") throw [404, "Нет вопроса с id " + b.id];
      // only an answer taken by wait can be graded: after a restart it is re-queued and may be edited or withdrawn
      if (!n.pending || n.pending.stage !== "thinking") throw [409, "Ответ не ждёт оценки: его отозвали или он снова в очереди, возьмите его через wait"];
      if (b.token !== n.pending.token) throw [409, "Результат устарел, получите событие через wait"];
      if (n.pending.revision !== branchRevision(n.id) || b.coverage !== undefined && !specLocked(n.id) && n.pending.coverageRevision !== mapRevision()) {
        n.pending.stage = "queued"; delete n.pending.token;
        if (!S.queue.some(e => e.type === "answer" && e.id === n.id)) S.queue.unshift({ type: "answer", id: n.id });
        save(); throw [409, "Ветка изменилась, получите событие через wait"];
      }
      const answer = n.pending.answer;
      if (settings.session.deferReview && n.answer && n.answer !== answer) deferCheck("reread", [], [n.id]);
      const status = ["ok", "weak", "gap", "verify"].includes(b.status) ? b.status : "weak";
      const changes = b.branchChanges || {};
      for (const [key, limit] of [["remove", 500], ["move", 500], ["add", 500]]) {
        if (changes[key] !== undefined && (!Array.isArray(changes[key]) || changes[key].length > limit)) throw [400, "Некорректное изменение ветки"];
      }
      const frozen = specLocked(n.id) ? S.specJob.gradingNodes || S.specJob.nodes : null;
      const allowedAncestors = ancestorIds(frozen || S.nodes, n.id);
      // Sibling evidence may invalidate only the ancestor conclusions, not this answer.
      const deferAncestors = !!frozen || b.ancestors !== undefined && n.pending.ancestorRevision !== branchRevision(allowedAncestors.at(-1) || n.id);
      const scope = new Set(subtree(frozen || S.nodes, n.id).map(x => x.id));
      const drop = new Set(changes.remove || []), moves = changes.move || [];
      if (drop.size !== (changes.remove || []).length || new Set(moves.map(x => x?.id)).size !== moves.length) throw [400, "Повторная операция над вопросом"];
      for (const id of drop) {
        if (id === n.id || !scope.has(id)) throw [400, "Удаление вне затронутой ветки"];
        if (get(id)?.conflictOf?.length) throw [400, "Расхождение решает только ответ пользователя"];
        if (S.questionRequests.some(j => j.parentId === id)) throw [409, "Сначала обработайте собственный вопрос этой карточки"];
        if (frozen && JSON.stringify(contextNode(get(id))) !== JSON.stringify(contextNode(frozen.find(x => x.id === id)))) throw [409, "Нельзя удалить вопрос с более поздними изменениями"];
      }
      const additions = [], refs = new Map();
      for (const o of changes.add || []) {
        if (!o || typeof o.key !== "string" || !/^\$[a-zA-Z0-9-]{1,40}$/.test(o.key) || refs.has(o.key)) throw [400, "Нужен уникальный ключ нового вопроса"];
        const q = mkQ(o, o.parentId); if (!q) throw [400, "Пустой вопрос"];
        refs.set(o.key, q.id); additions.push(q);
      }
      const parentId = id => refs.get(id) || id;
      const allowedParent = id => scope.has(id) && !drop.has(id) && ["q", "idea"].includes(get(id)?.kind) || additions.some(x => x.id === id);
      for (const m of moves) if (!m || get(m.id)?.kind !== "q" || m.id === n.id || !scope.has(m.id) || drop.has(m.id) || !allowedParent(parentId(m.parentId))) throw [400, "Перенос вне затронутой ветки"];
      for (const q of additions) { q.parentId = parentId(q.parentId); if (!allowedParent(q.parentId)) throw [400, "Родитель вопроса не найден"];
      }
      if (b.children !== undefined && (!Array.isArray(b.children) || b.children.length > 500)) throw [400, "Слишком много уточнений; ничего не применено"];
      const ch = (b.children || []).map(o => { const q = mkQ({ ...o, area: n.area }, n.id); if (!q) throw [400, "Пустой вопрос"]; return q; });
      additions.push(...ch);
      if (b.newRoot && typeof b.newRoot === "object") { const nr = mkQ(b.newRoot, "root", { prio: maxPrio() + 1, addedFrom: n.q }); if (nr) additions.push(nr); }
      const rebuild = nodes => {
        const next = nodes.filter(x => !drop.has(x.id)).map(x => ({ ...x }));
        next.push(...additions.map(x => ({ ...x })));
        for (const m of moves) { const q = next.find(x => x.id === m.id); if (q) q.parentId = parentId(m.parentId); }
        const graded = next.find(x => x.id === n.id);
        if (graded.answer && (graded.answer !== answer || graded.answerSource)) graded.answerHistory = [...(graded.answerHistory || []), { answer: graded.answer, status: graded.status, verdict: graded.verdict, source: graded.answerSource || null, at: Date.now() }];
        delete graded.answerSource;
        recordVerdict(graded, status, clean(b.verdict, 400));
        if (graded.answer !== answer) graded.semanticsStale = true;
        Object.assign(next.find(x => x.id === n.id), { answer, pending: null });
        delete next.find(x => x.id === n.id).awaiting;
        const byId = new Map(next.map(x => [x.id, x]));
        if (byId.size !== next.length) throw [400, "Повторный идентификатор вопроса"];
        for (const q of next.filter(x => x.kind === "q")) {
          const seen = new Set([q.id]); let p = q;
          while (p.parentId !== "root") {
            p = byId.get(p.parentId);
            if (!p || seen.has(p.id)) throw [400, "Родитель не найден или обнаружен цикл"];
            seen.add(p.id);
          }
          if (q.parentId !== "root") q.area = p.area;
        }
        cover(next, n.id, b.coverage);
        inlineAncestors(next, n.id, deferAncestors ? { ...b, ancestors: b.ancestors === undefined ? undefined : [] } : b, allowedAncestors);
        if (deferAncestors && b.ancestors !== undefined) inlineAncestors(structuredClone(nodes), n.id, b, allowedAncestors);
        validateCoverageTree(nodes, next);
        reconcileLinks(nodes, next);
        applySemantics(next, n.id, b.semantics, clean);
        validateLinks(next);
        boundBranch(subtree(next, n.id));
        return next;
      };
      const next = preview.reconcile(S.nodes, rebuild(S.nodes)), nextFrozen = frozen && preview.reconcile(frozen, rebuild(frozen));
      if (S.rereadJob?.edits.includes(n.id)) { S.rereadJob.edits = S.rereadJob.edits.filter(id => id !== n.id); S.rereadJob.settled = true; }
      const addedCount = next.filter(q => !S.nodes.some(n => n.id === q.id)).length;
      S.nodes = preview.branchCopies(next);
      if (deferAncestors || b.ancestors === undefined) queueReview(S.nodes, n.id);
      queueIdea(ideaOf(S.nodes, n.id));
      S.queue = S.queue.filter(e => !["answer", "discuss"].includes(e.type) || !drop.has(e.id));
      if (nextFrozen) {
        queueReview(nextFrozen, n.id, true);
        S.specJob.gradingNodes = nextFrozen;
        S.specJob.nodes = nextFrozen.map(specNode);
        S.specJob.waiting = S.specJob.waiting.filter(id => id !== n.id && !drop.has(id));
        const idea = ideaOf(nextFrozen, n.id);
        if (idea && !S.specJob.ideaWaiting.includes(idea.id)) S.specJob.ideaWaiting.push(idea.id);
      }
      save(); pruneImages(); return { ok: true, added: addedCount };
    }
    if (b.type === "discuss") {
      let n = get(b.id); if (!n) throw [404, "Нет вопроса с id " + b.id];
      // a reply taken before a server restart is stale: the thread was re-queued and may hold newer messages
      if (n.discuss !== "thinking" || b.token !== n.discussToken) throw [409, "Обсуждение не ждёт этого ответа: его сбросили или сообщения снова в очереди, возьмите их через wait"];
      if (n.discussMapRevision !== mapRevision()) {
        n.discuss = "queued"; delete n.discussToken; delete n.discussDraft;
        if (!S.queue.some(e => e.type === "discuss" && e.id === n.id)) S.queue.unshift({ type: "discuss", id: n.id });
        save(); throw [409, "Карта изменилась, получите событие через wait"];
      }
      const assembled = discussionParts(n, b);
      if (assembled.staged) { n.discussDraft = assembled.staged; save(); return { ok: true, staged: true, nextPart: assembled.staged.length, committed: false }; }
      b = assembled.body;
      if (typeof b.reply !== "string" || b.reply.trim().length > 2000) throw [400, "reply должен быть не длиннее 2000 символов"];
      const reply = clean(b.reply, 2000); if (!reply) throw [400, "Пустой reply"];
      const result = discussionResult(S.nodes, n.id, b, { mkQ, recordVerdict, clean, inlineAncestors, cover });
      if (JSON.stringify(b).length > 600000) throw [400, "Результат обсуждения слишком большой; ничего не применено"];
      if (b.reread !== undefined && typeof b.reread !== "boolean") throw [400, "reread должен быть boolean"];
      if (b.reread && !qs().length) throw [400, "На карте пока нет вопросов"];
      let forwarded = null;
      if (b.forward !== undefined) {
        const target = get(b.forward?.id), message = clean(b.forward?.message, 2000);
        if (!target || target.kind !== "q" || target.id === n.id || !message) throw [400, "Нужен другой вопрос и текст просьбы"];
        if (target.discuss === "thinking" || rereadThinking()) throw [409, "Дождитесь обработки вопроса"];
        if ((target.chat || []).length >= 100) throw [400, "Обсуждение слишком длинное"];
        forwarded = { target, message };
      }
      if (b.assessment !== undefined) {
        const a = b.assessment;
        if (n.kind !== "q" || n.obsolete || !a || !["ok", "weak", "gap", "verify"].includes(a.status) || !clean(a.verdict, 400) || !n.answer && !clean(a.answer, 2000)) throw [400, "Нужны оценка, вердикт и решение для актуального вопроса"];
        if (n.discussRevision !== branchRevision(n.id)) {
          n.discuss = "queued"; delete n.discussToken; delete n.discussRevision;
          if (!S.queue.some(e => e.type === "discuss" && e.id === n.id)) S.queue.unshift({ type: "discuss", id: n.id });
          save(); throw [409, "Ветка изменилась, получите событие через wait"];
        }
        if (n.pending) throw [409, "Дождитесь обработки отправленного ответа"];
      }
      const assessed = result.nodes.find(x => x.id === n.id);
      if (b.assessment !== undefined) {
        const a = b.assessment;
        recordVerdict(assessed, a.status, clean(a.verdict, 400));
        if (!assessed.answer) { assessed.answer = clean(a.answer, 2000); assessed.semanticsStale = true; }
      }
      let assessmentInline = false;
      if (b.assessment) {
        cover(result.nodes, n.id, b.assessment.coverage);
        assessmentInline = inlineAncestors(result.nodes, n.id, b.assessment, ancestorIds(S.nodes, n.id));
      }
      validateCoverageTree(S.nodes, result.nodes);
      applySemantics(result.nodes, n.id, b.semantics, clean);
      // New clarification branches need review even when an earlier inline assessment
      // acknowledged the delivered branch. Include additions made by any coverage entry.
      const addedQuestions = result.nodes.filter(x => x.kind === "q" && !S.nodes.some(old => old.id === x.id)).map(x => x.id);
      S.nodes = preview.branchCopies(result.nodes); n = get(b.id);
      if (b.assessment !== undefined) {
        // Preserve submitted answers and frozen specifications; this evaluates live discussion evidence.
        if (!assessmentInline) queueReview(S.nodes, n.id);
        queueIdea(ideaOf(S.nodes, n.id));
      }
      n.chat = [...(n.chat || []), { id: randomUUID(), from: "claude", ...(n.kind === "root" ? { conversationId: n.discussConversation || n.chat?.at(-1)?.conversationId || "main" } : {}), text: reply, links: result.links, at: Date.now() }]; n.discuss = null;
      delete n.discussDraft; delete n.discussMapRevision; delete n.discussMessageIds; delete n.discussConversation;
      for (const id of result.touched) { if (!result.inline.includes(id)) queueReview(S.nodes, id); queueIdea(ideaOf(S.nodes, id)); }
      for (const id of addedQuestions) { queueReview(S.nodes, id); queueIdea(ideaOf(S.nodes, id)); }
      delete n.discussRevision;
      if (forwarded) {
        const target = get(forwarded.target.id), { message } = forwarded;
        target.semanticsStale = true;
        target.chat = [...(target.chat || []), { id: randomUUID(), from: "user", text: message, at: Date.now() }];
        if (!target.discuss) target.discussMessageIds = [];
        target.discussMessageIds?.push(target.chat.at(-1).id);
        if (!target.discuss) { target.discuss = "queued"; S.queue.push({ type: "discuss", id: target.id }); }
      }
      if (result.edited.length && settings.session.deferReview) deferCheck("reread", [], result.edited);
      else if (result.edited.length) { requestReread(false); if (S.rereadJob) S.rereadJob.settled = true; }
      if (b.reread) requestReread(true);
      save(); return { ok: true };
    }
    if (b.type === "question") {
      const job = S.questionRequests.find(j => j.id === b.id);
      if (!job || job.stage !== "thinking" || job.token !== b.token) throw [409, "Результат устарел, получите событие через wait"];
      const parent = get(job.parentId);
      if (!parent || job.revision !== branchRevision(parent.id)) {
        job.stage = "queued"; delete job.token;
        if (!S.queue.some(e => e.type === "question" && e.id === job.id)) S.queue.unshift({ type: "question", id: job.id });
        save(); throw [409, "Ветка изменилась, получите событие через wait"];
      }
      const q = mkQ({ ...b.question, q: job.q, area: parent.kind === "root" ? b.question?.area : parent.area }, parent.id,
        { createdBy: "user", requestId: job.id, ...(parent.kind === "root" ? { prio: maxPrio() + 1 } : {}) });
      if (q.options.length < 2) throw [400, "Подготовьте не менее двух вариантов"];
      validateDuplicates(S.nodes, [...S.nodes, q]);
      S.nodes = preview.branchCopies([...S.nodes, q]); S.questionRequests = S.questionRequests.filter(j => j.id !== job.id);
      queueIdea(ideaOf(S.nodes, q.id));
      save(); return { ok: true, id: q.id };
    }
    if (b.type === "more") {
      if (!b.token || currentWork?.type !== "more" || b.token !== currentWork?.token) throw [409, "Результат устарел, получите событие через wait"];
      let p = maxPrio();
      const add = (Array.isArray(b.questions) ? b.questions : []).slice(0, 5).map(o => mkQ(o, "root", { prio: ++p })).filter(Boolean);
      validateDuplicates(S.nodes, [...S.nodes, ...add]);
      S.nodes.push(...add); S.morePending = false; save(); return { ok: true, added: add.length };
    }
    if (b.type === "reread") return applyReread(b);
    if (b.type === "finish") {
      if (!S.finishPending || !S.finishToken || b.token !== S.finishToken || S.finishRevision !== mapRevision() || !rereadReady() || S.rereadJob || S.knowledgeJob || !["saved", "skipped"].includes(S.knowledgeResult?.status)) throw [409, "Сначала сохраните знания и получите новый итог через wait"];
      delete S.finishToken;
      S.summary = clean(b.summary, 8000) || null; S.finished = true; S.finishPending = false; cancelStoppedReread(); save(); return { ok: true };
    }
    throw [400, "type должен быть answer, discuss, question, more, reread, finish, spec или notes"];
  }

  // Whole-map rebuild: the candidate is built and validated on a clone, so any refusal leaves the map untouched.
  function applyReread(b) {
    if (cancelStoppedReread()) save();
    const j = S.rereadJob;
    if (!j || j.stage !== "thinking" || b.token !== j.token) throw [409, "Результат устарел, получите событие через wait"];
    if (j.revision !== mapRevision()) { recoverReread(); save(); throw [409, "Карта изменилась, получите событие через wait"]; }
    const finish = result => { S.autoRereadRevision = mapRevision(); S.rereadJob = null; S.rereadResult = { at: Date.now(), ...result }; };
    const error = clean(b.error, 1000);
    if (error) { finish({ changed: false, error: t(error) }); save(); return { ok: false, error: t(error) }; }
    const bad = message => [400, message];
    const list = (v, max) => { if (v !== undefined && (!Array.isArray(v) || v.length > max)) throw bad("Некорректный результат перечитывания"); return v || []; };
    const close = list(b.close, 500), merge = list(b.merge, 100), add = list(b.add, 3), move = list(b.move, 500), remove = list(b.remove, 500), order = b.order === undefined ? null : list(b.order, 500);
    const next = structuredClone(S.nodes), byId = new Map(next.map(n => [n.id, n]));
    // Coverage is mandatory even for a no-op: structural validation cannot judge the model's semantic review.
    if (!Array.isArray(b.audit) || b.audit.length > 500 || (j.mode !== "incremental" && b.audit.length !== qs().length)) throw bad("Нужна проверка каждой карточки");
    const audit = new Map();
    for (const a of b.audit) {
      if (!a || get(a.id)?.kind !== "q" || audit.has(a.id) || !["keep", "close", "merge", "remove", "obsolete", "restore"].includes(a.action) || !clean(a.reason, 400)) throw bad("Некорректная проверка карточки");
      const expected = close.some(o => o?.id === a.id) ? "close" : merge.some(o => Array.isArray(o?.ids) && o.ids.includes(a.id)) ? "merge" : remove.includes(a.id) ? "remove" : ["obsolete", "restore"].includes(a.action) ? a.action : "keep";
      if (a.action !== expected) throw bad("Проверка не соответствует операциям");
      if (["obsolete", "restore"].includes(a.action)) {
        const n = byId.get(a.id), sources = list(a.sources, 20);
        if (n.conflictOf?.length || !sources.length || new Set(sources).size !== sources.length || sources.some(id => !get(id) || !(get(id).answer || get(id).chat?.some(m => m.from === "user")))) throw bad("Нужны источники решения об актуальности карточки");
        if (a.action === "restore") { if (!n.obsolete) throw bad("Карточка не устарела"); delete n.obsolete; }
        else n.obsolete = { reason: clean(a.reason, 400), sources: sources.map(id => ({ id, q: get(id).q || S.title })) };
      }
      audit.set(a.id, { id: a.id, action: a.action, reason: clean(a.reason, 400) });
    }
    if ((j.auditIds || qs().map(n => n.id)).some(id => !audit.has(id))) throw bad("Нужна проверка каждой доставленной карточки");
    const question = id => { const n = typeof id === "string" ? byId.get(id) : null; if (!n || n.kind !== "q") throw bad("Нет вопроса с id " + id); return n; };
    const original = id => { question(id); return get(id); };
    // Each existing card takes part in at most one closing, merge or removal.
    const used = new Set(), claim = id => { if (used.has(id)) throw bad("Повторная операция над вопросом"); used.add(id); };
    for (const o of close) {
      const n = question(o?.id), source = original(o.source), verdict = clean(o.verdict, 400);
      claim(n.id);
      if (n.obsolete || byId.get(source.id).obsolete) throw bad("Устаревшую карточку нельзя закрыть или использовать как актуальный ответ");
      if (n.conflictOf?.length) throw bad("Расхождение решает только ответ пользователя");
      if (n.answer || source.id === n.id || !source.answer || !verdict) throw bad("Закрыть можно вопрос без ответа, указав другой вопрос с ответом и вердикт со ссылкой на него");
      recordVerdict(n, "ok", verdict); n.answer = source.answer; n.semanticsStale = true;
    }
    const merged = new Map(), combined = new Map();
    for (const o of merge) {
      const ids = list(o?.ids, 20), keepId = o?.keep ?? ids[0], answer = clean(o?.answer, 3000), verdict = clean(o?.verdict, 400);
      if (ids.length < 2 || new Set(ids).size !== ids.length || !ids.includes(keepId) || !answer || !verdict || !["ok", "weak", "gap", "verify"].includes(o.status)) throw bad("Для сведения нужны минимум два вопроса, общий ответ, статус и вердикт");
      const cards = ids.map(id => { const n = question(id); claim(id); if (!n.answer || n.obsolete) throw bad("Свести можно только актуальные вопросы с ответами"); return n; });
      // Answers on record as disagreeing are never combined; only the user settles them.
      if (S.nodes.flatMap(n => [n, ...(n.mergedFrom || [])]).some(n => Object.keys(n.conflictAnswers || {}).filter(id => ids.includes(id)).length > 1)) throw bad("Расхождение решает только ответ пользователя");
      const keep = byId.get(keepId);
      // A merged conflict card must keep its disagreement on record, or it could be raised again.
      const conflicts = [...new Set(cards.flatMap(n => n.conflictOf || []))];
      keep.mergedFrom = cards.flatMap(n => [...(n.mergedFrom || []), { id: n.id, q: n.q, answer: n.answer, status: n.status, verdict: n.verdict || "", verdictHistory: structuredClone(n.verdictHistory || []), answerHistory: structuredClone(n.answerHistory || []), supplements: structuredClone(n.supplements || []), supplementHistory: structuredClone(n.supplementHistory || []), answerSource: n.answerSource || null, ...(n.conflictOf ? { conflictOf: n.conflictOf, conflictAnswers: n.conflictAnswers } : {}) }]);
      // keep.conflictOf is only a union for display; each exact disagreement stays in mergedFrom.
      if (conflicts.length) keep.conflictOf = conflicts;
      delete keep.conflictAnswers;
      // A kept descendant of a merged card moves to the parent of its highest merged ancestor; cards between them become its children.
      const gone = new Set(ids.filter(id => id !== keepId));
      for (let up = keep.parentId; up !== "root"; up = byId.get(up).parentId) if (gone.has(up)) keep.parentId = byId.get(up).parentId;
      const chat = cards.flatMap(n => n.chat || []).sort((x, y) => (x.at || 0) - (y.at || 0));
      if (chat.length > 100) throw bad("Обсуждение слишком длинное");
      if (chat.length) keep.chat = chat;
      combined.set(keepId, answer);
      recordVerdict(keep, o.status, verdict); keep.answer = answer; keep.semanticsStale = true; delete keep.answerSource;
      for (const n of cards) if (n !== keep) { merged.set(n.id, keep.id); byId.delete(n.id); }
      for (const n of byId.values()) if (merged.has(n.parentId)) n.parentId = merged.get(n.parentId);
    }
    for (const id of remove) {
      const n = question(id); claim(id);
      if (n.conflictOf?.length) throw bad("Расхождение решает только ответ пользователя");
      if (n.answer || (n.chat || []).length || n.mergedFrom?.length) throw bad("Убрать можно только вопрос без ответа и обсуждения");
      byId.delete(id);
    }
    const resolve = id => merged.get(id) || id;
    const refs = new Map();
    // A disagreement is the cards plus their answers, so editing an answer can raise a new one on the same cards.
    // A merge rewords an answer without the user changing it, so its result replaces the card's recorded answer.
    const followMerges = answers => {
      const out = {};
      for (const [id, answer] of Object.entries(answers)) { const kept = resolve(id); out[kept] = combined.has(kept) ? combined.get(kept) : answer; }
      return out;
    };
    const conflictKey = answers => JSON.stringify(Object.entries(followMerges(answers)).sort());
    // Each merged conflict card keeps its own set in mergedFrom, because keep.conflictOf is only their union.
    const known = new Set(S.nodes.flatMap(n => [n, ...(n.mergedFrom || [])]).filter(n => n.conflictAnswers).map(n => conflictKey(n.conflictAnswers)));
    let newQuestions = 0;
    const additions = add.map(o => {
      if (!o || typeof o.key !== "string" || !/^\$[a-zA-Z0-9-]{1,40}$/.test(o.key) || refs.has(o.key)) throw bad("Нужен уникальный ключ нового вопроса");
      const conflict = o.conflictOf === undefined ? null : list(o.conflictOf, 20);
      if (conflict) {
        if (new Set(conflict.map(resolve)).size < 2 || conflict.some(id => !(typeof id === "string" && get(id)?.answer))) throw bad("Карточка расхождения ссылается минимум на два вопроса с ответами");
        const key = conflictKey(Object.fromEntries(conflict.map(id => [id, get(id).answer])));
        if (known.has(key)) throw bad("Карточка этого расхождения уже есть");
        known.add(key);
      } else if (++newQuestions > 3) throw bad("Новых вопросов не больше 3 за запуск");
      const q = mkQ(o, o.parentId, conflict ? { conflictOf: [...new Set(conflict.map(resolve))], conflictAnswers: Object.fromEntries(conflict.map(id => [id, get(id).answer])) } : {});
      if (!q || q.options.length < 2) throw bad("Новому вопросу нужны текст и не менее двух вариантов");
      refs.set(o.key, q.id);
      return q;
    });
    const parentOf = id => id === "root" ? "root" : refs.get(id) || resolve(id);
    for (const q of additions) { byId.set(q.id, q); q.parentId = parentOf(q.parentId); }
    const moved = new Set();
    for (const m of move) {
      const n = question(m?.id);
      if (moved.has(n.id)) throw bad("Повторная операция над вопросом");
      moved.add(n.id); n.parentId = parentOf(m.parentId);
    }
    for (const n of byId.values()) for (const c of [n, ...(n.mergedFrom || [])]) if (c.conflictOf) {
      c.conflictOf = [...new Set(c.conflictOf.map(resolve))];
      if (c.conflictAnswers) c.conflictAnswers = followMerges(c.conflictAnswers);
    }
    const cards = [...byId.values()].filter(n => n.kind === "q");
    for (const n of cards) {
      if (byId.get(n.parentId)?.kind === "preview") throw bad("Родитель вопроса не найден");
      const seen = new Set([n.id]);
      let p = n;
      while (p.parentId !== "root") {
        p = byId.get(p.parentId);
        if (!p || seen.has(p.id)) throw bad("Родитель не найден или обнаружен цикл");
        seen.add(p.id);
      }
      if (n.parentId !== "root") { n.area = p.area; delete n.prio; }
    }
    // Priorities: an explicit order must name every final main question; otherwise new mains go last.
    const mains = cards.filter(n => n.parentId === "root");
    if (order) {
      const named = order.map(id => refs.get(id) || resolve(id));
      if (new Set(named).size !== mains.length || named.length !== mains.length || !named.every(id => byId.get(id)?.parentId === "root")) throw bad("Порядок должен перечислять все главные вопросы");
      named.forEach((id, i) => { byId.get(id).prio = i + 1; });
    } else {
      let top = Math.max(0, ...mains.map(n => n.prio || 0));
      for (const n of mains) if (!n.prio) n.prio = ++top;
    }
    // The server counts answers itself: the model only checks its own work.
    const kept = new Set(cards.flatMap(n => [n.answer, ...(n.mergedFrom || []).map(m => m.answer)]));
    for (const n of qs()) if (n.answer && !kept.has(n.answer)) throw bad("Ответ пользователя потерян");
    const archiveDecisions = list(b.archiveDecisions, 100), restored = new Set();
    for (const decision of archiveDecisions) {
      const entry = S.archive.find(a => a.id === decision?.id);
      if (!entry || entry.resolution || restored.has(entry.id)) throw bad("Некорректное восстановление архива");
      restored.add(entry.id);
      if (decision.action === "restore") {
        const original = entry.node;
        if (!original || !["q", "idea"].includes(original.kind) || byId.has(original.id)) throw bad("Карточку нельзя восстановить");
        const node = structuredClone(original);
        node.parentId = decision.parentId || node.parentId;
        if (!byId.has(node.parentId) || node.parentId === node.id) throw bad("Родитель вопроса не найден");
        delete node.pending; delete node.discuss; delete node.analysis;
        byId.set(node.id, node);
      } else if (decision.action === "question") {
        const node = mkQ(decision.question, "root");
        if (!node) throw bad("Пустой вопрос");
        node.archiveSource = entry.id; byId.set(node.id, node);
      } else if (decision.action === "dismiss") {
        if (entry.reason === "missing-target" || !clean(decision.reason, 400)) throw bad("Некорректное восстановление архива");
      } else throw bad("Некорректное восстановление архива");
    }
    const nodes = preview.reconcile(S.nodes, [...byId.values()]);
    const assessments = list(b.assessments, 500), assessedIds = new Set();
    for (const a of assessments) {
      const n = nodes.find(n => n.id === a?.id);
      if (!n || n.kind !== "q" || !n.answer || n.obsolete || used.has(n.id) || assessedIds.has(n.id) || !audit.has(n.id) || !["ok", "weak", "gap", "verify"].includes(a.status) || !clean(a.verdict, 400)) throw bad("Некорректная оценка карточки");
      assessedIds.add(n.id); recordVerdict(n, a.status, clean(a.verdict, 400)); cover(nodes, n.id, a.coverage);
    }
    for (const n of [...nodes]) if (audit.has(n.id) && !n.obsolete && problemGrade(n.status) && !assessedIds.has(n.id)) {
      n.followup = { stage: "queued", causes: [schedulingCause("followup", "reread-audit", [n.id])] }; cover(nodes, n.id, b.audit.find(a => a.id === n.id)?.coverage);
    }
    const coverageAdded = nodes.length - byId.size;
    validateCoverageTree(S.nodes, nodes);
    reconcileLinks(S.nodes, nodes, merged);
    if (b.semantics !== undefined && (!Array.isArray(b.semantics) || b.semantics.length > 500 || new Set(b.semantics.map(x => x?.id)).size !== b.semantics.length)) throw bad("Некорректная семантика");
    for (const item of b.semantics || []) applySemantics(nodes, item.id, item, clean);
    validateLinks(nodes);
    for (const main of mains) boundBranch(subtree(nodes, main.id));
    let reserve = b.reserve === undefined ? S.reserve : b.reserve;
    if (reserve !== null && (!Array.isArray(reserve) || reserve.length > 100)) throw bad("Некорректный резерв");
    const consumed = add.filter(o => o.reserveId !== undefined).map(o => o.reserveId);
    if (new Set(consumed).size !== consumed.length || consumed.some(id => !S.reserve?.some(c => c.id === id))) throw bad("Кандидат резерва не найден");
    if (reserve) reserve = reserve.filter(c => !consumed.includes(c.id));
    if (reserve) reserve = reserveList(reserve, nodes);
    const brief = clean(b.brief, 6000) || S.brief;
    if (j.mode === "incremental") for (const original of qs()) {
      const final = nodes.find(n => n.id === original.id);
      if ((!final || JSON.stringify(evidenceNode(final)) !== JSON.stringify(evidenceNode(original))) && !audit.has(original.id)) throw bad("Изменённой карточке нужна проверка: " + original.id);
    }
    const changed = brief !== S.brief || JSON.stringify(nodes) !== JSON.stringify(S.nodes);
    const summary = clean(b.summary, 1000);
    if (changed) {
      // Without the running job, so restoring this copy cannot start the same rebuild again.
      atomicWrite(path.join(DIR, "state.before-reread.json"), JSON.stringify({ ...S, rereadJob: null }, null, 2));
      for (const [from, to] of merged) S.replacements[from] = to;
      S.nodes = preview.branchCopies(nodes); S.brief = brief;
      for (const idea of S.nodes.filter(n => n.kind === "idea" && (n.analysisStarted || n.reviewedAt))) queueIdea(idea, "reread");
      S.queue = S.queue.filter(e => !["answer", "discuss"].includes(e.type) || byId.has(e.id));
    }
    for (const decision of archiveDecisions) S.archive.find(a => a.id === decision.id).resolution = { id: decision.id, action: decision.action, ...(decision.reason ? { reason: clean(decision.reason, 400) } : {}), ...(decision.parentId ? { parentId: clean(decision.parentId, 80) } : {}), at: Date.now() };
    S.reserve = reserve; S.reserveRevision = reserve === null ? null : mapRevision();
    if (j.manual && S.deferredReview) {
      delete S.deferredReview.reread;
      if (!S.deferredReview.ids.length) delete S.deferredReview;
    }
    finish({ changed, summary, audit: [...audit.values()] });
    S.rereadSeen = Object.fromEntries(S.nodes.map(n => [n.id, digest(JSON.stringify(contextNode(n)))]));
    S.rereadChatCursor = get("root").chat?.at(-1)?.id || null;
    const changedAnswers = S.nodes.filter(n => n.answer && S.knowledgeSeen?.[n.id] !== digest(JSON.stringify(contextNode(n)))).length;
    if (!settings.knowledge.finishOnly && changedAnswers >= settings.knowledge.rereadThreshold) requestKnowledge("reread");
    save();
    if (changed) { writeSession(); pruneImages(); }
    return { ok: true, changed, closed: close.length, merged: merge.length, added: additions.length + coverageAdded, moved: move.length, removed: remove.length };
  }

  // Archived inputs keep their images as stored files: base64 never enters archive evidence or the journal.
  function archiveInput(action, reason) {
    const previous = action.retryOf && S.archive.find(a => a.actionId === action.retryOf && a.reason === reason && !a.resolution);
    if (previous) { previous.actionId = action.id; return; }
    const { images, ...input } = structuredClone(action.body);
    const files = (Array.isArray(images) ? images : []).flatMap(source => {
      if (typeof source === "string" && IMG_RE.test(source)) return [source];
      const data = Buffer.from(typeof source === "string" && source.startsWith("data:") ? source.slice(source.indexOf(",") + 1) : "", "base64"), ext = sniffImage(data);
      if (!ext || data.length > IMG_MAX) return [];
      const file = `${randomUUID()}.${ext}`; fs.mkdirSync(IMAGES, { recursive: true }); atomicWrite(path.join(IMAGES, file), data); return [file];
    });
    if (files.length) action.body.images = files;
    S.archive.push({ id: randomUUID(), at: Date.now(), reason, actionId: action.id, input: { ...input, ...(files.length ? { images: files } : {}) } });
  }
  // Failed-work snapshots are full map copies kept for diagnosis; resolved entries are history. Neither is reread evidence.
  function archiveEvidence() {
    const open = S.archive.filter(a => !a.resolution && a.reason !== "failed-work");
    const withPaths = a => a.input?.images ? { ...a, input: { ...a.input, images: a.input.images.map(f => path.join(IMAGES, f)) } } : a;
    return { archive: open.slice(-100).map(withPaths), archiveOmitted: Math.max(0, open.length - 100) };
  }
  // An image file kept for an archived input can be submitted again by name.
  const storedImage = name => typeof name === "string" && IMG_RE.test(name) && S.archive.some(a => a.input?.images?.includes(name)) && fs.existsSync(path.join(IMAGES, name));
  function validateAction(p, b) {
    if (!b || typeof b !== "object" || Array.isArray(b)) throw [400, "Некорректный JSON"];
    for (const key of ["id", "parentId", "conversationId"]) if (b[key] !== undefined && (typeof b[key] !== "string" || b[key].length > 80)) throw [400, "Некорректный ID действия"];
    if (["/api/idea", "/api/idea/edit"].includes(p) && clean(b.text, 3001).length > 3000) throw [400, "Нужен текст идеи до 3000 символов"];
    if (["/api/idea", "/api/question"].includes(p) && !/^[a-zA-Z0-9-]{1,80}$/.test(b.id || "")) throw [400, "Нужны текст и идентификатор запроса"];
    for (const [key, limit] of [["answer", 3000], ["message", 2000], ["quote", 400], ["text", 3000], ["q", 220]]) if (b[key] !== undefined) b[key] = clean(b[key], limit);
    const { images, ...rest } = b;
    if (JSON.stringify(rest).length > 100000) throw [413, "Слишком большой запрос"];
    if (b.actionId && S.actions.some(a => a.id === b.actionId)) return;
    if (p === "/api/preview/prepare" && b.sourceId === "root" && (!Array.isArray(b.branches) || !b.branches.length)) throw [400, "Выберите ветки превью"];
    if (p === "/api/question" && get(b.parentId) && !["root", "q", "idea"].includes(get(b.parentId).kind)) throw [404, "Вопрос не найден"];
    if (p === "/api/reread" && !qs().length && !waitingActions(S).some(a => a.route === "/api/question")) throw [400, "На карте пока нет вопросов"];
    if (["/api/answer", "/api/discuss", "/api/chatreset"].includes(p) && (typeof b.id !== "string" || !get(b.id) && !S.archive.some(a => a.node && a.node.id === b.id)) && !S.replacements[b.id]) throw [404, "Вопрос не найден"];
    if (p === "/api/answer" && get(b.id)?.kind !== "q" && get(b.id)) throw [404, "Вопрос не найден"];
    if (p === "/api/answer" && get(b.id)?.obsolete) throw [409, "Вопрос устарел. Обсудите его и попросите перечитать карту"];
    if (p === "/api/answer" && !b.answer) throw [400, "Пустой ответ"];
    if (p === "/api/question" && (!b.q || !b.id || !b.parentId) || ["/api/idea", "/api/idea/edit"].includes(p) && !b.text) throw [400, "Нужен текст"];
    if (["/api/discuss", "/api/chatreset"].includes(p) && b.id === "root" && b.conversationId !== undefined && !(S.projectConversations || [{ id: "main" }]).some(c => c.id === b.conversationId)) throw [404, "Разговор не найден"];
    if (p === "/api/discuss") {
      if (b.images !== undefined && (!Array.isArray(b.images) || b.images.length > IMG_COUNT)) throw [400, "Можно вставить не больше 4 картинок"];
      if (!b.message && !b.quote && !b.images?.length) throw [400, "Пустое сообщение"];
      for (const source of b.images || []) {
        if (storedImage(source)) continue;
        const data = Buffer.from(typeof source === "string" && source.startsWith("data:") ? source.slice(source.indexOf(",") + 1) : "", "base64");
        if (!sniffImage(data) || data.length > IMG_MAX) throw [400, "Неподдерживаемый формат картинки"];
      }
    }
    if (p === "/api/idea/delete" && b.confirm !== true) throw [400, "Подтвердите удаление всей ветки идеи"];
  }
  // A blocked knowledge job waits for the user (clarification answers, retry or skip): it must not stall admitted actions.
  const underlyingWork = () => S.queue.length || S.specJob || S.rereadJob || S.knowledgeJob && S.knowledgeJob.stage !== "blocked" || S.reevaluation || S.questionRequests.length || S.morePending || S.finishPending || S.nodes.some(n => n.pending || n.discuss || n.analysis || n.job || n.followup?.stage === "queued" || n.followup?.stage === "thinking");
  // Reserve the boundary action before draining checks. Late input cannot enter
  // a spec snapshot or move ahead of finish while a review is in progress.
  function drainParents() {
    const pending = S.deferredReview;
    if (!pending || S.reevaluation) return;
    const ids = pending.ids.filter(id => get(id)?.kind === "q" && get(id).answer && !get(id).obsolete);
    if (ids.length) S.reevaluation = { ids, causes: pending.causes.filter(c => c.kind === "reevaluate") };
    else if (!pending.reread) delete S.deferredReview;
  }
  function beginDeferredReview(action) {
    if (!S.deferredReview || !["/api/spec", "/api/finish"].includes(action.route)) return false;
    drainParents();
    if (S.deferredReview?.reread) requestReread(true);
    if (!S.reevaluation && !S.rereadJob) return false;
    action.reviewFirst = true;
    return true;
  }
  function completeActions() {
    if (underlyingWork()) return;
    for (const a of activeActions(S)) {
      if (a.reviewFirst) {
        if (beginDeferredReview(a)) return;
        delete a.reviewFirst;
        try {
          if (a.afterReview) {
            a.resume = a.afterReview;
            delete a.afterReview;
            resumeAction(a);
          } else actionRoute(a.route, a.body, { capture: (code, body) => {
            if (code >= 400) throw [code, body.error];
            a.result = body;
          } });
        } catch (error) {
          failActive(error[1] || error.message);
          return;
        }
        if (underlyingWork()) return;
      }
      a.status = "done"; a.completedAt = Date.now();
      if (a.route === "/api/finish") { S.actionPaused = true; S.finishBoundary = a.sequence; delete S.finishHold; }
      // The archived input of a vanished target is settled once a retry of that action has run.
      for (let origin = a; origin?.retryOf;) {
        origin = S.actions.find(x => x.id === origin.retryOf);
        for (const entry of S.archive) if (origin && entry.actionId === origin.id && entry.reason === "missing-target" && !entry.resolution) entry.resolution = { id: entry.id, action: "retried", actionId: a.id, at: Date.now() };
      }
    }
  }
  function failActive(error) {
    for (const a of activeActions(S)) { a.status = "failed"; a.error = clean(error, 1000); a.completedAt = Date.now(); }
  }
  function abandonAction(error, failedState = S, failedWork = currentWork) {
    const capturedFollowup = failedWork?.type === "followup" && failedWork.capturedForSpec;
    const n = (capturedFollowup ? failedState.specJob?.gradingNodes : failedState.nodes)?.find(n => n.id === failedWork?.id);
    // Legacy internal work needs a durable problem receipt with the same retry path as user actions.
    if (failedWork?.type === "followup" && !activeActions(S).length) {
      const body = { id: failedWork.id };
      S.actions.push({ id: randomUUID(), sequence: S.actions.length + 1, route: "/api/followup", body, internal: true,
        hash: digest(JSON.stringify(["/api/followup", body])), status: "running", at: Date.now(), dependencies: [] });
    }
    let messages = n?.chat || [];
    const conversationId = n?.discussConversation || messages.at(-1)?.conversationId || "main";
    if (n?.kind === "root") messages = messages.filter(m => (m.conversationId || "main") === conversationId);
    let start = messages.length; while (start && messages[start - 1].from === "user") start--;
    const reviewIds = [...new Set([...(failedState.reevaluation?.ids || []), ...(failedState.reevaluation?.remaining || [])])];
    const dependencies = [];
    for (const node of failedState.nodes) if (node.followup && !(failedWork?.type === "followup" && failedWork.id === node.id)) dependencies.push({ type: "followup", id: node.id });
    if (failedState.rereadJob && failedWork?.type !== "reread") dependencies.push({ type: "reread" });
    if (reviewIds.length && failedWork?.type !== "reevaluate") dependencies.push({ type: "reevaluate", ids: reviewIds });
    for (const node of failedState.nodes) {
      if (node.analysis && !(failedWork?.type === "idea" && failedWork.id === node.id)) dependencies.push({ type: "idea", id: node.id, ideaReason: node.analysis.reason });
      if (node.discuss && !(failedWork?.type === "discuss" && failedWork.id === node.id)) {
        const conversationId = node.discussConversation || node.chat?.at(-1)?.conversationId || "main";
        const chat = (node.chat || []).filter(m => node.kind !== "root" || (m.conversationId || "main") === conversationId);
        let at = chat.length; while (at && chat[at - 1].from === "user") at--;
        dependencies.push({ type: "discuss", id: node.id, conversationId, messageIds: node.discussMessageIds || chat.slice(at).map(m => m.id) });
      }
    }
    for (const dependency of dependencies) dependency.causes = structuredClone(traceJob(dependency, failedState)?.causes || [{ kind: "unknown" }]);
    for (const a of activeActions(S)) a.resume = {
      causes: structuredClone(traceJob(failedWork, failedState)?.causes || [{ kind: "unknown" }]),
      type: failedWork?.type || S.queue[0]?.type, id: failedWork?.id, answer: n?.pending?.answer,
      question: failedState.questionRequests.find(j => j.id === failedWork?.id),
      messageIds: n?.discussMessageIds || messages.slice(start).map(m => m.id), conversationId,
      ids: reviewIds, dependencies, ideaReason: n?.analysis?.reason, reason: failedState.knowledgeJob?.reason,
      operation: failedState.knowledgeJob?.operation, finishPending: failedState.finishPending,
      ...(capturedFollowup ? { capturedForSpec: true, specJob: structuredClone(failedState.specJob) } : {})
    };
    const owned = activeActions(S).length > 0;
    failActive(error);
    S.archive.push({ id: randomUUID(), at: Date.now(), reason: "failed-work", event: currentWork && structuredClone(currentWork), nodes: structuredClone(S.nodes) });
    for (const task of S.actionTasks || []) if (task.status === "running" && (owned || task.id === currentWork?.token)) { task.status = "failed"; task.error = clean(error, 1000); }
    if (!owned) {
      const { type, id } = currentWork || {};
      S.queue = S.queue.filter(e => e.type !== type || e.id !== id);
      const n = get(id);
      if (type === "followup" && n) { n.followup = { stage: "blocked", error: clean(error, 1000) }; }
      if (type === "answer" && n) delete n.pending;
      if (type === "discuss" && n) delete n.discuss;
      if (type === "idea" && n) delete n.analysis;
      if (type === "preview" && n) delete n.job;
      if (type === "question") S.questionRequests = S.questionRequests.filter(j => j.id !== id);
      const field = { spec: "specJob", reread: "rereadJob", knowledge: "knowledgeJob", reevaluate: "reevaluation", more: "morePending", finish: "finishPending" }[type];
      if (field) S[field] = null;
      if (S.specJob?.waiting.includes(id)) { S.specJob = null; S.specError = clean(error, 1000); S.queue = S.queue.filter(e => e.type !== "spec"); }
      return;
    }
    S.queue = []; S.specJob = null; S.rereadJob = null; S.knowledgeJob = null; S.reevaluation = null; S.questionRequests = [];
    S.morePending = false; S.finishPending = false;
    for (const n of S.nodes) { if (n.followup) n.followup = { stage: "blocked", error: clean(error, 1000) }; delete n.pending; delete n.discuss; delete n.analysis; delete n.job; }
  }
  function publicActions() {
    const waiting = waitingActions(S), running = activeActions(S);
    const internal = S.queue.filter(e => !running.some(a => a.route === "/api/" + e.type && (!e.id || a.body.id === e.id)));
    if (S.reevaluation && currentWork?.type !== "reevaluate") internal.push({ type: "reevaluate" });
    return { paused: S.actionPaused || !!S.finishHold && !activeActions(S).length && !executableActions(S).length, held: waitingActions(S).length - executableActions(S).length, waiting: waiting.length + internal.length, slots: waiting.length,
      effects: waiting.filter(a => !a.resume).map(a => ({ actionId: a.id, type: a.route.slice(5), at: a.at, input: Object.fromEntries(["id", "parentId", "sourceId", "conversationId", "message", "quote", "about", "answer", "text", "q", "request", "policy"].filter(k => typeof a.body[k] === "string").map(k => [k, a.body[k]])), images: a.route === "/api/discuss" ? (a.body.images || []).map((_, i) => `action:${a.id}:${i}`) : [] })),
      actions: S.actions.filter(a => !a.retriedBy && ["queued", "running", "failed", "needs-decision"].includes(a.status)).map(a => ({ id: a.id, sequence: a.sequence, type: a.route.slice(5), target: a.body.id, conversationId: a.body.conversationId || "main", text: a.body.message || a.body.answer || a.body.text || a.body.q || "", status: a.status, error: a.error && t(a.error), group: a.group })), internal };
  }
  function advanceActions(localOnly = false) {
    if (!actionsEnabled) return;
    completeActions();
    if (underlyingWork() || S.actionPaused) return;
    while (waitingActions(S).length && !underlyingWork() && !S.actionPaused) {
      let next = executableActions(S)[0];
      if (!next) break;
      const window = processingWindow(S, executableActions(S));
      clearTimeout(processingTimer);
      processingTimer = null;
      if (window?.remainingSeconds) {
        processingTimer = setTimeout(() => { processingTimer = null; pump(); }, Math.max(1, window.until - Date.now()));
        processingTimer.unref();
        break;
      }
      if (window) { S.processingReleasedThrough = window.through; save(); }
      // A prerequisite retried to the tail runs before the action that depends on it.
      for (const seen = new Set([next.id]);;) {
        const pending = next.dependencies.map(id => { let a = S.actions.find(x => x.id === id); while (a?.retriedBy) a = S.actions.find(x => x.id === a.retriedBy); return a; }).find(a => a?.status === "queued" && !seen.has(a.id));
        if (!pending) break;
        seen.add(pending.id); next = pending;
      }
      if (localOnly && !["/api/chatreset", "/api/idea/delete", "/api/spec-migrate", "/api/preview/save", "/api/preview/restore", "/api/preview/policy", "/api/preview/delete"].includes(next.route)) break;
      // A retried prerequisite may cross the hold; adjacent late inputs may not.
      const eligible = new Set(executableActions(S).map(a => a.id));
      const group = actionGroup(S, next, a => a === next || eligible.has(a.id) && (!S.processing.delaySeconds || a.sequence <= (S.processingReleasedThrough || 0)));
      const first = group[0];
      const latest = id => { let a = S.actions.find(x => x.id === id); while (a?.retriedBy) a = S.actions.find(x => x.id === a.retriedBy); return a; };
      if (first.dependencies.some(id => { const a = latest(id); return a?.status === "failed" || a?.status === "cancelled" && a.cancelledFrom !== "needs-decision"; })) {
        first.status = "failed"; first.error = "Не выполнена предпосылка действия"; first.completedAt = Date.now(); save(); continue;
      }
      const before = structuredClone(S);
      transaction = true;
      try {
        if (first.route === "/api/answer" && group.length > 1) {
          for (const a of group.slice(0, -1)) { a.status = "superseded"; a.supersededBy = group.at(-1).id; a.completedAt = Date.now(); }
        }
        for (const a of group.filter(a => a.status === "queued")) {
          a.status = "running"; a.startedAt = Date.now(); a.group = first.id;
          // Any finish that starts without a boundary (a retry after Continue) forms one.
          if (a.route === "/api/finish" && !S.finishHold) S.finishHold = a.sequence;
          const body = structuredClone(a.body);
          if (a.route === "/api/question" && body.parentId && !get(body.parentId)) {
            archiveInput(a, "missing-target"); a.status = "needs-decision"; a.error = "Карточка исчезла. Данные сохранены в архиве"; continue;
          }
          // Sequential edits of one idea: later queued edits were based on the revision their predecessors produced.
          if (a.route === "/api/idea/edit" && get(body.id)) {
            let origin = a; while (origin.retryOf) origin = S.actions.find(x => x.id === origin.retryOf) || { at: origin.at };
            const earlier = S.actions.filter(x => x.route === "/api/idea/edit" && x.body.id === body.id && x.status === "done" && x.completedAt >= origin.at && x.revisionChanged).length;
            if (body.revision + earlier === get(body.id).revision) body.revision = get(body.id).revision;
          }
          if (body.id && !get(body.id) && ["/api/answer", "/api/discuss", "/api/idea/edit", "/api/idea/delete", "/api/chatreset"].includes(a.route)) {
            const visited = new Set(); let target = body.id;
            while (S.replacements[target] && !visited.has(target)) { visited.add(target); target = S.replacements[target]; }
            if (get(target) && ["/api/answer", "/api/discuss"].includes(a.route)) { body.id = target; a.redirectedTo = target; }
            else {
              archiveInput(a, "missing-target");
              a.status = "needs-decision"; a.error = "Карточка исчезла. Данные сохранены в архиве"; continue;
            }
          }
          // Clarifications can cross a failed finish hold. Recheck their edits
          // before resuming the exact extraction (or the user's explicit skip).
          if ((!a.resume || ["spec", "knowledge", "finish"].includes(a.resume.type)) && beginDeferredReview(a)) {
            if (a.resume) a.afterReview = structuredClone(a.resume);
            continue;
          }
          if (a.resume) { resumeAction(a); continue; }
          const revisionBefore = a.route === "/api/idea/edit" ? get(body.id)?.revision : undefined;
          actionRoute(a.route, body, { capture: (code, result) => { if (code >= 400) throw [code, result.error]; a.result = result; } });
          if (a.route === "/api/idea/edit") a.revisionChanged = get(body.id)?.revision !== revisionBefore;
          // The recorded message owns the image files: keep their names, not megabytes of base64, in the permanent journal.
          if (a.route === "/api/discuss" && a.body.images?.length) a.body.images = get(body.id)?.chat?.at(-1)?.images || [];
        }
        completeActions();
      } catch (e) {
        S = before;
        for (const a of S.actions.filter(a => group.some(g => g.id === a.id))) { a.status = "failed"; a.error = clean(e[1] || e.message || e, 1000); a.completedAt = Date.now(); }
      } finally { transaction = false; }
      save();
    }
  }
  const failedKnowledge = () => [...S.actions].reverse().find(a => a.status === "failed" && !a.retriedBy && a.resume?.type === "knowledge");
  function queueRetry(old, actionId, skipKnowledge = false) {
    if (old.retriedBy) return S.actions.find(a => a.id === old.retriedBy);
    // Work that failed at the agent shares one resume record. A group stopped before that (vanished card, rejected reducer)
    // has none: every unfinished member keeps its own input and gets its own tail retry.
    const members = old.resume || !old.group ? [old] : S.actions.filter(a => a === old || a.group === old.group && !a.retriedBy && ["failed", "needs-decision"].includes(a.status));
    if (waitingActions(S).length + members.length > 20) throw [429, "В очереди уже 20 действий"];
    const latest = id => { let found = id; for (const a of S.actions) if (a.retryOf === found) found = a.id; return found; };
    let result = old;
    for (const member of members) {
      const next = acceptAction(S, member.route, { ...member.body, actionId: member === old ? actionId : undefined });
      if (member === old) result = next;
      if (next === member) continue;
      for (const a of S.actions) if (a.id === member.id || old.resume && old.group && a.group === old.group) a.retriedBy = next.id;
      next.retryOf = member.id;
      if (member.route === "/api/finish" && !S.finishHold && !S.actionPaused) S.finishHold = next.sequence;
      if (member.reviewFirst) next.reviewFirst = true;
      if (member.afterReview) next.afterReview = structuredClone(member.afterReview);
      if (member.resume) next.resume = { ...structuredClone(member.resume), ...(skipKnowledge ? { skipKnowledge: true } : {}) };
      // A finish or its retried prerequisite must not acquire dependencies on held late input.
      const origin = action => { while (action?.retryOf) action = S.actions.find(a => a.id === action.retryOf); return action; };
      const bounded = S.finishHold && (member.route === "/api/finish" || origin(member)?.sequence < S.finishHold);
      const dependencies = [...next.dependencies, ...member.dependencies];
      next.dependencies = [...new Set(dependencies.filter(id => !bounded || origin(S.actions.find(a => a.id === id))?.sequence < S.finishHold).map(latest))];
    }
    return result;
  }
  function resumeAction(action) {
    const r = action.resume, n = get(r.id);
    if (r.operation) memory.reconcile(r.operation);
    if (r.finishPending) S.finishPending = true;
    if (r.type === "knowledge" && r.skipKnowledge) S.knowledgeResult = { status: "skipped", at: Date.now() };
    else if (r.type === "knowledge") requestKnowledge(r.reason || "import");
    else if (r.type === "reread") requestReread(true);
    else if (r.type === "spec") { S.specJob = captureSpec(); S.queue.push({ type: "spec" }); }
    else if (r.type === "followup") {
      if (r.capturedForSpec) { S.specJob = structuredClone(r.specJob); recoverSpec(); }
      else if (n && !n.obsolete) n.followup = { stage: "queued", causes: n.followup?.causes };
    }
    else if (r.type === "reevaluate") S.reevaluation = { ids: r.ids || [] };
    else if (r.type === "more") { S.morePending = true; S.queue.push({ type: "more" }); }
    else if (r.type === "finish") { S.finishPending = true; requestKnowledge("finish"); }
    else if (r.type === "question") { S.questionRequests.push({ ...r.question, stage: "queued", token: null }); S.queue.push({ type: "question", id: r.id }); }
    else {
      if (!n) throw [404, "Вопрос не найден"];
      if (r.type === "answer") { n.pending = { answer: r.answer, stage: "queued", at: Date.now() }; S.queue.push({ type: "answer", id: n.id }); }
      else if (r.type === "discuss") {
        if (!r.messageIds.length || r.messageIds.some(id => !n.chat?.some(m => m.id === id))) throw [409, "Карточка исчезла. Данные сохранены в архиве"];
        n.discussMessageIds = r.messageIds; n.discussConversation = r.conversationId; n.discuss = "queued"; S.queue.push({ type: "discuss", id: n.id });
      } else if (r.type === "idea") queueIdea(n, r.ideaReason || "manual");
      else if (r.type === "preview") actionRoute(action.route, action.body, { capture: (code, result) => { if (code >= 400) throw [code, result.error]; } });
      else throw [409, "Нет ошибки для повтора"];
    }
    const resumedJob = traceJob(r);
    if (resumedJob) {
      resumedJob.causes = structuredClone(r.causes || [{ kind: "unknown" }]);
      addCause(resumedJob, { ...schedulingCause(r.type, "retry", r.id ? [r.id] : r.ids || []), retryOf: action.retryOf });
    }
    for (const dependency of r.dependencies || []) resumeAction({ ...action, resume: dependency });
    if (r.finishPending && !S.queue.some(e => e.type === "finish")) S.queue.push({ type: "finish" });
  }
  function actionRoute(p, b, res) {
      if (p.startsWith("/api/preview/")) {
        if (rereadThinking()) throw [409, "Дождитесь завершения перечитывания"];
        return send(res, 200, preview.route("POST", p, b));
      }
      if (p === "/api/locale") {
        let next; try { next = locale(b); } catch (e) { return send(res, 400, { error: e.message }); }
        S.locale = next; save(); writeSession(); return send(res, 200, { ok: true, language: next.language });
      }

      if (["/api/idea/analyze", "/api/idea/edit", "/api/idea/delete"].includes(p)) {
        const n = get(b.id);
        if (!n || n.kind !== "idea") return send(res, 404, { error: "Идея не найдена" });
        if (p === "/api/idea/delete") {
          if (b.confirm !== true) return send(res, 400, { error: "Подтвердите удаление всей ветки идеи" });
          if (ideaBusy(n.id)) return send(res, 409, { error: "Дождитесь завершения работы с веткой идеи" });
          const ids = new Set(subtree(S.nodes, n.id).map(x => x.id));
          S.nodes = reconcileLinks(S.nodes, preview.reconcile(S.nodes, S.nodes.filter(x => !ids.has(x.id)).map(x => ({ ...x })))); S.queue = S.queue.filter(e => !ids.has(e.id));
          save(); pruneImages(); return send(res, 200, { ok: true });
        }
        if (p === "/api/idea/edit") {
          const text = clean(b.text, 3001);
          if (!text || text.length > 3000) return send(res, 400, { error: "Нужен текст идеи до 3000 символов" });
          if (b.revision !== n.revision) return send(res, 409, { error: "Идея изменена в другой вкладке. Откройте её заново" });
          if (text === n.text) return send(res, 200, { ok: true });
          n.text = text; n.q = clean(text, 220); n.revision++; n.semanticsStale = true;
          queueIdea(n, "edit");
          // A full reread or answer delivery may have depended on the old premise.
          if (rereadThinking()) recoverReread();
          for (const q of subtree(S.nodes, n.id)) if (q.pending?.stage === "thinking") {
            q.pending.stage = "queued"; delete q.pending.token;
            if (!S.queue.some(e => e.type === "answer" && e.id === q.id)) S.queue.unshift({ type: "answer", id: q.id });
          }
          for (const q of subtree(S.nodes, n.id)) if (q.discuss === "thinking") {
            q.discuss = "queued"; delete q.discussToken;
            if (!S.queue.some(e => e.type === "discuss" && e.id === q.id)) S.queue.unshift({ type: "discuss", id: q.id });
          }
          if (S.specJob?.nodes.some(x => x.id === n.id)) {
            S.specJob.stage = "refresh"; S.specJob.token = null; S.specJob.waiting = []; S.specJob.ideaWaiting = []; S.specJob.reviewIds = []; delete S.specJob.ideaWork; delete S.specJob.reviewWork;
            if (!S.queue.some(e => e.type === "spec")) S.queue.push({ type: "spec" });
          }
        } else {
          if (rereadLocked()) return send(res, 409, { error: "Дождитесь завершения перечитывания" });
          if (!n.analysis) queueIdea(n, "manual");
        }
        save(); pump(); return send(res, 200, { ok: true });
      }
      if (p === "/api/idea") {
        const text = clean(b.text, 3001), requestId = clean(b.id, 81);
        if (!text || text.length > 3000 || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId)) return send(res, 400, { error: "Нужны текст идеи до 3000 символов и идентификатор запроса" });
        const existing = S.nodes.find(n => n.requestId === requestId) || S.questionRequests.find(j => j.id === requestId);
        if (existing) {
          if (existing.kind !== "idea" || existing.text !== text) return send(res, 409, { error: "Идентификатор уже использован" });
          return send(res, 200, { ok: true, id: existing.id });
        }
        if (rereadLocked()) return send(res, 409, { error: "Карта перестраивается. Прикрепить идею можно будет после перечитывания" });
        const idea = { id: uid(), parentId: "root", kind: "idea", text, q: clean(text, 220), area: t("Идея"), revision: 1, status: "open", verdict: null, chat: [], requestId };
        S.nodes.push(idea); queueIdea(idea, "created"); save(); pump(); return send(res, 200, { ok: true, id: idea.id });
      }
      if (p === "/api/answer") {
        const n = get(b.id); const answer = clean(b.answer, 3000);
        if (!n || n.kind !== "q") return send(res, 404, { error: "Вопрос не найден" });
        if (n.obsolete) return send(res, 409, { error: "Вопрос устарел. Обсудите его и попросите перечитать карту" });
        if (!answer) return send(res, 400, { error: "Пустой ответ" });
        boundBranch(subtree(S.nodes, n.id));
        if (specLocked(n.id)) return send(res, 409, { error: "Ответ включён в запрос спеки. Дождитесь его оценки, затем измените ответ" });
        if (n.pending && n.pending.stage === "thinking") return send(res, 409, { error: "Агент уже разбирает ответ на этот вопрос" });
        if (rereadLocked()) return send(res, 409, { error: "Карта перестраивается. Ответить можно будет после перечитывания" });
        const edited = !!n.answer && n.answer !== answer, queued = !!n.pending;
        n.pending = { answer, stage: "queued", at: Date.now() }; n.semanticsStale = true;
        if (queued) {
          if (!edited) dropEdit(n.id);
          save(); if (edited && !settings.session.deferReview) requestReread(false, n.id);
          return send(res, 200, { ok: true });
        }
        enqueue({ type: "answer", id: n.id });
        // Another card may have been closed by the old text; only a rebuild can change other branches.
        if (edited && !settings.session.deferReview) requestReread(false, n.id);
        return send(res, 200, { ok: true });
      }
      if (p === "/api/discuss/read") {
        const n = get(clean(b.id, 80)), m = n?.chat?.find(m => m.id === clean(b.messageId, 80) && m.from === "claude");
        if (!m) return send(res, 404, { error: "Сообщение не найдено" });
        if (!m.readAt) { m.readAt = Date.now(); save(); }
        return send(res, 200, { ok: true });
      }
      if (p === "/api/conversations") {
        const conversations = S.projectConversations || [{ id: "main" }];
        if (conversations.length >= 100) return send(res, 400, { error: "Слишком много разговоров" });
        const conversation = { id: randomUUID() };
        S.projectConversations = [...conversations, conversation]; save();
        return send(res, 200, conversation);
      }
      if (p === "/api/discuss") {
        const n = get(b.id); const text = clean(b.message, 2000), quote = clean(b.quote, 400), about = ["verdict", "question"].includes(b.about) ? b.about : "option";
        if (!n) return send(res, 404, { error: "Вопрос не найден" });
        const conversationId = n.kind === "root" ? clean(b.conversationId === undefined ? "main" : b.conversationId, 80) : null;
        if (n.kind === "root" && !(S.projectConversations || [{ id: "main" }]).some(c => c.id === conversationId)) return send(res, 404, { error: "Разговор не найден" });
        if (conversationId && n.discuss && (n.chat?.at(-1)?.conversationId || "main") !== conversationId) return send(res, 409, { error: "Дождитесь ответа агента" });
        const sources = b.images ?? [];
        if (!Array.isArray(sources)) return send(res, 400, { error: "Неподдерживаемый формат картинки" });
        if (!text && !quote && !sources.length) return send(res, 400, { error: "Пустое сообщение" });
        if (n.discuss === "thinking") return send(res, 409, { error: "Агент уже отвечает в обсуждении этого вопроса" });
        if (rereadThinking()) return send(res, 409, { error: "Карта перестраивается. Отправить сообщение можно будет после перечитывания" });
        if ((n.chat || []).filter(m => !conversationId || (m.conversationId || "main") === conversationId).length >= 100) return send(res, 400, { error: "Обсуждение слишком длинное" });
        if (sources.length > IMG_COUNT) return send(res, 400, { error: "Можно вставить не больше 4 картинок" });
        const stored = sources.filter(storedImage);
        const decoded = sources.filter(s => !storedImage(s)).map(s => { const data = Buffer.from(typeof s === "string" && s.startsWith("data:") ? s.slice(s.indexOf(",") + 1) : "", "base64"); return { data, ext: sniffImage(data) }; });
        if (decoded.some(x => !x.ext)) return send(res, 400, { error: "Неподдерживаемый формат картинки" });
        if (decoded.some(x => x.data.length > IMG_MAX)) return send(res, 400, { error: "Картинка больше 8 МБ" });
        const images = [...stored, ...decoded.map(x => { const file = `${randomUUID()}.${x.ext}`; fs.mkdirSync(IMAGES, { recursive: true }); atomicWrite(path.join(IMAGES, file), x.data); return file; })];
        const messageIds = n.discuss ? n.discussMessageIds || [] : [];
        delete n.discussError;
        n.semanticsStale = true;
        n.chat = [...(n.chat || []), { id: randomUUID(), from: "user", ...(conversationId ? { conversationId } : {}), text, ...(quote ? { quote, about } : {}), ...(images.length ? { images } : {}), at: Date.now() }];
        n.discussMessageIds = [...messageIds, n.chat.at(-1).id]; n.discussConversation = conversationId;
        if (n.discuss) { save(); return send(res, 200, { ok: true }); }
        n.discuss = "queued"; enqueue({ type: "discuss", id: n.id }); return send(res, 200, { ok: true });
      }
      if (p === "/api/chatreset") {
        const n = get(b.id);
        if (!n) return send(res, 404, { error: "Вопрос не найден" });
        if (n.discuss === "thinking") return send(res, 409, { error: "Агент сейчас отвечает в обсуждении — сбросить можно после ответа" });
        if (rereadThinking()) return send(res, 409, { error: "Карта перестраивается. Сбросить чат можно будет после перечитывания" });
        const conversationId = n.kind === "root" ? clean(b.conversationId === undefined ? "main" : b.conversationId, 80) : null;
        if (n.kind === "root" && !(S.projectConversations || [{ id: "main" }]).some(c => c.id === conversationId)) return send(res, 404, { error: "Разговор не найден" });
        if (conversationId && n.discuss && (n.chat?.at(-1)?.conversationId || "main") !== conversationId) return send(res, 409, { error: "Дождитесь ответа агента" });
        if (conversationId) n.chat = (n.chat || []).filter(m => (m.conversationId || "main") !== conversationId);
        else delete n.chat;
        n.semanticsStale = true; delete n.discussError; n.discuss = null; S.queue = S.queue.filter(e => !(e.type === "discuss" && e.id === n.id)); save(); pruneImages();
        return send(res, 200, { ok: true });
      }
      if (p === "/api/cancel") {
        const n = get(b.id);
        if (specLocked(b.id)) return send(res, 409, { error: "Ответ включён в запрос спеки. Дождитесь его оценки" });
        if (n && n.pending && n.pending.stage === "queued") {
          n.pending = null; S.queue = S.queue.filter(e => !(e.type === "answer" && e.id === n.id));
          dropEdit(n.id);
          save();
        }
        return send(res, 200, { ok: true });
      }
      if (p === "/api/more") { if (!S.morePending) { S.morePending = true; enqueue({ type: "more" }); } return send(res, 200, { ok: true }); }
      if (p === "/api/reread") {
        if (!qs().length) return send(res, 400, { error: "На карте пока нет вопросов" });
        requestReread(true); return send(res, 200, { ok: true });
      }
      if (p === "/api/question") {
        const parent = get(b.parentId), q = clean(b.q, 220), id = clean(b.id, 80);
        if (!parent || !["root", "q", "idea"].includes(parent.kind)) return send(res, 404, { error: "Вопрос не найден" });
        if (!q || !/^[a-zA-Z0-9-]{1,80}$/.test(id)) return send(res, 400, { error: "Нужны текст и идентификатор запроса" });
        const existing = S.questionRequests.find(j => j.id === id) || S.nodes.find(n => n.requestId === id);
        if (existing) {
          if (existing.kind === "idea" || existing.parentId !== parent.id || existing.q !== q) return send(res, 409, { error: "Идентификатор уже использован" });
          return send(res, 200, { ok: true, id });
        }
        if (rereadLocked()) return send(res, 409, { error: "Карта перестраивается. Добавить вопрос можно будет после перечитывания" });
        if (S.questionRequests.some(j => j.parentId === parent.id)) return send(res, 409, { error: "Собственный вопрос уже готовится" });
        if (S.questionRequests.length >= 20) return send(res, 400, { error: "Слишком много ожидающих вопросов" });
        S.questionRequests.push({ id, parentId: parent.id, q, stage: "queued", at: Date.now() });
        enqueue({ type: "question", id }); return send(res, 200, { ok: true, id });
      }
      if (p === "/api/knowledge-retry" && !S.knowledgeJob && failedKnowledge()) {
        const next = queueRetry(failedKnowledge()); save(); pump(); return send(res, 200, { ok: true, queued: true, actionId: next.id });
      }
      if (p === "/api/knowledge-skip" && !S.knowledgeJob && failedKnowledge()?.resume.finishPending) {
        const next = queueRetry(failedKnowledge(), undefined, true); save(); pump(); return send(res, 200, { ok: true, queued: true, actionId: next.id });
      }
      if (p === "/api/knowledge-retry") {
        if (!S.knowledgeJob || S.knowledgeJob.stage !== "blocked") throw [409, "Нет ошибки сохранения знаний"];
        memory.reconcile(S.knowledgeJob.operation); S.knowledgeJob.operation = randomUUID(); S.knowledgeJob.stage = "queued"; requestKnowledge(S.knowledgeJob.reason); save(); pump(); return send(res, 200, { ok: true });
      }
      if (p === "/api/knowledge-skip") {
        if (!S.finishPending || !S.knowledgeJob || S.knowledgeJob.stage !== "blocked") throw [409, "Нет ошибки сохранения знаний"];
        let recoveryWarning;
        try { memory.reconcile(S.knowledgeJob.operation); } catch (error) { recoveryWarning = knowledgeError(error); }
        S.knowledgeJob = null; S.queue = S.queue.filter(e => e.type !== "knowledge");
        S.knowledgeResult = { status: "skipped", at: Date.now(), ...(recoveryWarning ? { error: recoveryWarning } : {}) }; save(); pump(); return send(res, 200, { ok: true });
      }
      if (p === "/api/spec-migrate") {
        const result = memory.migrateSpec(S, NAME); S.specFile = result.path; S.specDigest = result.version || S.specDigest; save(); return send(res, 200, { ok: true, ...result });
      }
      if (p === "/api/knowledge-import") {
        requestKnowledge("import"); save(); pump(); return send(res, 200, { ok: true });
      }
      if (p === "/api/finish") {
        if (S.nodes.some(n => !n.obsolete && n.followup?.stage === "blocked")) throw [409, "Сначала завершите проверку пробелов"]; if (!S.finishPending) { S.finishPending = true; if (!S.knowledgeJob) S.knowledgeResult = null; requestKnowledge("finish"); cancelStoppedReread(); enqueue({ type: "finish" }); } return send(res, 200, { ok: true }); }
      if (p === "/api/spec") {
        if (S.nodes.some(n => !n.obsolete && n.followup?.stage === "blocked")) throw [409, "Сначала завершите проверку пробелов"];
        // A snapshot taken now would freeze the map from before the rebuild.
        if (rereadThinking()) return send(res, 409, { error: "Карта перестраивается. Создать спеку можно будет после перечитывания" });
        if (!S.specJob) {
          const migrated = memory.migrateSpec(S, NAME); S.specFile = migrated.path; S.specDigest = migrated.version || S.specDigest;
          S.specError = null;
          S.specJob = captureSpec();
          enqueue({ type: "spec" });
        }
        return send(res, 200, { ok: true, path: S.specFile });
      }
    return send(res, 404, { error: "not found" });
  }

  function send(res, code, body, type = "application/json; charset=utf-8") {
    if (res.capture) { res.capture(code, body); return; }
    if (res.destroyed) return;
    if (body && typeof body === "object" && typeof body.error === "string") body = { ...body, error: t(body.error) };
    res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  }
  const readBody = (req, max = 1e6) => new Promise((ok, fail) => {
    // Bodies with images span many chunks: decode as a stream so a split multibyte character survives.
    req.setEncoding("utf8");
    let s = ""; req.on("data", d => { s += d; if (s.length > max) { fail([413, "Слишком большой запрос"]); req.destroy(); } });
    req.on("end", () => { try { ok(s ? JSON.parse(s) : {}); } catch { fail([400, "Некорректный JSON"]); } });
  });

  let port = Number(opt("port", 4777));
  const server = http.createServer(async (req, res) => {
    try {
      const host = (req.headers.host || "").split(":")[0];
      if (!["127.0.0.1", "localhost"].includes(host)) return send(res, 403, { error: "forbidden host" });
      const url = new URL(req.url, "http://x");
      const p = url.pathname;
      if (req.method === "GET" && (p === "/" || p === "/index.html")) return send(res, 200, page(fs.readFileSync(path.join(HERE, "ui.html"), "utf8"), S.locale, await doubleClickTime()), "text/html; charset=utf-8");
      if (!p.startsWith("/api/")) return send(res, 404, { error: "not found" });
      if (req.headers["x-grill"] !== "1") return send(res, 403, { error: "missing x-grill header" });
      const checkOwner = () => {
        const sessionOwner = S.sessionOwner || S.sessionTransfer?.from;
        if (sessionOwner && ["/api/wait", "/api/monitor", "/api/apply", "/api/init", "/api/stop"].includes(p) && req.headers["x-grill-owner"] !== sessionOwner) throw [409, "Карта передана другой сессии. Прекратите обработку этой карты."];
      };
      checkOwner();
      if (req.method === "GET" && p === "/api/hub") return send(res, 200, hubStatus());
      if (["/api/wait", "/api/monitor"].includes(p)) checkEpoch(req);
      if (req.method === "GET" && p === "/api/transfer") return send(res, 200, transferStatus());
      const cliRequest = req.headers["x-grill-cli"] === "1" && p !== "/api/ping";
      const usageBoundary = ["/api/init", "/api/apply", "/api/wait", "/api/monitor"].includes(p);
      if (cliRequest || usageBoundary) {
        await readUsage(usageBoundary);
        checkOwner();
        if (["/api/wait", "/api/monitor"].includes(p)) checkEpoch(req);
        if (cliRequest && activeStats) { activeStats.requests++; const total = S.contextStats.totals[activeStats.type]; total.requests = (total.requests || 0) + 1; }
      }
      if (req.method === "GET" && ["/api/node", "/api/branch", "/api/index", "/api/search", "/api/related"].includes(p)) {
        const token = clean(url.searchParams.get("token"), 80);
        let nodes = S.nodes;
        if (url.searchParams.has("token")) {
          if (!token) throw [400, "Нужен токен снимка"];
          if (!S.specJob || !(S.specJob.ideaWork?.token === token || S.specJob.reviewWork?.token === token || S.specJob.gradingNodes?.some(n => n.followup?.stage === "thinking" && n.followup.token === token) || S.nodes.some(n => specLocked(n.id) && n.pending?.stage === "thinking" && n.pending.token === token))) throw [409, "Снимок события больше недоступен"];
          nodes = S.specJob.gradingNodes;
        }
        const id = clean(url.searchParams.get("id"), 80), ids = url.searchParams.getAll("id").map(id => clean(id, 80));
        const contextSend = body => send(res, 200, body);
        if (p === "/api/node") {
          if (!ids.length || ids.length > 20 || new Set(ids).size !== ids.length) throw [400, "Укажите от 1 до 20 уникальных ID"];
          if (ids.some(id => !nodes.some(n => n.id === id))) throw [404, "Карточка не найдена"];
          return contextSend({ nodes: ids.map(id => deliveryNode(nodes.find(n => n.id === id))) });
        }
        if (p === "/api/index") return contextSend({ index: indexText(nodes, new Set(), url.searchParams.get("questions") === "1") });
        if (p === "/api/search") {
          const topic = clean(url.searchParams.get("topic"), 40).toLowerCase(), text = clean(url.searchParams.get("text"), 2000);
          if (!topic && !text) throw [400, "Нужен текст или тема поиска"];
          const matches = topic ? nodes.filter(n => n.topics?.includes(topic)).map(node => ({ node, score: 1 })) : ranking(nodes, text);
          return contextSend({ matches: matches.map(({ node, score }) => ({ id: node.id, score, index: indexText([node]) })) });
        }
        if (!nodes.some(n => n.id === id)) throw [404, "Карточка не найдена"];
        if (p === "/api/related") return contextSend({ related: neighbours(nodes, [id]) });
        const scope = branchIds(nodes, id);
        return contextSend({ nodes: nodes.filter(n => scope.has(n.id)).map(n => deliveryNode(n)) });
      }
      if (req.method === "GET" && (p === "/api/preview" || p.startsWith("/api/preview/"))) {
        const params = Object.fromEntries(url.searchParams);
        if (p === "/api/preview/document") {
          if (!/^[a-zA-Z0-9-]{1,80}$/.test(params.instance || "")) throw [400, "Некорректный экземпляр превью"];
          const project = preview.route("GET", params.key ? "/api/preview/snapshot" : "/api/preview", params);
          if (!project.files) throw [409, "Превью ещё не готово"];
          return send(res, 200, { document: previewDocument(project, params.instance), commit: project.commit, epoch: project.epoch || 0 });
        }
        return send(res, 200, preview.route("GET", p, params));
      }

      if (req.method === "GET" && p === "/api/ping") return send(res, 200, { ok: true, dir: DIR, port, pid: process.pid });
      if (req.method === "GET" && p === "/api/knowledge") {
        const index = memory.index();
        return send(res, 200, { ...index, files: index.files.map(f => f.error ? { ...f, error: t(f.error) } : f), warnings: index.warnings.map(w => {
          const file = index.files.find(f => f.error && w === `${f.path}: ${f.error}`);
          return file ? `${file.path}: ${t(file.error)}` : t(w);
        }) });
      }
      if (req.method === "GET" && p === "/api/knowledge-sources") return send(res, 200, memory.sources.get());
      if (req.method === "GET" && p === "/api/knowledge-document") { const requested = url.searchParams.get("path"); if (!memory.index().documents.some(d => d.path === requested)) throw [404, "Документ не найден в индексе"]; return send(res, 200, memory.read(requested)); }
      if (req.method === "GET" && p === "/api/maps") return send(res, 200, { maps: (await listMaps()).map(m => ({ ...m, current: m.name === NAME })) });
      if (req.method === "GET" && p === "/api/state") {
        const { queue, actions, actionReceipts, actionTasks, replacements, archive, specJob, specOwner, rereadJob, knowledgeJob, knowledgeCheckpoint, finishToken, finishRevision, ...rest } = S;
        const quote = value => "'" + (process.platform === "win32" ? value.replace(/['\u2018\u2019\u201a\u201b]/g, c => c + c) : value.replaceAll("'", "'\"'\"'")) + "'";
        const resume = { project: process.cwd(), dir: BASE, name: NAME, state: STATE, session: path.join(DIR, "session.md"), skill: path.join(HERE, "SKILL.md"), cli: path.join(HERE, "grill.mjs"), language: S.locale.language,
          shell: process.platform === "win32" ? "PowerShell" : "POSIX sh",
          start: `${process.platform === "win32" ? "Set-Location -LiteralPath" : "cd --"} ${quote(process.cwd())}${process.platform === "win32" ? "; if ($?) { " : " && "}node ${quote(path.join(HERE, "grill.mjs"))} start --dir ${quote(BASE)}${NAME ? " --name " + NAME : ""} --continue${process.platform === "win32" ? " }" : ""}` };
        if (S.sessionTransfer) resume.transfer = { ...transferStatus(), file: path.join(DIR, "session-transfer.json"), instructions: path.join(HERE, "session-transfer.md") };
        rest.resume = resume;
        const processing = processingWindow(S, executableActions(S));
        rest.processingStatus = processing?.remainingSeconds ? { until: processing.until, remainingSeconds: processing.remainingSeconds } : null;
        rest.contextStats = S.contextStats || { recent: [], totals: {} };
        return send(res, 200, { ...rest, sessionTransfer: transferStatus(), sessionUsage: await readUsage(), sessionHint: sessionHint(), failedKnowledgeFinish: !!failedKnowledge()?.resume.finishPending, knowledgePending: knowledgeJob ? { stage: knowledgeJob.stage, reason: knowledgeJob.reason } : failedKnowledge() ? { stage: "blocked", reason: failedKnowledge().resume.reason } : null, coverage: coverage(), mapKey: createHash("sha256").update(process.platform === "win32" ? DIR.toLowerCase() : DIR).digest("hex"), nodes: S.nodes.map(n => n.kind === "preview" ? preview.publicNode(n) : n.kind === "idea" ? { ...n, deleteBlocked: false } : n), name: NAME, localeRevision: revision(S.locale), specPending: specJob ? { stage: specJob.stage, waiting: specJob.waiting.length + (specJob.ideaWaiting?.length || 0) } : null, rereadPending: rereadJob ? { stage: rereadJob.stage, locked: false } : null, actionQueue: publicActions(), queueLength: queueLength(), stoppedLifecycle: lifecycle.managed && lifecycle.paused ? { boardId: board?.id, epoch: lifecycle.epoch, serverStopped: false } : null, listening: !lifecycle.paused && isListening(), currentWork: currentWork && !lifecycle.paused ? { type: currentWork.type } : null });
      }
      if (req.method === "GET" && p === "/api/actions") return send(res, 200, { actions: (url.searchParams.has("id") ? S.actions.filter(a => a.id === url.searchParams.get("id")) : S.actions).map(a => a.error ? { ...a, error: t(a.error) } : a), tasks: url.searchParams.has("id") ? [] : S.actionTasks || [], paused: S.actionPaused });
      if (req.method === "GET" && p === "/api/archive") return send(res, 200, { archive: S.archive });
      if (req.method === "GET" && p === "/api/report") return send(res, 200, report(), "text/markdown; charset=utf-8");
      if (req.method === "GET" && p === "/api/monitor") {
        if (!url.searchParams.has("delivery")) return send(res, 200, monitorStatus());
        const delivery = clean(url.searchParams.get("delivery"), 80);
        if (!monitor?.event || monitor.delivery !== delivery || !workIsCurrent() || codexConnection(BASE, NAME).id !== monitor.owner) throw [409, "Событие монитора устарело"];
        return send(res, 200, monitor.event);
      }
      if (req.method === "GET" && p === "/api/image") {
        let file = url.searchParams.get("file") || "", data;
        const queued = /^action:([a-zA-Z0-9-]{1,80}):([0-3])$/.exec(file);
        if (queued) {
          const action = S.actions.find(a => a.id === queued[1] && a.route === "/api/discuss");
          const source = action?.body.images?.[Number(queued[2])];
          if (typeof source === "string" && source.startsWith("data:")) {
            data = Buffer.from(source.slice(source.indexOf(",") + 1), "base64");
            const ext = sniffImage(data);
            if (!ext || data.length > IMG_MAX) data = null;
            else file = `queued.${ext}`;
          } else file = typeof source === "string" ? source : "";
        }
        try { if (IMG_RE.test(file)) data = fs.readFileSync(path.join(IMAGES, file)); } catch {}
        if (!data) return send(res, 404, { error: "Картинка не найдена" });
        res.writeHead(200, { "content-type": IMG_TYPE[file.split(".").pop()], "cache-control": "no-store", "x-content-type-options": "nosniff" });
        return res.end(data);
      }
      if (req.method === "GET" && p === "/api/wait") {
        if (transferring()) return send(res, 200, { type: "transfer", transfer: transferStatus(), instructions: path.join(HERE, "session-transfer.md") });
        if (monitor) throw [409, "Сначала остановите монитор; wait/watch не могут работать одновременно с ним"];
        actionsEnabled = true;
        closeStats();
        currentWork = null;
        lastActivity = Date.now();
        recoverDeliveries();
        const ev = takeEvent(); if (ev) return send(res, 200, ev);
        const sec = Math.min(290, Math.max(5, Number(url.searchParams.get("timeout")) || 280));
        const w = { res, timer: null };
        w.timer = setTimeout(() => { waiters = waiters.filter(x => x !== w); lastActivity = Date.now(); send(res, 200, { type: "timeout", waitingAnswers: S.nodes.filter(n => n.pending).length, waitingDiscussions: S.nodes.filter(n => n.discuss).length }); }, sec * 1000);
        res.on("close", () => { clearTimeout(w.timer); waiters = waiters.filter(x => x !== w); });
        waiters.push(w); return;
      }
      if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
      // Only a discussion message carries images: base64 of the allowed files plus its text.
      const b = await readBody(req, p === "/api/discuss" ? Math.ceil(IMG_COUNT * IMG_MAX * 4 / 3) + 1e6 : 1e6);
      checkOwner();
      if (["/api/apply", "/api/wait", "/api/monitor", "/api/init", "/api/stop"].includes(p)) checkEpoch(req, b);
      if (stopping) throw [409, "Сервер останавливается"];
      if (p === "/api/control/resume") {
        const owner = req.headers["x-grill-owner"];
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(owner || "")) throw [409, "Для возобновления нужна текущая сессия Codex"];
        if (!lifecycle.managed || !lifecycle.paused || b.epoch !== lifecycle.epoch) throw [409, "Карта уже запущена или остановка изменилась; не повторяйте возобновление автоматически"];
        if (b.binding?.id !== owner || req.headers["x-grill-cli"] !== "1") throw [409, "Нужна связь с текущей сессией Codex из CLI"];
        writeSessionBinding(BASE, NAME, b.binding);
        // Explicit user resumption is a new lease, never a refresh of worker credentials.
        supersedeTransfer();
        S.sessionOwner = owner; save();
        const nextLifecycle = { managed: true, paused: false, epoch: randomUUID(), attached: owner, origin: "session" };
        atomicWrite(lifecycleFile, JSON.stringify(nextLifecycle));
        lifecycle = nextLifecycle;
        return send(res, 200, hubStatus());
      }
      if (["/api/hub/claim", "/api/hub/stop"].includes(p) && Object.hasOwn(b, "expectedEpoch") && b.expectedEpoch !== lifecycle.epoch) throw [409, "Состояние карты изменилось; операция Hub устарела"];
      if (p === "/api/hub/claim") {
        if (!lifecycle.managed && (currentWork || waiters.length || monitor)) throw [409, "Сначала остановите существующего обработчика"];
        if (!lifecycle.managed || lifecycle.paused) {
          lifecycle = { managed: true, paused: false, epoch: randomUUID(), attached: null };
          atomicWrite(lifecycleFile, JSON.stringify(lifecycle));
        }
        return send(res, 200, hubStatus());
      }
      if (p === "/api/hub/attach") {
        checkEpoch(req, b);
        const owner = req.headers["x-grill-owner"];
        if (!lifecycle.managed || !/^[0-9a-f-]{36}$/i.test(owner || "")) throw [409, "Нужна сессия Codex и действующая эпоха"];
        if (lifecycle.attached && lifecycle.attached !== owner) throw [409, "Карта уже подключена к другой сессии"];
        lifecycle.attached = owner; S.sessionOwner = owner;
        atomicWrite(lifecycleFile, JSON.stringify(lifecycle)); save();
        return send(res, 200, hubStatus());
      }
      if (p === "/api/control/stop" || p === "/api/hub/stop") {
        if (p === "/api/control/stop" && b.stopServer !== undefined && typeof b.stopServer !== "boolean") throw [400, "stopServer must be a boolean"];
        const stopServer = p === "/api/hub/stop" || b.stopServer !== false;
        if (!stopServer && !fs.existsSync(DIR)) throw [409, "Папка карты перемещена. Выберите остановку сервера."];
        const managed = lifecycle.managed;
        // A renamed directory already carried the journal away: never recreate
        // the old path or copy stale in-memory state over the moved map.
        if (!fs.existsSync(DIR)) {
          stopping = true;
          clearTimeout(processingTimer);
          lifecycle = { managed: true, paused: true, epoch: randomUUID(), attached: null };
          monitor = null; lastActivity = 0;
          for (const w of waiters.splice(0)) { clearTimeout(w.timer); send(w.res, 409, { error: "Обработка карты остановлена" }); }
        } else fence(true);
        let agentStopped = null;
        if (p === "/api/control/stop" && managed) {
          try { await stopFencedAgent(board.id, lifecycle.epoch); agentStopped = true; }
          catch { agentStopped = false; }
        }
        if (!stopServer) stopping = false;
        send(res, 200, p === "/api/control/stop" ? { ok: true, fenced: true, agentStopped, serverStopped: stopServer, boardId: board?.id, epoch: lifecycle.epoch } : hubStatus());
        if (stopServer) setTimeout(() => { try { fs.unlinkSync(INFO); } catch {} process.exit(0); }, 100);
        return;
      }
      if (p === "/api/transfer") {
        const owner = clean(req.headers["x-grill-owner"], 80), action = clean(b.action || "request", 20);
        // Browser admission has no worker credentials. Worker operations, including
        // credentialed request calls, must retain their captured epoch and owner.
        if (action !== "request" || owner || b.hubEpoch || req.headers["x-grill-epoch"] || req.headers["x-grill-cli"] === "1") checkEpoch(req, b);
        if (action === "request") {
          if (owner && owner !== (S.sessionOwner || codexConnection(BASE, NAME).id)) throw [409, "Карта передана другой сессии. Прекратите обработку этой карты."];
          if (transferring()) return send(res, 200, transferStatus());
          if (S.finishPending || S.actionPaused) throw [409, "Сначала продолжите карту после завершения грилинга."];
          const binding = codexConnection(BASE, NAME);
          if (S.sessionOwner && S.sessionOwner !== binding.id) throw [409, "Сессия карты изменилась. Проверьте подключение."];
          S.sessionTransfer = { id: randomUUID(), from: binding.id, phase: "requested", at: Date.now() };
          save();
          for (const w of waiters.splice(0)) { clearTimeout(w.timer); send(w.res, 200, { type: "transfer", transfer: transferStatus(), instructions: path.join(HERE, "session-transfer.md") }); }
          const transfer = S.sessionTransfer;
          try {
            const result = await requestTransfer(BASE, NAME, transfer.id, path.join(HERE, "session-transfer.md"));
            if (result.resumeWarning) transfer.error = "Запрос сохранён, но пробуждение агента не подтверждено. Продолжите переход в старой сессии.";
          } catch { transfer.error = "Не удалось подтвердить доставку запроса. Продолжите переход в старой сессии; повторный запуск не выполнялся."; }
          save(); return send(res, 200, transferStatus());
        }
        const transfer = S.sessionTransfer;
        if (!transfer || clean(b.id, 80) !== transfer.id) throw [409, "Запрос перехода устарел."];
        if (action === "claim") {
          if (transfer.phase === "attached" && owner === transfer.to) return send(res, 200, transferStatus());
          if (transfer.phase !== "creating" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(owner) || owner === transfer.from) throw [409, "Новая сессия пока не может принять карту."];
          if (transfer.to && transfer.to !== owner) throw [409, "Новая сессия пока не может принять карту."];
          // Persist the claimant before changing the shared binding. A restart can
          // replay this same claim across either side of the two-file update.
          transfer.to = owner; save();
          transferBinding(BASE, transfer.from, owner, NAME);
          transfer.phase = "attached"; transfer.to = owner; delete transfer.error;
          S.sessionOwner = owner; lastActivity = 0;
          if (lifecycle.managed) { lifecycle.attached = owner; atomicWrite(lifecycleFile, JSON.stringify(lifecycle)); }
          save();
          return send(res, 200, transferStatus());
        }
        if (owner !== transfer.from) throw [409, "Переход должна подготовить текущая сессия карты."];
        if (action === "prepare") {
          if (transfer.phase !== "requested") throw [409, "Создание новой сессии уже начато. Не создавайте вторую сессию."];
          if (workIsCurrent()) throw [409, "Сначала завершите обработку текущего события."];
          closeStats(); monitor = null; currentWork = null; lastActivity = 0;
          const file = path.join(DIR, "session-transfer.json");
          writeSession();
          atomicWrite(file, JSON.stringify({ id: transfer.id, from: transfer.from, ...(lifecycle.managed ? { hubEpoch: lifecycle.epoch } : {}), project: process.cwd(), dir: BASE, name: NAME, cli: path.join(HERE, "grill.mjs"), skill: path.join(HERE, "SKILL.md"), instructions: path.join(HERE, "session-transfer.md"), session: path.join(DIR, "session.md") }, null, 2));
          transfer.phase = "creating"; delete transfer.error; save();
          return send(res, 200, { ...transfer, file });
        }
        if (action === "error" && transfer.phase !== "attached") {
          transfer.error = clean(b.error, 1000) || "Переход не завершён. Проверьте старую сессию."; save(); return send(res, 200, transferStatus());
        }
        throw [400, "Неизвестное действие перехода."];
      }
      if (p === "/api/knowledge-ignore") {
        if (typeof b.path !== "string" || clean(b.path, 1000) !== b.path || typeof b.ignored !== "boolean") throw [400, "Некорректное исключение знаний"];
        try { return send(res, 200, memory.setIgnored(b.path, b.ignored)); }
        catch (e) { throw [400, e.message]; }
      }
      if (p === "/api/knowledge-sources") {
        try { const selection = memory.sources.set(b.selection, b.expected); return send(res, 200, { ok: true, selection }); }
        catch (e) { throw [400, e.message]; }
      }
      if (p === "/api/monitor") {
        if (b.action === "stop") { closeStats(); monitor = null; return send(res, 200, monitorStatus()); }
        if (transferring()) throw [409, "Запрошен переход в новую сессию. Прочитайте session-transfer.md."];
        if (b.action !== "arm") throw [400, "Неизвестное действие монитора"];
        const binding = codexConnection(BASE, NAME);
        if (clean(b.owner, 80) !== binding.id) throw [409, "Включите монитор из привязанной сессии Codex"];
        if (waiters.some(w => !w.res.destroyed)) throw [409, "Сначала завершите wait/watch"];
        if (monitor?.owner === binding.id && (monitor.phase === "armed" || workIsCurrent())) return send(res, 200, monitorStatus());
        if (currentWork) throw [409, "Сначала завершите обработку текущего события"];
        closeStats();
        actionsEnabled = true;
        monitor = { phase: "armed", owner: binding.id, delivery: null, event: null };
        pump(); return send(res, 200, monitorStatus());
      }
      if (p === "/api/settings") {
        S.processing = mapSettings(b, S.processing);
        clearTimeout(processingTimer); processingTimer = null;
        save(); pump();
        return send(res, 200, { ok: true, processing: S.processing });
      }
      if (actionRoutes.has(p)) {
        validateAction(p, b);
        const known = S.actions.some(a => a.id === b.actionId), action = acceptAction(S, p, b);
        if (!known && action.status === "queued") {
          if (S.finishHold) action.dependencies = action.dependencies.filter(id => S.actions.find(a => a.id === id).sequence < S.finishHold || p !== "/api/finish");
          if (p === "/api/finish" && !S.finishHold && !S.actionPaused) S.finishHold = action.sequence;
        }
        save(); advanceActions(true); pump();
        return send(res, 200, { ok: true, queued: true, actionId: action.id, status: action.status, path: p === "/api/spec" ? S.specFile : undefined });
      }
      if (p === "/api/actions/cancel") {
        const result = b.confirmation ? cancelActions(S, b.id, b.confirmation) : cancellation(S, b.id);
        if (b.confirmation) save();
        return send(res, 200, { ok: true, ...result });
      }
      if (p === "/api/actions/retry") {
        const old = S.actions.find(a => a.id === b.id);
        if (!old || !["failed", "needs-decision"].includes(old.status)) throw [409, "Нет ошибки для повтора"];
        const next = queueRetry(old, b.actionId);
        save(); pump();
        return send(res, 200, { ok: true, actionId: next.id });
      }
      if (p === "/api/cancel") {
        const action = waitingActions(S).find(a => a.route === "/api/answer" && a.body.id === b.id);
        if (!action) throw [409, "Действие уже начато"];
        const plan = cancellation(S, action.id);
        if (b.confirmation) { cancelActions(S, action.id, b.confirmation); save(); }
        return send(res, 200, { ok: true, ...plan });
      }
      if (p === "/api/actions/continue") {
        if (S.finishPending) throw [409, "Дождитесь завершения грилинга и повторите попытку."];
        actionsEnabled = true; S.actionPaused = false; delete S.finishHold;
        // A finish that was itself waiting behind the old boundary forms the next one.
        const waitingFinish = waitingActions(S).find(a => a.route === "/api/finish");
        if (waitingFinish) S.finishHold = waitingFinish.sequence;
        save(); pump(); return send(res, 200, { ok: true });
      }
      if (["/api/locale", "/api/discuss/read", "/api/conversations", "/api/knowledge-retry", "/api/knowledge-skip"].includes(p)) return actionRoute(p, b, res);
      if (p === "/api/init") {
        if (memory.sources.get()?.status === "pending") throw [409, "Сначала завершите выбор источников карты"];
        if (S.sessionTransfer) throw [409, "Нельзя заново инициализировать переданную карту."];
        if (monitor) throw [409, "Перед инициализацией остановите монитор"];
        const roots = (Array.isArray(b.questions) ? b.questions : []).slice(0, 8);
        if (!roots.length) return send(res, 400, { error: "Нужен хотя бы один вопрос в questions" });
        const questions = roots.map((o, i) => mkQ(o, "root", { prio: i + 1 })).filter(Boolean);
        for (const n of questions) delete n._allowSimilar;
        const reserve = b.reserve === undefined ? null : reserveList(b.reserve, [{ id: "root", kind: "root" }, ...questions]);
        const v = S.version;
        const retainedPreviews = preview.reconcile(S.nodes, [{ id: "root", parentId: null, kind: "root" }]).filter(n => n.kind === "preview");
        if (S.nodes.length > 1) latestUsage = measureInterval(latestUsage, true);
        activeStats = null;
        clearTimeout(processingTimer); processingTimer = null;
        S = { ...freshState(), processing: S.processing, locale: S.locale, version: v, specOwner: S.specOwner, specFile: S.specFile, specUpdatedAt: S.specUpdatedAt, knowledgeSession: randomUUID(),
          title: clean(b.title, 80) || t("Проект"), brief: clean(b.brief, 6000), arch: clean(b.arch, 6000) };
        initializeActions(S); persistedNodes = []; actionsEnabled = true;
        S.nodes.push(...questions); S.reserve = reserve; S.reserveRevision = reserve === null ? null : mapRevision();
        S.nodes.push(...retainedPreviews);
        lastActivity = Date.now(); save(); writeSession(); pruneImages(); return send(res, 200, { ok: true, questions: S.nodes.length - 1 });
      }
      if (p === "/api/resume") {
        if (S.finishPending) return send(res, 409, { error: "Дождитесь завершения грилинга и повторите попытку." });
        return send(res, 200, await requestResume(BASE, NAME));
      }
      if (p === "/api/apply") {
        if (transferring() && S.sessionTransfer.phase !== "requested") throw [409, "Обработка остановлена для перехода в новую сессию."];
        const rearm = b.rearm;
        if (rearm !== undefined && (rearm !== true || !monitor || clean(b.owner, 80) !== monitor.owner || codexConnection(BASE, NAME).id !== monitor.owner)) throw [409, "Для --rearm нужен монитор привязанной сессии"];
        // Transport credentials were checked above; they are not discussion part data.
        const { rearm: ignored, owner, hubEpoch, telemetry, workerContextAck, ...body } = b;
        const workerSessionId = workerDeclaration(telemetry);
        let result;
        applying = true;
        const receipt = b.token && S.actionReceipts?.[b.token];
        if (receipt) { applying = false; return send(res, 200, receipt); }
        transaction = true;
        const beforeApply = structuredClone(S), failedWork = currentWork && structuredClone(currentWork);
        try {
          if (workerSessionId && (!currentWork || currentWork.token !== b.token || !workIsCurrent())) throw [409, "Результат устарел, получите событие через wait"];
          const traceTask = (S.actionTasks || []).find(task => task.id === b.token && task.status === "running");
          // Keep policy freshness independent of the retired worker manifest protocol.
          if (b.type !== "notes" && currentWork?.token === b.token) {
            let revisions, revisionError;
            // Knowledge validates document/exclusion freshness in its own blocked/retry transaction.
            try { revisions = deliveryRevisions(!(b.type === "knowledge" && currentWork.type === "knowledge")); } catch (error) { revisionError = clean(error.message, 300); }
            if (!revisions || Object.keys(revisions).some(key => revisions[key] !== currentWork.revisions[key])) {
              const error = [409, revisionError ? `Не удалось проверить политику или инструкции: ${revisionError}. Получите событие заново` : "Политика или инструкции изменились, получите событие заново"];
              error.deliveryContextStale = true;
              throw error;
            }
          }
          result = apply(body);
          const traceEntry = traceTask && S.contextStats.recent.find(entry => entry.deliveryTraceId === traceTask.deliveryTraceId);
          if (traceTask && workerSessionId) for (const record of [traceTask, traceEntry].filter(Boolean)) { record.workerSessionIds = [...new Set([...(record.workerSessionIds || []), workerSessionId])]; record.workerAttribution = "declared"; }
          if (!result.staged && result.ok !== false && traceTask) {
            const frozen = traceTask.contextScope === "frozen";
            const changes = fieldChanges(frozen ? beforeApply.specJob?.gradingNodes || [] : beforeApply.nodes, frozen ? S.specJob?.gradingNodes || beforeApply.specJob?.gradingNodes || [] : S.nodes);
            for (const record of [traceTask, traceEntry].filter(Boolean)) record.committedChanges = changes;
          }
          if (!result.staged && b.type !== "notes") {
            if (result.ok === false && activeActions(S).length) abandonAction(result.error || "Ошибка обработки", beforeApply, failedWork);
            for (const task of S.actionTasks || []) if (task.id === b.token) { task.status = result.ok === false ? "failed" : "done"; task.completedAt = Date.now(); }
            completeActions();
            if (activeStats?.type === "finish" && (b.type === "finish" || b.type === "failure")) closeStats();
            if (b.token) (S.actionReceipts ||= {})[b.token] = result;
          }
          transaction = false; save();
        }
        catch (error) {
          transaction = false;
          if (error[0] === 409) {
            if (error.deliveryContextStale) {
              for (const task of S.actionTasks || []) if (task.id === b.token && task.status === "running") { task.status = "stale"; task.completedAt = Date.now(); }
              currentWork = null;
              recoverDeliveries();
            }
            save();
          }
          else {
            S = beforeApply; currentWork = failedWork;
            // structuredClone drops the private session marker and breaks the active row's identity.
            if (activeStats) {
              const restored = S.contextStats.recent.find(row => row.deliveryTraceId === activeStats.deliveryTraceId);
              if (restored && activeStats.usageStart) Object.defineProperty(restored, "usageSession", { value: activeStats.usageSession, configurable: true });
              activeStats = restored || null;
            }
          }
          applying = false;
          if (rearm && error[0] === 409) {
            rearmMonitor(); pump();
            return send(res, 409, { error: error[1], monitor: monitorStatus() });
          }
          if (!rearm && monitor) pump();
          throw error;
        }
        applying = false;
        const event = monitor?.event;
        if (event && (event.type === b.type && event.id === b.id || b.type === "failure") && event.token === b.token && !workIsCurrent()) monitor.completed = true;
        if (rearm && !result.staged && !workIsCurrent()) result.monitor = rearmMonitor(b.type === "finish");
        pump();
        if (result.monitor && result.monitor.phase !== "stopped") result.monitor = monitorStatus();
        return send(res, 200, result);
      }
      if (p === "/api/stop") { fence(); send(res, 200, { ok: true }); setTimeout(() => { try { fs.unlinkSync(INFO); } catch {} process.exit(0); }, 100); return; }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      if (e instanceof ResumeError) return send(res, 409, { error: e.message });
      if (Array.isArray(e)) return send(res, e[0], { error: e[1] });
      return send(res, 500, { error: String(e && e.message || e) });
    }
  });

  const listen = () => new Promise((ok, fail) => {
    server.once("error", fail); server.listen(port, "127.0.0.1", () => { server.off("error", fail); ok(); });
  });
  for (let i = 0; ; i++) {
    try { await listen(); break; }
    catch (e) { if (e.code === "EADDRINUSE" && i < 20) { port++; continue; } throw e; }
  }
  port = server.address().port;
  try { board = registerBoard({ dir: DIR, base: BASE, name: NAME, project: process.cwd(), cli: path.join(HERE, "grill.mjs") }); }
  catch (error) { server.close(); throw error; }
  fs.writeFileSync(INFO, JSON.stringify({ port, pid: process.pid, url: `http://127.0.0.1:${port}/` }));
  if (!fs.existsSync(STATE)) save();
  console.log(`Грилинг-карта: http://127.0.0.1:${port}/`);
  const bye = () => { fence(); try { const i = readJSON(INFO); if (i && i.pid === process.pid) fs.unlinkSync(INFO); } catch {} process.exit(0); };
  process.on("SIGINT", bye); process.on("SIGTERM", bye);
}

/* ============================== client ============================== */
async function api(method, p, body, signal) {
  if (!readJSON(INFO)) { console.error(`Сервер карты не запущен. Выполните: ${START}`); process.exit(2); }
  // a stale server.json may point at a port now taken by another map's server: alive() checks the dir
  const info = await alive();
  let r;
  try {
    if (!info) throw 0;
    r = await fetch(`http://127.0.0.1:${info.port}${p}`, { method, headers: { "content-type": "application/json", "x-grill": "1", "x-grill-cli": "1", ...(opt("hub-epoch", process.env.GRILL_HUB_EPOCH) ? { "x-grill-epoch": opt("hub-epoch", process.env.GRILL_HUB_EPOCH) } : {}), ...(process.env.CODEX_THREAD_ID ? { "x-grill-owner": process.env.CODEX_THREAD_ID } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal });
  } catch {
    if (signal?.aborted) throw signal.reason;
    console.error(`Сервер карты не отвечает. Выполните: ${START}`); process.exit(2);
  }
  const t = await r.text();
  if (!r.ok) { console.error(`Ошибка ${r.status}: ${t}`); process.exit(1); }
  return t;
}
const stdinJSON = () => new Promise((ok) => {
  let s = ""; process.stdin.setEncoding("utf8");
  process.stdin.on("data", d => s += d);
  process.stdin.on("end", () => { try { ok(JSON.parse(s)); } catch (e) { console.error("На вход нужен JSON: " + e.message); process.exit(1); } });
});
async function applyInput() {
  if (!has("file")) return stdinJSON();
  const file = opt("file", ""), expected = opt("token", "");
  if (!file || !expected) throw new Error("apply --file требует путь и --token текущего события");
  if (fs.statSync(file).size > 4000000) throw new Error("Файл результата слишком большой");
  const text = fs.readFileSync(file, "utf8");
  if (text.length > 1000000) throw new Error("Файл результата слишком большой");
  const result = JSON.parse(text.replace(/^\uFEFF/, "")), inbox = readJSON(path.join(DIR, "inbox.json"));
  if (!result || Array.isArray(result) || !inbox || result.token !== expected || inbox.token !== expected ||
      (result.type !== "failure" && (result.type !== inbox.type || result.id !== inbox.id))) {
    throw new Error("Результат не соответствует событию inbox или ожидаемому токену");
  }
  if (inbox.workerContext?.manifest && (result.type === "discuss" && Number.isInteger(result.part) && result.part >= 0 && result.more === true ? result.workerContextAck !== undefined :
      !validateWorkerContextAck(result.workerContextAck, inbox.workerContext.manifest, { final: true }))) throw new Error("Некорректный workerContextAck");
  return result;
}
async function alive(dir = DIR) {
  const info = readJSON(path.join(dir, "server.json")); if (!info) return null;
  try { const r = await fetch(`http://127.0.0.1:${info.port}/api/ping`, { headers: { "x-grill": "1" }, signal: AbortSignal.timeout(1500) }); if (r.ok) { const j = await r.json(); if (j.pid !== undefined ? j.pid === info.pid : samePath(j.dir, dir)) return info; } } catch {}
  return null;
}
async function listMaps() {
  const dirs = [BASE, ...(fs.existsSync(BASE) ? fs.readdirSync(BASE, { withFileTypes: true }).filter(d => d.isDirectory() && NAME_RE.test(d.name)).map(d => path.join(BASE, d.name)) : [])];
  const out = [];
  for (const d of dirs) {
    const f = path.join(d, "state.json"), s = readJSON(f); if (!s || !Array.isArray(s.nodes)) continue;
    const info = await alive(d); let listening = false;
    if (info) try { listening = !!(await (await fetch(`http://127.0.0.1:${info.port}/api/state`, { headers: { "x-grill": "1" }, signal: AbortSignal.timeout(1500) })).json()).listening; } catch {}
    out.push({ name: d === BASE ? null : path.basename(d), title: s.title || "", counts: countQ(s.nodes), queue: executableActions({ ...s, actions: s.actions || [] }).length + (s.queue || []).length + (s.knowledgeJob && !(s.queue || []).some(e => e.type === "knowledge") ? 1 : 0) + (s.reevaluation ? 1 : 0) + (s.specJob?.reviewIds?.length ? 1 : 0), finished: !!s.finished,
      updated: fs.statSync(f).mtime.toISOString(), url: info ? info.url : null, listening });
  }
  return out.sort((a, b) => b.updated.localeCompare(a.updated));
}

function openBrowser(url) {
  const [c, a] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try { const ch = spawn(c, a, { detached: true, stdio: "ignore" }); ch.on("error", () => {}); ch.unref(); } catch {}
}
async function start() {
  const saved = readJSON(STATE);
  const resumeStopped = has("resume-stopped");
  if (resumeStopped && (!has("continue") || !/^[0-9a-f-]{36}$/i.test(process.env.CODEX_THREAD_ID || "") || opt("hub-epoch", process.env.GRILL_HUB_EPOCH))) throw new Error("Используйте --continue --resume-stopped из текущей сессии Codex без старой --hub-epoch/GRILL_HUB_EPOCH, только по явной просьбе пользователя.");
  if (!resumeStopped && saved?.sessionTransfer && (saved.sessionTransfer.phase !== "attached" || saved.sessionOwner !== process.env.CODEX_THREAD_ID)) throw new Error("Переход сессии: сначала выполните transfer --claim в новой сессии по session-transfer.md; старой сессии нельзя перепривязывать карту.");
  const lifecycle = readJSON(path.join(DIR, "hub-lifecycle.json"));
  if (resumeStopped && (!saved || !lifecycle?.managed || !lifecycle.paused)) throw new Error("--resume-stopped разрешён только для существующей остановленной карты; активного обработчика заменять нельзя.");
  if (!resumeStopped && lifecycle?.managed && (lifecycle.paused || lifecycle.epoch !== opt("hub-epoch", process.env.GRILL_HUB_EPOCH) || saved?.sessionOwner && saved.sessionOwner !== process.env.CODEX_THREAD_ID)) throw new Error("Карта требует действующую эпоху. После явной просьбы пользователя возобновить остановленную карту используйте start --continue --resume-stopped в Codex; либо Play в Hub. Не возобновляйте автоматически после Stop.");
  if (!resumeStopped) bindSession(BASE, NAME);
  const resumeBinding = resumeStopped ? currentSessionBinding() : null;
  if (resumeStopped && !resumeBinding) throw new Error("Не удалось подготовить связь с текущей сессией Codex");
  const selectedLocale = has("lang") || has("locale") ? requestedLocale() : null;
  let info = await alive();
  const pausedEpoch = resumeStopped && info ? JSON.parse(await api("GET", "/api/hub")).epoch : null;
  if (!info) {
    config(false); // Report the exact config path/cause before detaching the server.
    fs.mkdirSync(DIR, { recursive: true });
    try { fs.unlinkSync(INFO); } catch {}
    const args = [path.join(HERE, "grill.mjs"), "serve", "--dir", BASE, ...(NAME ? ["--name", NAME] : []), "--port", opt("port", "4777"), ...(has("locale") ? ["--locale", path.resolve(opt("locale", ""))] : has("lang") ? ["--lang", opt("lang", "")] : [])];
    const ch = spawn(process.execPath, args, { detached: true, stdio: "ignore" }); ch.unref();
    for (let i = 0; i < 40 && !(info = await alive()); i++) await new Promise(r => setTimeout(r, 150));
    if (!info) { console.error("Не удалось запустить сервер карты. Попробуйте вручную: " + CLI("serve")); process.exit(1); }
  }
  if (resumeStopped) {
    const epoch = pausedEpoch || JSON.parse(await api("GET", "/api/hub")).epoch;
    const lease = JSON.parse(await api("POST", "/api/control/resume", { epoch, binding: resumeBinding }));
    process.env.GRILL_HUB_EPOCH = lease.epoch;
    console.log(JSON.stringify({ resumed: true, hubEpoch: lease.epoch, owner: lease.attached }));
  }
  const resumedState = JSON.parse(await api("GET", "/api/state"));
  // Only an explicit user continuation releases the finish boundary; recovery restarts keep late actions paused.
  if (resumedState.finishPending) {
    if (has("continue")) console.log("Итог ещё формируется: поздние действия останутся в очереди. Продолжите карту после итога.");
  } else if (resumedState.actionQueue?.paused) {
    if (has("continue")) await api("POST", "/api/actions/continue", {});
    else if (resumedState.actionQueue.held) console.log("Поздние действия после итога сохранены и ждут явного продолжения (start --continue или «Продолжить» в окне очереди).");
  }
  if (selectedLocale) await api("POST", "/api/locale", selectedLocale);
  if (!has("no-open")) openBrowser(info.url);
  console.log(`Грилинг-карта: ${info.url}`);
  if (!has("no-open")) console.log("Браузер открыт. Если окно не появилось, откройте адрес вручную.");
}

function requestedLocale() {
  if (has("locale")) {
    const input = readJSON(path.resolve(opt("locale", "")));
    if (!input) throw new Error("--locale requires a readable JSON file");
    return locale(input);
  }
  if (!has("lang") || !opt("lang", "") || opt("lang", "").startsWith("--")) throw new Error("--lang requires a language tag");
  return locale({ language: opt("lang", "") });
}

function config(print = true) {
  let rereadThreshold, rolloverTokens, finishOnly = true, deferReview = true, legacy = false;
  for (const [file, optional] of [[path.join(HERE, "config.default.json"), false], [path.join(BASE, "config.json"), true]]) {
    let input;
    try { input = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (e) {
      if (optional && e.code === "ENOENT") continue;
      throw new Error(`Не удалось прочитать конфигурацию ${file}: ${e.message}`);
    }
    const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
    if (!object(input) || (Object.hasOwn(input, "roles") && !object(input.roles)) ||
        (input.roles && Object.hasOwn(input.roles, "griller") && !object(input.roles.griller))) {
      throw new Error(`Некорректная конфигурация ${file}: ожидается объект roles.griller`);
    }
    if (Object.hasOwn(input, "workerReuse")) {
      try { validateWorkerReuseSettings(input.workerReuse); legacy = true; }
      catch (error) { throw new Error(`Некорректная конфигурация ${file}: ${error.message}`); }
    }
    if (Object.hasOwn(input, "session")) {
      if (!object(input.session)) throw new Error(`Некорректная конфигурация ${file}: session`);
      if (Object.hasOwn(input.session, "deferReview")) {
        if (typeof input.session.deferReview !== "boolean") throw new Error("Некорректная настройка session.deferReview");
        deferReview = input.session.deferReview;
      }
      if (Object.hasOwn(input.session, "rolloverTokens")) {
        const value = input.session.rolloverTokens;
        if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Некорректная конфигурация ${file}: session.rolloverTokens`);
        rolloverTokens = value;
      }
    }
    if (Object.hasOwn(input, "knowledge")) {
      if (!object(input.knowledge)) throw new Error(`Некорректная конфигурация ${file}: knowledge`);
      if (Object.hasOwn(input.knowledge, "finishOnly")) {
        if (typeof input.knowledge.finishOnly !== "boolean") throw new Error("Некорректная настройка knowledge.finishOnly");
        finishOnly = input.knowledge.finishOnly;
      }
      if (Object.hasOwn(input.knowledge, "rereadThreshold")) {
        const value = input.knowledge.rereadThreshold;
        if (!Number.isInteger(value) || value < 1 || value > 500) throw new Error(`Некорректная конфигурация ${file}: knowledge.rereadThreshold`);
        rereadThreshold = value;
      }
    }
    if (input.roles?.griller) legacy = true;
    if (input.roles?.griller && Object.hasOwn(input.roles.griller, "model")) {
      const value = input.roles.griller.model;
      if (!["inherit", "opus", "sonnet", "haiku"].includes(value)) throw new Error(`Некорректная модель в ${file}: ${JSON.stringify(value)}`);
      legacy = true;
    }
  }
  if (legacy) console.error("Устаревшие workerReuse/roles.griller игнорируются: события обрабатывает текущая сессия.");
  const result = { knowledge: { rereadThreshold: rereadThreshold ?? 5, finishOnly }, session: { rolloverTokens: rolloverTokens ?? 120000, deferReview } };
  if (print) console.log(JSON.stringify(result));
  return result;
}

const readArgs = () => {
  const values = [];
  for (let i = 1; i < argv.length; i++) { if (["--dir", "--name", "--token", "--topic", "--hub-epoch"].includes(argv[i])) { i++; continue; } values.push(argv[i]); }
  return values;
};
const readRoute = async (route, params = []) => JSON.parse(await api("GET", "/api/" + route + "?" + new URLSearchParams([...params, ...(has("token") ? [["token", opt("token", "")]] : [])])));
// --inbox also applies to wait/monitor; apply --file validates the matching receipt.
function printEvent(body, inboxMode = false) {
  const event = JSON.parse(body);
  if (event.type !== "timeout" && !has("inline") && (inboxMode || has("inbox") || body.length > 20000)) {
    const inbox = path.join(DIR, "inbox.json");
    // Arrays of cards use one JSON object per line; top-level sections remain pageable.
    const format = value => Array.isArray(value) ? "[\n" + value.map(v => JSON.stringify(v)).join(",\n") + "\n]" : value && typeof value === "object" ? "{\n" + Object.entries(value).map(([k, v]) => JSON.stringify(k) + ":" + format(v)).join(",\n") + "\n}" : JSON.stringify(value);
    atomicWrite(inbox, format(event));
    if (has("ready") && has("inbox") && Buffer.byteLength(body) <= 128000) {
      const view = changeView({}, event, { ...event, name: NAME, inbox });
      if (view) { console.log(JSON.stringify(view)); return; }
    }
    console.log(JSON.stringify({ type: event.type, ...(event.id === undefined ? {} : { id: event.id }), ...(event.token === undefined ? {} : { token: event.token }), name: NAME, ...(event.hubEpoch ? { hubEpoch: event.hubEpoch } : {}), language: event.language, ...(event.workerContext ? { workerContext: (({ manifest, ...header }) => header)(event.workerContext) } : {}), characters: body.length, inbox, sections: Object.entries(event).map(([key, value]) => ({ key, characters: JSON.stringify(value).length })) }));
  } else console.log(body);
}
const commands = {
  hub: async () => {
    if (has("attach")) {
      const result = await api("POST", "/api/hub/attach", {});
      bindSession(BASE, NAME); console.log(result);
    } else console.log(await api(has("claim") || has("stop") ? "POST" : "GET", has("claim") ? "/api/hub/claim" : has("stop") ? "/api/hub/stop" : "/api/hub", has("claim") || has("stop") ? {} : undefined));
  },
  transfer: async () => {
    if (has("status")) console.log(await api("GET", "/api/transfer"));
    else console.log(await api("POST", "/api/transfer", { action: has("prepare") ? "prepare" : has("claim") ? "claim" : has("error") ? "error" : "request", id: opt("id", ""), error: opt("error", "") }));
  },
  config: async () => config(),
  node: async () => console.log(JSON.stringify(await readRoute("node", readArgs().map(id => ["id", id])))),
  branch: async () => console.log(JSON.stringify(await readRoute("branch", [["id", readArgs()[0] || ""]]))),
  index: async () => console.log((await readRoute("index", has("questions") ? [["questions", "1"]] : [])).index),
  search: async () => console.log(JSON.stringify(await readRoute("search", has("topic") ? [["topic", opt("topic", "")]] : [["text", readArgs().join(" ")]]))),
  related: async () => console.log(JSON.stringify(await readRoute("related", [["id", readArgs()[0] || ""]]))),
  serve,
  start,
  init: async () => console.log(await api("POST", "/api/init", await stdinJSON())),
  apply: async () => console.log(await api("POST", "/api/apply", { ...await applyInput(), ...(has("rearm") ? { rearm: true, owner: process.env.CODEX_THREAD_ID } : {}) })),
  spec: async () => console.log(await api("POST", "/api/spec", {})),
  reread: async () => console.log(await api("POST", "/api/reread", {})),
  discuss: async () => console.log(await api("POST", "/api/discuss", await stdinJSON())),
  "spec-migrate": async () => console.log(await api("POST", "/api/spec-migrate", {})),
  knowledge: async () => { const body = await api("GET", "/api/knowledge"); console.log(has("compact") ? JSON.stringify(agentIndex(JSON.parse(body))) : body); },
  sources: async () => {
    if (has("file")) {
      const file = opt("file", "");
      if (!file || fs.statSync(file).size > 200000) throw new Error("Файл выбора источников слишком большой");
      return console.log(await api("POST", "/api/knowledge-sources", JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""))));
    }
    if (has("prepare") || has("browse")) {
      fs.mkdirSync(DIR, { recursive: true });
      const memory = knowledge(process.cwd(), BASE, DIR);
      console.log(JSON.stringify(has("prepare") ? memory.sources.prepare(opt("topic", "")) : memory.sources.browse(opt("path", ""))));
    } else console.log(await api("GET", "/api/knowledge-sources"));
  },
  "knowledge-import": async () => console.log(await api("POST", "/api/knowledge-import", {})),
  "knowledge-retry": async () => console.log(await api("POST", "/api/knowledge-retry", {})),
  "knowledge-skip": async () => console.log(await api("POST", "/api/knowledge-skip", {})),
  state: async () => console.log(await api("GET", "/api/state")),
  wait: async () => printEvent(await api("GET", `/api/wait?timeout=${Number(opt("timeout", 280))}`)),
  monitor: async () => {
    if (["status", "stop", "event"].filter(has).length > 1) throw new Error("Выберите только один режим монитора");
    if (has("status")) console.log(await api("GET", "/api/monitor"));
    else if (has("event")) {
      const delivery = opt("event", "");
      if (!/^[0-9a-f-]{36}$/i.test(delivery)) throw new Error("--event: нужен идентификатор доставки");
      printEvent(await api("GET", `/api/monitor?delivery=${encodeURIComponent(delivery)}`));
    } else console.log(await api("POST", "/api/monitor", { action: has("stop") ? "stop" : "arm", owner: process.env.CODEX_THREAD_ID }));
  },
  watch: async () => {
    const seconds = (name, fallback) => {
      const value = Number(opt(name, fallback));
      if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name}: нужно положительное конечное число секунд`);
      return Math.max(5, value);
    };
    const timeout = Math.min(290, seconds("timeout", 280));
    const maxWait = seconds("max-wait", 1800);
    const began = performance.now();
    let last = { type: "timeout", waitingAnswers: 0, waitingDiscussions: 0 };
    for (;;) {
      const remaining = maxWait - (performance.now() - began) / 1000;
      if (remaining <= 0) break;
      const controller = new AbortController();
      // Bound each timer to avoid Node's timer overflow for very large max-wait values.
      const timer = setTimeout(() => controller.abort(), Math.min(remaining * 1000, 2147483647));
      try {
        const body = await api("GET", `/api/wait?timeout=${Math.min(timeout, remaining)}`, undefined, controller.signal);
        const event = JSON.parse(body);
        if (event.type !== "timeout") {
          printEvent(body, has("inbox"));
          return;
        }
        last = event;
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally { clearTimeout(timer); }
    }
    console.log(JSON.stringify({ ...last, expired: true, ...(has("inbox") ? { name: NAME } : {}) }));
  },
  status: async () => {
    const s = JSON.parse(await api("GET", "/api/state"));
    console.log(JSON.stringify({ name: NAME, title: s.title, url: readJSON(INFO)?.url, counts: countQ(s.nodes), queue: s.queueLength, finished: s.finished }, null, 2));
  },
  list: async () => {
    console.log(JSON.stringify(await listMaps(), null, 2));
  },
  report: async () => { const md = await api("GET", "/api/report"); const f = path.join(DIR, "report.md"); fs.writeFileSync(f, md); console.log(`Отчёт сохранён: ${f}`); },
  stop: async () => {
    if (await alive()) { await api("POST", "/api/stop", {}); for (let i = 0; i < 20 && await alive(); i++) await new Promise(r => setTimeout(r, 150)); }
    console.log("Сервер карты остановлен. Карта сохранена в " + STATE); },
};
if (!commands[cmd]) { console.error("Команды: start | init | wait | watch | monitor | transfer | apply | spec | reread | discuss | state | node | branch | index [--questions] | search | related | status | report | stop | list | config | sources | knowledge | knowledge-import | knowledge-retry | knowledge-skip | spec-migrate | serve"); process.exit(1); }
commands[cmd]().catch(e => { console.error(e && e.message || e); process.exit(1); });
