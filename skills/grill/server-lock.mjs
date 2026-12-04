import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

// Publish ownership atomically, before a server loads or changes map state.
export function acquireServerLock(dir) {
  const token = randomUUID(), lock = path.join(dir, "server.lock");
  const prepared = path.join(dir, "server-lock-" + token), marker = "owner-" + token + ".json";
  fs.mkdirSync(prepared);
  fs.writeFileSync(path.join(prepared, marker), JSON.stringify({ pid: process.pid }));
  try {
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        fs.renameSync(prepared, lock);
        return () => {
          try { fs.unlinkSync(path.join(lock, marker)); fs.rmdirSync(lock); } catch {}
        };
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)) throw error;
      }
      const entries = fs.readdirSync(lock);
      if (!entries.length) { try { fs.rmdirSync(lock); } catch {} continue; }
      if (entries.length !== 1 || !/^owner-[0-9a-f-]+\.json$/.test(entries[0])) break;
      const old = path.join(lock, entries[0]);
      let owner;
      try { owner = JSON.parse(fs.readFileSync(old, "utf8")); } catch { break; }
      if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) break;
      let dead = false;
      try { process.kill(owner.pid, 0); } catch (error) { dead = error.code === "ESRCH"; }
      if (!dead) break;
      // Only remove the dead owner's unique marker; never delete a replacement lock.
      try { fs.unlinkSync(old); fs.rmdirSync(lock); } catch {}
    }
    throw new Error("Сервер этой карты уже запущен или его блокировка требует проверки");
  } finally {
    if (fs.existsSync(prepared)) { fs.unlinkSync(path.join(prepared, marker)); fs.rmdirSync(prepared); }
  }
}
