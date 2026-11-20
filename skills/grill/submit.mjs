// Preflight every result before publishing; the server owns semantic validation.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { preflightFiles } from "./result-preflight.mjs";

export function parseSubmit(args) {
  const options = { files: [], route: [], rearm: false };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === "--rearm") {
      if (options.rearm) throw new Error("Повтор --rearm");
      options.rearm = true; continue;
    }
    if (!["--inbox", "--token", "--file", "--dir", "--name", "--hub-epoch"].includes(key) || !args[i + 1] || args[i + 1].startsWith("--")) throw new Error("Некорректные аргументы submit");
    if (key !== "--file" && seen.has(key)) throw new Error("Повтор аргумента submit");
    seen.add(key);
    const value = args[++i];
    if (key === "--file") options.files.push(value);
    else if (["--dir", "--name", "--hub-epoch"].includes(key)) options.route.push(key, value);
    else options[key.slice(2)] = value;
  }
  return options;
}

export function submit(options, run = spawnSync) {
  preflightFiles(options);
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
    receipts.push(receipt);
    if (receipt.ok !== true || (!final && (receipt.staged !== true || receipt.committed !== false || receipt.nextPart !== i + 1)) || (final && receipt.staged === true)) {
      return { ok: false, phase: "receipt", index: i, receipts, error: "Применение не подтверждено; проверьте результат без повторной отправки" };
    }
  }
  return { ok: true, files: options.files.length, receipts };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = submit(parseSubmit(process.argv.slice(2)));
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(`Отправка результата остановлена: ${error.message}`);
    process.exitCode = 1;
  }
}
