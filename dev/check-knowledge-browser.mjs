// Optional real-browser checks using built-in CDP/WebSocket, without installed packages.
// Node 22+; set GRILL_BROWSER to a Chromium executable on other platforms.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const executable = [process.env.GRILL_BROWSER, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(p => p && fs.existsSync(p));
if (!executable || typeof WebSocket === "undefined") { console.log("Browser checks skipped: Chromium and Node 22+ required"); process.exit(0); }
const cli = fileURLToPath(new URL("../skills/grill/grill.mjs", import.meta.url));
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "grill-knowledge-browser-")), dir = path.join(cwd, "maps"), profile = path.join(cwd, "browser");
const sleep = ms => new Promise(r => setTimeout(r, ms));
let server, browser, ws, url, sequence = 0;
const pending = new Map();
async function until(fn) { for (let i = 0; i < 150; i++) { const value = await fn(); if (value) return value; await sleep(100); } throw new Error("Timed out"); }
function cdp(method, params = {}) {
  return new Promise((resolve, reject) => { const id = ++sequence; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
}
async function js(expression) {
  const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
  return r.result.value;
}
async function api(route, body) {
  const r = await fetch(url + "api/" + route, { method: body === undefined ? "GET" : "POST", headers: { "x-grill": "1", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  assert.equal(r.status, 200, await r.clone().text()); return r.json();
}
const click = selector => js(`document.querySelector(${JSON.stringify(selector)}).click()`);
const input = (selector, text) => js(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(text)};e.dispatchEvent(new Event("input",{bubbles:true}));})()`);
const menu = id => js(`document.querySelector('[data-id="${id}"]').dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:100,clientY:100}))`);
async function end(child) { if (!child || child.exitCode !== null) return; const ended = new Promise(r => child.once("exit", r)); child.kill(); await ended; }
try {
  server = spawn(process.execPath, [cli, "serve", "--dir", dir, "--name", "check", "--port", "0", "--lang", "en"], { cwd, stdio: "ignore", windowsHide: true });
  await until(() => { try { const info = JSON.parse(fs.readFileSync(path.join(dir, "check", "server.json"))); url = info.url; return true; } catch { return false; } });
  await api("init", { title: "Browser check", questions: [{ q: "Existing question", options: ["Yes", "No"] }] });
  browser = spawn(executable, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank"], { stdio: "ignore", windowsHide: true });
  const port = await until(() => { try { return Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]); } catch { return false; } });
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  ws = new WebSocket(pages.find(p => p.type === "page").webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener("open", r, { once: true }));
  ws.addEventListener("message", e => { const m = JSON.parse(e.data), p = pending.get(m.id); if (p) { pending.delete(m.id); if (m.error) p.reject(new Error(JSON.stringify(m.error))); else p.resolve(m.result); } });
  await cdp("Page.navigate", { url }); await until(() => js("typeof loaded!=='undefined'&&loaded"));
  fs.writeFileSync(path.join(cwd, "docs/vgril/manual.md"), "# Snapshot\n<script>window.injected=true</script>\n[Missing](absent.md)\n[Local](http://localhost:4777)");
  for (const language of ["en", "ru"]) {
    await api("locale", { language }); await js("globalThis.__beforeKnowledgeReload=1"); await cdp("Page.reload");
    await until(() => js(`typeof __beforeKnowledgeReload==="undefined"&&typeof loaded!=="undefined"&&loaded&&typeof renderPanel==="function"&&document.documentElement.lang==="${language}"`));
    fs.writeFileSync(path.join(cwd, "large.txt"), "x".repeat(200001));
    await click("#bSpecMenu"); await click("#bKnowledgeFiles"); await click('[data-act="files-list"]');
    await until(() => js('!knowledgeFilesBusy&&!!document.querySelector(\'[data-ignore-path="large.txt"]\')'));
    assert.match(await js('document.querySelector("#panel").textContent'), language === "en" ? /too large/ : /слишком большой/);
    await click('[data-ignore-path="large.txt"]');
    await until(() => js('!knowledgeFilesBusy&&knowledgeFiles.ignored.includes("large.txt")'));
    assert.equal((await api("knowledge")).warnings.length, 0);
    await click('[data-act="files-ignored"]');
    assert.ok(await js('!!document.querySelector(\'[data-ignore-path="large.txt"]\')'));
    await click('[data-ignore-path="large.txt"]');
    await until(() => js('!knowledgeFilesBusy&&!knowledgeFiles.ignored.includes("large.txt")'));
    await click('[data-act="files-active"]');
    await click('[data-ignore-path="large.txt"]');
    await until(() => js('!knowledgeFilesBusy&&knowledgeFiles.ignored.includes("large.txt")'));
    await click('[data-act="files-active"]');
    await click('[data-act="files-directories"]');
    assert.ok(await js('!!document.querySelector(\'[data-folder="docs/"]\')'));
    assert.equal(await js('!!document.querySelector(\'[data-ignore-path="docs/vgril/"]\')'), false);
    await click('[data-folder="docs/"]');
    assert.ok(await js('!!document.querySelector(\'[data-ignore-path="docs/vgril/"]\')'));
    if (process.env.GRILL_FILES_SCREENSHOT) {
      const shot = await cdp("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(process.env.GRILL_FILES_SCREENSHOT + `-${language}-tree.png`, Buffer.from(shot.data, "base64"));
    }
    await input("#knowledgeSearch", "VGRIL");
    assert.ok(await js('!!document.querySelector(\'[data-ignore-path="docs/vgril/"]\')'));
    await click('[data-ignore-path="docs/vgril/"]');
    await until(() => js('!knowledgeFilesBusy&&knowledgeFiles.ignored.includes("docs/vgril/")'));
    await click('[data-act="files-ignored"]');
    await click('[data-ignore-path="docs/vgril/"]');
    await until(() => js('!knowledgeFilesBusy&&!knowledgeFiles.ignored.includes("docs/vgril/")'));
    await input("#knowledgeSearch", "");
    await click('[data-act="files-list"]');
    await input("#knowledgeSearch", "large");
    assert.ok(await js('!!document.querySelector(\'[data-ignore-path="large.txt"]\')'));
    await input("#knowledgeSearch", "no-such-file");
    assert.equal(await js('document.querySelectorAll("[data-ignore-path]").length'), 0);
    await input("#knowledgeSearch", "");
    // Capture both themes and viewport sizes while checking row overflow.
    for (const width of [390, 1280]) {
      await cdp("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
      await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: width === 390 ? "dark" : "light" }] });
      await click('[data-act="files-ignored"]');
      assert.equal(await js('document.querySelector("#panel .pb").scrollWidth<=document.querySelector("#panel .pb").clientWidth'), true);
      if (process.env.GRILL_FILES_SCREENSHOT) {
        const shot = await cdp("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(process.env.GRILL_FILES_SCREENSHOT + `-${language}-${width}.png`, Buffer.from(shot.data, "base64"));
      }
    }
    await api("knowledge-ignore", { path: "large.txt", ignored: false });
    fs.unlinkSync(path.join(cwd, "large.txt"));
    await click('[data-act="close"]');
    await js('panel={mode:"summary"};renderPanel()');
    await click('[data-act="knowledge-open"]'); await until(() => js('!!document.querySelector("[data-document]")'));
    await click('[data-document="docs/vgril/manual.md"]'); await until(() => js('!!document.querySelector("#panel pre")'));
    assert.equal(await js("window.injected"), undefined);
    assert.match(await js('document.querySelector("#panel pre").textContent'), /<script>/);
    assert.match(await js('document.querySelector("#panel").textContent'), language === "en" ? /Source unavailable/ : /Источник недоступен/);
    assert.match(await js('document.querySelector("#panel").textContent'), language === "en" ? /Local source/ : /Локальный источник/);
    assert.equal(await js('document.querySelector("[data-act=knowledge-open]").getAttribute("aria-expanded")'), "true");
    await click('[data-act="knowledge-open"]');
    assert.equal(await js('document.querySelector("#knowledgeDocuments").hidden'), true);
    assert.equal(await js('document.querySelector("[data-act=knowledge-open]").getAttribute("aria-expanded")'), "false");
    await js('renderPanel()');
    assert.equal(await js('document.querySelector("#knowledgeDocuments").hidden'), true, "Rerender must preserve collapse");
    await click('[data-act="knowledge-open"]');
    assert.equal(await js('document.querySelector("#knowledgeDocuments").hidden'), false);
    assert.match(await js('document.querySelector("#knowledgeDocuments pre").textContent'), /<script>/);
    await click('[data-act="knowledge-open"]');
    await js('window.realKnowledgeApi=api;window.resolveKnowledge=null;api=(p,b)=>p==="/api/knowledge"?new Promise(r=>resolveKnowledge=r):realKnowledgeApi(p,b)');
    await click('[data-act="knowledge-open"]');
    await click('[data-act="knowledge-open"]');
    await js('resolveKnowledge(knowledgeIndex);api=realKnowledgeApi');
    assert.equal(await js('document.querySelector("#knowledgeDocuments").hidden'), true, "Late loading must not reopen the section");
    if (process.env.GRILL_KNOWLEDGE_TOGGLE_SCREENSHOT) {
      await js('document.querySelector("[data-act=knowledge-open]").scrollIntoView({block:"center"})');
      const shot = await cdp("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(process.env.GRILL_KNOWLEDGE_TOGGLE_SCREENSHOT + `-${language}.png`, Buffer.from(shot.data, "base64"));
    }
    await api("actions/continue", {});
    await api("finish", {}); let event = await api("wait?timeout=5"); assert.equal(event.type, "knowledge");
    await api("apply", { type: "knowledge", token: event.token, error: "Simulated disk failure" });
    await js("poll(true)");
    assert.match(await js('document.querySelector("#panel").textContent'), /Simulated disk failure/);
    assert.equal(await js('!!document.querySelector("#panel [data-act=knowledge-retry]")'), false);
    await click('#bSpecMenu'); await click('#bKnowledgeFiles'); await until(() => js('!knowledgeFilesBusy'));
    await click('[data-act="knowledge-retry"]'); await until(async () => (await api("state")).actionQueue.slots === 1);
    event = await api("wait?timeout=5");
    await api("apply", { type: "knowledge", token: event.token, error: "Retry still failed" });
    await js("poll(true)"); await click('[data-act="knowledge-skip"]');
    await until(async () => (await api("state")).actionQueue.slots === 1);
    event = await api("wait?timeout=5"); assert.equal(event.type, "finish");
    await api("apply", { type: "finish", token: event.token, summary: "Skipped explicitly" });
    await js("poll(true)");
    await js('openPanel({mode:"summary"})');
    assert.match(await js('document.querySelector("#panel").textContent'), language === "en" ? /Knowledge saving skipped by the user/ : /Сохранение знаний пропущено пользователем/);
  }
  fs.writeFileSync(path.join(cwd, "README.md"), "# Launch topic");
  for (const language of ["en", "ru"]) {
    await api("locale", { language }); await cdp("Page.reload");
    await until(() => js(`typeof loaded!=="undefined"&&loaded&&document.documentElement.lang==="${language}"`));
    const expected = await api("knowledge-sources");
    await api("knowledge-sources", { expected, selection: { status: "selected", topic: "Authentication <script>window.injected=true</script>", roots: [{ path: "README.md", reason: "Project goals" }] } });
    await click("#bSpecMenu"); await click("#bKnowledgeFiles");
    await until(() => js('!knowledgeFilesBusy&&knowledgeFiles?.selection?.roots.length===1'));
    assert.equal(await js("window.injected"), undefined);
    await click('[data-act="sources-edit"]');
    await input("#knowledgeSourcePaths", "README.md\nmissing.md");
    await js("poll(true)");
    assert.equal(await js('document.querySelector("#knowledgeSourcePaths").value'), "README.md\nmissing.md");
    await click('[data-act="sources-save"]');
    await until(() => js('!knowledgeFilesBusy&&!!knowledgeFilesError'));
    assert.equal(await js('document.querySelector("#knowledgeSourcePaths").value'), "README.md\nmissing.md");
    await input("#knowledgeSourcePaths", "README.md\ndocs/vgril/");
    await click('[data-act="sources-save"]');
    await until(() => js('!knowledgeFilesBusy&&!knowledgeSourceDraft&&knowledgeFiles.selection.roots.length===2'));
    assert.equal((await api("knowledge-sources")).roots[0].reason, "Project goals");
    await click('[data-act="sources-edit"]');
    const previous = await api("knowledge-sources");
    await api("knowledge-sources", { expected: previous, selection: { ...previous, topic: "Changed in another tab" } });
    await click('[data-act="sources-save"]');
    await until(() => js('!knowledgeFilesBusy&&!!knowledgeFilesError'));
    assert.ok(await js("!!knowledgeSourceDraft"), "Conflict retains draft");
    await click('[data-act="sources-cancel"]'); await click('[data-act="files-refresh"]');
    await until(() => js('!knowledgeFilesBusy&&knowledgeFiles.selection.topic==="Changed in another tab"'));
    await click('[data-act="sources-edit"]');
    for (const width of [390, 1280]) {
      await cdp("Emulation.setDeviceMetricsOverride", { width, height: 950, deviceScaleFactor: 1, mobile: false });
      assert.equal(await js('document.querySelector("#panel .pb").scrollWidth<=document.querySelector("#panel .pb").clientWidth'), true);
      if (process.env.GRILL_FILES_SCREENSHOT) {
        const shot = await cdp("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(process.env.GRILL_FILES_SCREENSHOT + `-${language}-sources-${width}.png`, Buffer.from(shot.data, "base64"));
      }
    }
    await input("#knowledgeSourcePaths", ""); await click('[data-act="sources-save"]');
    await until(() => js('!knowledgeFilesBusy&&!knowledgeSourceDraft&&knowledgeFiles.selection.roots.length===0'));
    assert.ok(!(await api("knowledge")).documents.some(d => d.path === "README.md"));
    await click('[data-act="close"]');
  }
  console.log("Knowledge browser checks passed: documents, snapshots, link availability, retry, explicit skip, RU/EN");
} finally {
  // Close Chromium normally so its profile-owning subprocesses exit on Windows.
  if (ws?.readyState === WebSocket.OPEN) {
    await Promise.race([cdp("Browser.close").catch(() => {}), sleep(2000)]);
    if (browser?.exitCode === null) await Promise.race([new Promise(resolve => browser.once("exit", resolve)), sleep(2000)]);
  }
  ws?.close(); await end(browser); await end(server);
  try { fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
  catch (error) {
    if (!["EBUSY", "ENOTEMPTY", "EPERM"].includes(error.code)) throw error;
    console.warn(`Browser profile cleanup deferred (${error.code}); retained ${cwd}`);
  }
}
