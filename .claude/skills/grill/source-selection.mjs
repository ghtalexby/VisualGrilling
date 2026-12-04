// Bounded discovery and per-map source policy. This module never starts a model.
import fs from "node:fs";
import path from "node:path";

const fail = message => { throw new Error(message); };
const key = value => process.platform === "win32" ? value.toLowerCase() : value;
export const validSourcePath = value => typeof value === "string" && value.length > 0 && value.length <= 1000 && value === value.trim() && !value.includes("\\") && !value.replace(/\/$/, "").split("/").some(part => !part || part === "." || part === ".." || /[:\x00-\x1f]/.test(part) || process.platform === "win32" && (/[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)));
export const matchesSource = (relative, roots) => roots.some(p => p.endsWith("/") ? key(relative).startsWith(key(p)) : key(relative) === key(p));

export function sourceSelection(project, map, { safe, atomic, locked, ignoredPaths, excluded, maps }) {
  const file = () => safe(map, "knowledge-sources.json", true);
  function validate(value) {
    if (!value || !["pending", "selected"].includes(value.status) || typeof value.topic !== "string" || value.topic.length > 3000 || !Array.isArray(value.roots) || value.roots.length > 100 || value.roots.some(r => !r || !validSourcePath(r.path) || typeof r.reason !== "string" || !r.reason.trim() || r.reason.length > 500) || new Set(value.roots.map(r => key(r.path))).size !== value.roots.length || value.status === "pending" && value.roots.length) fail("Некорректный выбор источников карты");
    return { status: value.status, topic: value.topic, roots: value.roots.map(({ path, reason }) => ({ path, reason })) };
  }
  function get() {
    const target = file();
    if (!fs.existsSync(target)) return null;
    if (fs.statSync(target).size > 200000) fail("Некорректный выбор источников карты");
    return validate(JSON.parse(fs.readFileSync(target, "utf8")));
  }
  function allowed(relative) {
    const parts = relative.replace(/\/$/, "").split("/");
    if (parts.some((part, i) => excluded(part, i > 0 && parts[0].toLowerCase() === "docs"))) return false;
    if (matchesSource(relative, ignoredPaths())) return false;
    const absolute = path.resolve(project, relative);
    if (key(maps) !== key(project)) return key(absolute) !== key(maps) && !key(absolute).startsWith(key(maps + path.sep));
    // Older/custom layouts put maps beside authored project files. Exclude actual
    // map directories, not every child of the project root.
    if (key(map) !== key(project) && (key(absolute) === key(map) || key(absolute).startsWith(key(map + path.sep)))) return false;
    const first = path.join(project, parts[0]);
    let info;
    try { info = fs.lstatSync(first); } catch (error) { if (error.code !== "ENOENT") throw error; }
    if (info?.isDirectory() && ["state.json", "knowledge-sources.json"].some(name => fs.existsSync(path.join(first, name)))) return false;
    const legacy = fs.existsSync(path.join(project, "state.json")) || key(map) === key(project);
    const runtimeNames = ["state.json", "state.before-reread.json", "server.json", "session.md", "inbox.json", "report.md", "knowledge-sources.json", "knowledge-index.json", "knowledge-agent-index.json", "images", "hub-lifecycle.json", "agent-connection.json", "board.json"];
    return !legacy || !runtimeNames.includes(key(parts[0]));
  }
  function stat(relative) {
    if (!validSourcePath(relative) || !allowed(relative)) fail("Источник исключён из анализа");
    const directory = relative.endsWith("/");
    const target = directory ? path.dirname(safe(project, relative + "__source_probe__")) : safe(project, relative);
    const info = fs.lstatSync(target);
    if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) fail("Недопустимый путь источника");
    return info;
  }
  function set(value, expected) {
    return locked(() => {
      const current = get();
      if (JSON.stringify(current) !== JSON.stringify(expected)) fail("Выбор источников изменился; обновите список");
      const next = validate(value);
      if (next.status !== "selected") fail("Нужен завершённый выбор источников");
      for (const root of next.roots) stat(root.path);
      atomic(file(), JSON.stringify(next, null, 2));
      return next;
    });
  }
  function prepare(topic) {
    return locked(() => {
      const current = get();
      if (current) return current;
      if (fs.existsSync(safe(map, "state.json"))) fail("Для существующей карты используйте явный выбор источников");
      const next = validate({ status: "pending", topic, roots: [] });
      atomic(file(), JSON.stringify(next, null, 2));
      return next;
    });
  }
  function browse(relative = "") {
    if (relative) { if (!relative.endsWith("/")) fail("Укажите каталог с завершающим слешем"); stat(relative); }
    const entries = [], directory = fs.opendirSync(path.resolve(project, relative));
    let inspected = 0, truncated = false;
    try {
      let entry;
      while ((entry = directory.readSync())) {
        if (++inspected > 200) { truncated = true; break; }
        const rel = relative + entry.name + (entry.isDirectory() ? "/" : "");
        if (entry.isSymbolicLink() || !allowed(rel) || !entry.isDirectory() && !entry.isFile()) continue;
        entries.push({ path: rel, kind: entry.isDirectory() ? "directory" : "file" });
      }
    } finally { directory.closeSync(); }
    return { path: relative, entries, truncated, inspected: Math.min(inspected, 200), ignored: ignoredPaths() };
  }
  return { get, set, prepare, browse, stat };
}
