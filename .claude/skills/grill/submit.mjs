// Preflight every result before publishing; the server owns semantic validation.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { preflightFiles } from "./result-preflight.mjs";

import { changeView } from "./changes.mjs";
import { setTimeout as sleep } from "node:timers/promises";

export function parseSubmit(args) {
  const options = { files: [], route: [], rearm: false };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === "--changes" || key === "--follow-files") {
      if (seen.has(key)) throw new Error("Повтор аргумента submit");
      seen.add(key);
      if (key === "--changes") options.changes = true;
      else options.follow = true;
      continue;
    }
    if (key === "--rearm") {
      if (options.rearm) throw new Error("Повтор --rearm");
      options.rearm = true; continue;
    }
    if (!["--inbox", "--token", "--file", "--dir", "--name", "--hub-epoch", "--wait", "--seen"].includes(key) || !args[i + 1] || args[i + 1].startsWith("--")) throw new Error("Некорректные аргументы submit");
    if (key !== "--file" && seen.has(key)) throw new Error("Повтор аргумента submit");
    seen.add(key);
    const value = args[++i];
    if (key === "--wait") {
      options.wait = Number(value);
      if (!Number.isInteger(options.wait) || options.wait < 5 || options.wait > 290) throw new Error("--wait: от 5 до 290 секунд");
    } else if (key === "--file") options.files.push(value);
    else if (["--dir", "--name", "--hub-epoch"].includes(key)) options.route.push(key, value);
    else options[key.slice(2)] = value;
  }
  if (options.wait && options.rearm) throw new Error("--wait несовместим с --rearm");
  if (options.follow) {
    if (options.files.length || !options.inbox || !options.token) throw new Error("--follow-files требует --inbox и --token без --file");
    options.changes = true;
  }
  if (options.changes && !options.wait) throw new Error("--changes требует --wait");
  if (options.seen && (!options.changes || !/^[a-f0-9]{24}$/.test(options.seen))) throw new Error("Некорректный --seen");
  return options;
}

function sameDelivery(event, header) {
  return event.token === header.token && event.type === header.type && event.id === header.id && event.hubEpoch === header.hubEpoch;
}

export function submit(options, run = spawnSync) {
  preflightFiles(options);
  const previous = JSON.parse(fs.readFileSync(options.inbox, "utf8").replace(/^\uFEFF/, ""));
  const eventType = previous.type;
  const cli = fileURLToPath(new URL("./grill.mjs", import.meta.url));
  const receipts = [];
  for (let i = 0; i < options.files.length; i++) {
    const final = i === options.files.length - 1;
    const execution = run(process.execPath, [cli, "apply", "--file", options.files[i], "--token", options.token, ...options.route, ...(final && options.rearm ? ["--rearm"] : [])], { encoding: "utf8", windowsHide: true, maxBuffer: 2000000 });
    if (execution.error || execution.status !== 0) {
      return { ok: false, phase: "apply", index: i, receipts, uncertain: true, error: execution.error?.message || execution.stderr?.trim() || `CLI exit ${execution.status}` };
    }
    let receipt;
    try { receipt = JSON.parse(execution.stdout); }
    catch { return { ok: false, phase: "receipt", index: i, receipts, uncertain: true, error: "Ответ apply не является JSON; проверьте receipt перед повтором" }; }
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return { ok: false, phase: "receipt", index: i, receipts, uncertain: true, error: "Неизвестная форма receipt; проверьте применение перед повтором" };
    receipts.push(receipt);
    if (receipt.ok !== true || (!final && (receipt.staged !== true || receipt.committed !== false || receipt.nextPart !== i + 1)) || (final && (receipt.staged === true || receipt.committed === false))) {
      return { ok: false, phase: "receipt", index: i, receipts, error: "Применение не подтверждено; проверьте результат без повторной отправки" };
    }
  }
  const applied = { ok: true, applied: true, files: options.files.length, receipts };
  if (!options.wait || eventType === "finish") return applied;
  // Only explicit blocking mode; an active monitor or finish boundary forbids fetching.
  const read = args => {
    const execution = run(process.execPath, [cli, ...args, ...options.route], { encoding: "utf8", windowsHide: true, maxBuffer: 4000000 });
    if (execution.error || execution.status !== 0) throw new Error(execution.error?.message || execution.stderr?.trim() || `CLI exit ${execution.status}`);
    return JSON.parse(execution.stdout);
  };
  try {
    const monitor = read(["monitor", "--status"]);
    if (monitor.phase !== "off") return { ...applied, next: null, waitingSkipped: "monitor-active" };
    const state = read(["state"]);
    if (!state.actionQueue || typeof state.actionQueue.paused !== "boolean") throw new Error("Неизвестная граница очереди");
    if (state.actionQueue.paused) return { ...applied, next: null, waitingSkipped: "finish-boundary" };
    if (state.currentWork) return { ...applied, next: null, waitingSkipped: "reserved-work" };
    const next = read(["wait", "--timeout", String(options.wait), "--inbox"]);
    if (next.inbox && next.token && fs.statSync(next.inbox).size <= (options.changes ? 128000 : 6000)) {
      if (fs.realpathSync(next.inbox) !== fs.realpathSync(options.inbox)) throw new Error("Путь следующего inbox не совпадает с картой");
      const event = JSON.parse(fs.readFileSync(next.inbox, "utf8").replace(/^\uFEFF/, ""));
      if (!sameDelivery(event, next)) throw new Error("Следующий inbox изменился; проверьте доставку");
      if (options.changes) {
        const view = changeView(previous, event, next, options.seen);
        if (view && Buffer.byteLength(JSON.stringify({ ...applied, next: view })) <= 16000) return { ...applied, next: view };
      }
      const bundled = { ...applied, next: { ...next, event } };
      if (Buffer.byteLength(JSON.stringify(bundled)) <= 8000) return bundled;
    }
    return { ...applied, next };
  } catch (error) {
    return { ...applied, ok: false, phase: "next-event", error: error.message, instruction: "Результат уже применён. Проверьте ожидание/inbox; не отправляйте результат повторно." };
  }
}

// One explicitly armed consumer. Publish by atomic rename into a trusted map directory.
export async function followFiles(options, emit = value => console.log(JSON.stringify(value)), run = spawnSync) {
  let { token, seen } = options;
  const epochAt = options.route.indexOf("--hub-epoch");
  const current = () => JSON.parse(fs.readFileSync(options.inbox, "utf8"));
  let expected = { ...current(), token, hubEpoch: epochAt < 0 ? undefined : options.route[epochAt + 1] };
  for (;;) {
    const matches = () => {
      const event = current();
      if (!sameDelivery(event, expected) || !/^[a-f0-9-]{36}$/.test(token)) throw new Error("Доставка inbox изменилась");
    };
    matches();
    const file = path.join(path.dirname(options.inbox), "result-" + token + ".json");
    if (fs.existsSync(file)) throw new Error("Файл уже существует. Проверьте receipt перед отправкой.");
    emit({ ready: token, type: expected.type, id: expected.id, hubEpoch: expected.hubEpoch, file });
    const deadline = Date.now() + 1800000;
    while (!fs.existsSync(file)) {
      if (Date.now() > deadline) throw new Error("Истекло ожидание файла. Проверьте зарезервированное событие.");
      await sleep(200);
    }
    matches();
    if (!fs.lstatSync(file).isFile()) throw new Error("Нужен обычный файл результата");
    const result = submit({ ...options, token, seen, files: [file] }, run);
    emit(result);
    if (!result.ok || !result.next?.token) return result;
    expected = result.next;
    token = result.next.token;
    seen = result.next.background?.key;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseSubmit(process.argv.slice(2));
    const result = options.follow ? await followFiles(options) : submit(options);
    if (!options.follow) console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(`Отправка результата остановлена: ${error.message}`);
    process.exitCode = 1;
  }
}
