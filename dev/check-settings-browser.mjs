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
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "grill-settings-browser-")), dir = path.join(cwd, "maps"), profile = path.join(cwd, "browser");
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
  const output = fileURLToPath(new URL("../output/settings/", import.meta.url));
  fs.mkdirSync(output, { recursive: true });
  const card = (await api("state")).nodes.find(n => n.kind === "q");
  const verdict = "Домен и сервер уже есть. Укажите адрес домена, ОС сервера и ограничения по срокам.";
  await api("answer", { id: card.id, answer: "Домен и сервер уже есть — укажу данные" });
  const answer = await api("wait?timeout=5");
  await api("apply", { type: "answer", id: card.id, token: answer.token, status: "weak", verdict, ancestors: [], coverage: { resolved: false, reason: "Missing details", sources: [], gaps: [{ gap: "Hosting details", questionIds: [card.id] }] } });
  for (const language of ["en", "ru"]) {
    await api("locale", { language }); await js("globalThis.settingsReloadMarker=1"); await cdp("Page.reload");
    await until(() => js(`typeof settingsReloadMarker==="undefined"&&typeof loaded!=="undefined"&&loaded&&document.documentElement.lang==="${language}"`));
    await js(`openPanel({mode:"node",id:${JSON.stringify(card.id)},tab:"discuss"})`);
    await input("#fMsg", "Existing draft");
    await click('[data-tab="answer"]');
    const beforeDiscuss = (await api("actions")).actions.length;
    await click('[data-act="discuss-verdict"]');
    assert.equal(await js('panel.tab'), "discuss");
    assert.equal(await js('document.querySelector("#fMsg").value'), "Existing draft");
    assert.equal(await js('document.querySelector("[data-current-verdict] p").textContent'), verdict);
    assert.equal((await api("actions")).actions.length, beforeDiscuss, "Opening discussion sends no synthetic input");
    assert.equal((await api("state")).nodes.find(n => n.id === card.id).chat?.length || 0, 0);
    const verdictShot = await cdp("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(output, `${language}-verdict-discussion.png`), Buffer.from(verdictShot.data, "base64"));
    await click("#bSpecMenu");
    assert.equal(await js('document.querySelector("#specMenu").lastElementChild.id'), "bSettings");
    await click("#bSettings");
    assert.deepEqual(await js('(()=>{const e=document.querySelector("#processingDelay");return [e.min,e.max,e.step]})()'), ["0", "30", "1"]);
    await input("#processingDelay", "0");
    assert.match(await js('document.querySelector("#processingHint").textContent'), language === "en" ? /immediately/ : /сразу/);
    await js('document.querySelector("#processingDelay").focus()');
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
    assert.equal(await js('document.querySelector("#processingDelay").value'), "1");
    await input("#processingDelay", "15"); await input("#autoReread", "manual");
    await js("poll(true)");
    assert.equal(await js('document.querySelector("#processingDelay").value'), "15");
    assert.equal(await js('document.querySelector("#autoReread").value'), "manual");
    await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
    for (const theme of ["light", "dark", "blue", "system"]) {
      await input("#mapTheme", theme); await click('[data-act="save-settings"]');
      await until(() => js('!processingSaving&&panel.saved'));
      assert.deepEqual((await api("state")).processing, { delaySeconds: 15, autoReread: false, theme, autoCenter: false });
      assert.equal(await js('document.documentElement.dataset.theme'), theme);
      const bg = await js('getComputedStyle(document.body).backgroundColor');
      assert.equal(bg, theme === "light" ? "rgb(233, 237, 241)" : theme === "blue" ? "rgb(16, 31, 56)" : "rgb(14, 19, 26)");
    }
    // Closing and reopening a drawer during save must not strand disabled controls.
    await js('globalThis.originalSettingsApi=api;api=(route,body)=>route==="/api/settings"?new Promise((resolve,reject)=>setTimeout(()=>originalSettingsApi(route,body).then(resolve,reject),350)):originalSettingsApi(route,body)');
    await click('[data-act="save-settings"]');
    await click('[data-act="close"]'); await click("#bSpecMenu"); await click("#bSettings");
    await until(() => js('!processingSaving'));
    assert.equal(await js('document.querySelector("#processingDelay").disabled'), false);
    await js('api=originalSettingsApi');
    // Keep the unsaved draft and show an inline error on rejected settings.
    await js('globalThis.originalSettingsApi=api;api=(route,body)=>route==="/api/settings"?Promise.reject(new Error("Fixture rejection")):originalSettingsApi(route,body)');
    await input("#processingDelay", "30"); await click('[data-act="save-settings"]');
    await until(() => js('!processingSaving&&!!processingError'));
    assert.equal(await js('document.querySelector("#processingDelay").value'), "30");
    assert.match(await js('document.querySelector("#panel").textContent'), /Fixture rejection/);
    await js('api=originalSettingsApi');
    await js('document.querySelector("#autoCenter").checked=true;document.querySelector("#autoCenter").dispatchEvent(new Event("input",{bubbles:true}))');
    await click('[data-act="save-settings"]'); await until(() => js('!processingSaving&&panel.saved'));
    await js('stopGlide();px=987;py=654;zoom=.4;applyView()');
    await click('[data-flt="open"]');
    const fitted = await js('[px,py,zoom]');
    await js('fitMap()'); assert.deepEqual(await js('[px,py,zoom]'), fitted, "Filter uses the same fit as double-click");
    await js('document.querySelector("#autoCenter").checked=false;document.querySelector("#autoCenter").dispatchEvent(new Event("input",{bubbles:true}))');
    await click('[data-act="save-settings"]'); await until(() => js('!processingSaving&&panel.saved'));
    await js('stopGlide();px=987;py=654;zoom=.4;applyView()');
    await click('[data-flt="open"]');
    assert.deepEqual(await js('[px,py,zoom]'), [987,654,.4], "Disabled filter centering preserves the viewport");
    for (const width of [1280, 390]) {
      await input("#mapTheme", width === 390 ? "blue" : "light"); await click('[data-act="save-settings"]');
      await until(() => js('!processingSaving&&panel.saved'));
      await cdp("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(150); await js("fitMap()");
      assert.ok(await js('document.querySelector("#panel .pb").scrollWidth<=document.querySelector("#panel .pb").clientWidth+1'), "Settings overflow");
      const shot = await cdp("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(output, `${language}-${width}.png`), Buffer.from(shot.data, "base64"));
      await js('document.querySelector("#panel .pb").scrollTop=9999');
      const lower = await cdp("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(output, `${language}-${width}-lower.png`), Buffer.from(lower.data, "base64"));
      await js('document.querySelector("#panel .pb").scrollTop=0');
    }
    await js("globalThis.settingsReloadMarker=1"); await cdp("Page.reload"); await until(() => js('typeof settingsReloadMarker==="undefined"&&typeof loaded!=="undefined"&&loaded&&S.processing?.theme==="blue"'));
    await click("#bSpecMenu"); await click("#bSettings");
    assert.equal(await js('document.querySelector("#processingDelay").value'), "30");
  }
  await js(`openPanel({mode:"node",id:${JSON.stringify(card.id)},tab:"answer"})`);
  await click('[data-act="discuss-verdict"]'); await input("#fMsg", "Please reconsider the hosting details"); await click('[data-act="discuss"]');
  await until(async () => (await api("actions")).actions.some(a => a.route === "/api/discuss"));
  const discussion = (await api("actions")).actions.find(a => a.route === "/api/discuss");
  assert.equal(discussion.body.quote, verdict); assert.equal(discussion.body.about, "verdict");
  console.log("Settings browser checks passed: EN/RU, range keyboard, drafts, errors, persistence, themes, 390/1280px");
} finally {
  if (ws?.readyState === WebSocket.OPEN) {
    await Promise.race([cdp("Browser.close").catch(() => {}), sleep(2000)]);
    if (browser?.exitCode === null) await Promise.race([new Promise(resolve => browser.once("exit", resolve)), sleep(2000)]);
  }
  ws?.close(); await end(browser); await end(server);
}
