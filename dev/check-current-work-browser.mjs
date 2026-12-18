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
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "grill-work-browser-")), dir = path.join(cwd, "maps"), profile = path.join(cwd, "browser");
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
  assert.equal(await js('document.querySelector("#bStop").title'), "Stop map processing");

  await js('document.querySelector("#bStop").click()');
  assert.equal(await js('document.querySelector("#stopDialog").open'), true);
  assert.equal(await js('document.activeElement.id'), "stopNo");
  assert.equal(await js('document.querySelector("#stopDialogTitle").textContent'), "Stop the server?");
  if (process.env.GRILL_STOP_SCREENSHOT_DIR) {
    fs.mkdirSync(process.env.GRILL_STOP_SCREENSHOT_DIR, { recursive: true });
    for (const width of [1280, 390]) {
      await cdp("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
      for (const theme of ["light", "dark"]) {
        await js(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
        const shot = await cdp("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(path.join(process.env.GRILL_STOP_SCREENSHOT_DIR, `confirm-en-${theme}-${width}.png`), Buffer.from(shot.data, "base64"));
      }
    }
  }
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await until(() => js('!document.querySelector("#stopDialog").open'));
  assert.equal(await js('stopped'), false);
  await js('document.querySelector("#bStop").click();document.querySelector("#stopDialog [value=cancel]").click()');
  await until(() => js('!document.querySelector("#stopDialog").open'));
  assert.equal(await js('stopSending||stopped'), false);

  // Connection split control: keyboard, focus, endpoint, progress and responsive bounds.
  await js('document.querySelector("#bConnectionMenu").focus()');
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown" });
  assert.equal(await js('document.activeElement.id'), "bTransfer");
  assert.equal(await js('document.querySelector("#bTransfer").textContent'), "Continue in a new session");
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
  assert.equal(await js('document.querySelector("#connectionMenu").hidden'), true);
  assert.equal(await js('document.activeElement.id'), "bConnectionMenu");
  await js('window.transferApi=api;window.transferPoll=poll;window.transferCalls=[];poll=async()=>{};api=async(p,b)=>{transferCalls.push(p);return {id:"test",phase:"requested"}};openConnectionMenu();document.querySelector("#bTransfer").click()');
  await until(() => js('!resumeSending'));
  assert.deepEqual(await js('transferCalls'), ["/api/transfer"]);
  assert.equal(await js('document.querySelector("#bTransfer").disabled'), true);
  assert.equal(await js('document.querySelector("#transferStatus").textContent'), "Finishing current work…");
  for (const width of [1280, 390]) {
    await cdp("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const scheme of ["light", "dark"]) {
      await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
      await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      await js('openConnectionMenu()');
      assert.equal(await js('(()=>{const r=document.querySelector("#connectionMenu").getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight})()'), true);
      if (process.env.GRILL_TRANSFER_SCREENSHOT_DIR) {
        fs.mkdirSync(process.env.GRILL_TRANSFER_SCREENSHOT_DIR, { recursive: true });
        assert.equal(await js('document.querySelector("#connectionMenu").hidden'), false);
        const shot = await cdp("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(path.join(process.env.GRILL_TRANSFER_SCREENSHOT_DIR, `transfer-${width}-${scheme}.png`), Buffer.from(shot.data, "base64"));
      }
    }
  }
  await js('closeConnectionMenu();api=transferApi;poll=transferPoll;delete S.sessionTransfer;renderHeader()');
  await cdp("Emulation.clearDeviceMetricsOverride");
  await cdp("Emulation.setEmulatedMedia", { features: [] });

  // The split spec control keeps read-only navigation independent of generation.
  await js('window.specPoll=poll;poll=async()=>{};window.specAct=act;window.specCalls=[];act=async p=>{specCalls.push(p);await new Promise(r=>window.releaseSpec=r)}');
  assert.equal(await js('document.querySelector("#bSpec").textContent'), "Create spec");
  assert.equal(await js('document.querySelector(".actions").lastElementChild.id'), "specControl");
  await js('openPanel({mode:"summary"});document.querySelector("#bSpec").click()');
  assert.deepEqual(await js('specCalls'), ["/api/spec"]);
  assert.equal(await js('panel.mode'), "summary");
  assert.equal(await js('document.querySelector("#bSpec").textContent'), "Sending…");
  assert.equal(await js('document.querySelector("#bSpec").disabled'), true);
  assert.equal(await js('document.querySelector("#bSpec").getAttribute("aria-busy")'), "true");
  assert.equal(await js('getComputedStyle(document.querySelector("#bSpec"),"::before").animationName'), "reread-spin");
  await js('renderHeader();document.querySelector("#bSpec").click();document.querySelector("#bSpecMenu").click()');
  assert.deepEqual(await js('specCalls'), ["/api/spec"], "Repeated clicks during admission do not submit again");
  assert.equal(await js('document.querySelector("#specMenu").hidden'), false);
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  assert.equal(await js('getComputedStyle(document.querySelector("#bSpec"),"::before").animationName'), "none");
  await cdp("Emulation.setEmulatedMedia", { features: [] });
  await js('S.specPending={stage:"queued"};releaseSpec()');
  await until(() => js('!specSending'));
  assert.equal(await js('document.querySelector("#bSpec").textContent'), "Spec in progress…");
  assert.equal(await js('document.querySelector("#bSpec").getAttribute("aria-busy")'), "true");
  await js('delete S.specPending;window.specApi=api;api=async()=>{throw new Error("Spec admission failed")};act=specAct;document.querySelector("#bSpec").click()');
  await until(() => js('!specSending'));
  assert.equal(await js('document.querySelector("#bSpec").disabled'), false);
  assert.equal(await js('document.querySelector("#bSpec").getAttribute("aria-busy")'), "false");
  assert.equal(await js('document.querySelector("#errorToastText").textContent'), "Spec admission failed");
  await js('api=specApi;clearError();closeSpecMenu();act=async p=>{specCalls.push(p)}');
  await js('S.specUpdatedAt=Date.now();renderHeader()');
  assert.equal(await js('document.querySelector("#bSpec").textContent'), "Update spec");
  await js('S.specPending={stage:"thinking"};renderHeader();document.querySelector("#bSpecMenu").focus()');
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown" });
  assert.equal(await js('document.activeElement.id'), "bSummary");
  assert.equal(await js('document.querySelector("#bSpecMenu").getAttribute("aria-expanded")'), "true");
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
  assert.equal(await js('document.querySelector("#specMenu").hidden'), true);
  assert.equal(await js('document.activeElement.id'), "bSpecMenu");
  assert.equal(await js('panel.mode'), "summary", "Escape closes the menu without closing the drawer");
  await js('document.querySelector("#bSpecMenu").click();document.querySelector("#bSummary").click()');
  assert.equal(await js('panel.mode'), "summary");
  assert.deepEqual(await js('specCalls'), ["/api/spec"], "Opening Summary never sends spec or finish");
  await js('S.knowledgePending={stage:"blocked"};S.knowledgeResult={error:"Save failed"};S.failedKnowledgeFinish=true;renderPanel()');
  assert.deepEqual(await js('[...document.querySelectorAll("#panel [data-act]")].map(b=>b.dataset.act).filter(a=>!["close","copy","knowledge-open"].includes(a))'), []);
  assert.equal(await js('document.querySelector("#bKnowledgeFiles").parentElement.id'), "specMenu");
  await js('document.querySelector("#bSpecMenu").click();document.querySelector("#bSummary").focus()');
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  assert.equal(await js('document.activeElement.id'), "bKnowledgeFiles");
  await js('document.querySelector("#bKnowledgeFiles").click()');
  assert.equal(await js('document.querySelector("#specMenu").hidden'), true);
  assert.equal(await js('document.activeElement.id'), "bSpecMenu");
  await until(() => js('!knowledgeFilesBusy'));
  assert.equal(await js('!!document.querySelector("#panel [data-act=knowledge-retry]")'), true);
  assert.equal(await js('!!document.querySelector("#panel [data-act=knowledge-skip]")'), true);
  await js('document.querySelector("#panel [data-act=knowledge-retry]").click();document.querySelector("#panel [data-act=knowledge-skip]").click()');
  assert.deepEqual(await js('specCalls'), ["/api/spec", "/api/knowledge-retry", "/api/knowledge-skip"]);
  assert.equal(await js('(()=>{const before=panelSig();S.knowledgePending=null;S.knowledgeResult=null;S.failedKnowledgeFinish=false;return before!==panelSig()})()'), true);
  await js('renderPanel()');
  assert.equal(await js('!!document.querySelector("#panel [data-act=knowledge-retry]")'), false);
  for (const width of [1280, 390]) {
    await cdp("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const scheme of ["light", "dark"]) {
      await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
      await js('openPanel({mode:"summary"});openSpecMenu()');
      assert.equal(await js('(()=>{const r=document.querySelector("#specMenu").getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight})()'), true);
      if (process.env.GRILL_SPEC_SCREENSHOT_DIR) {
        fs.mkdirSync(process.env.GRILL_SPEC_SCREENSHOT_DIR, { recursive: true });
        const shot = await cdp("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(path.join(process.env.GRILL_SPEC_SCREENSHOT_DIR, `spec-${width}-${scheme}.png`), Buffer.from(shot.data, "base64"));
      }
    }
  }
  await js('document.querySelector("#ptitle").dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}));');
  assert.equal(await js('document.querySelector("#specMenu").hidden'), true);
  await js('openSpecMenu();document.querySelector("#bSummary").focus();document.querySelector("#bChat").focus()');
  assert.equal(await js('document.querySelector("#specMenu").hidden'), true);
  await js('panel=null;renderPanel();act=specAct;poll=specPoll;poll(true)');
  await cdp("Emulation.clearDeviceMetricsOverride");
  await cdp("Emulation.setEmulatedMedia", { features: [] });


  if (process.env.GRILL_CONNECTION_SCREENSHOT) {
    const shot = await cdp("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(process.env.GRILL_CONNECTION_SCREENSHOT, Buffer.from(shot.data, "base64"));
  }
  assert.equal(await js('document.querySelector("#notificationControl").hidden'), true);
  // Header notices remain collapsed and do not change header height or drawer state.
  await js('window.noticePoll=poll;poll=async()=>{};window.noticeHeaderHeight=document.querySelector("header").offsetHeight;document.querySelector("#resumeNotice").textContent="Request sent to the session.";document.querySelector("#resumeNotice").hidden=false;document.querySelector("#finishedNotice").textContent="Map finished. Continue this map in the session.";document.querySelector("#finishedNotice").hidden=false');
  assert.equal(await js('document.querySelector("#notificationCount").textContent'), "2");
  assert.equal(await js('document.querySelector("#notificationControl").hidden'), false);
  assert.equal(await js('document.querySelector("#notificationsPanel").hidden'), true);
  assert.equal(await js('document.querySelector("header").offsetHeight===noticeHeaderHeight'), true);
  await js('openPanel({mode:"summary"});document.querySelector("#finishedNotice").hidden=false;document.querySelector("#bNotifications").click()');
  assert.equal(await js('document.querySelector("#notificationsPanel").hidden'), false);
  assert.equal(await js('document.querySelector("#bNotifications").getAttribute("aria-expanded")'), "true");
  assert.equal(await js('document.querySelector("header").offsetHeight===noticeHeaderHeight'), true);
  await js('document.querySelector("#queueNotice").textContent="Queued"');
  assert.equal(await js('document.querySelector("#notificationCount").textContent'), "3");
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
  assert.equal(await js('document.querySelector("#notificationsPanel").hidden'), true);
  assert.equal(await js('panel.mode'), "summary");
  assert.equal(await js('document.activeElement.id'), "bNotifications");
  await js('document.querySelector("#bNotifications").click();document.querySelector("#ptitle").click()');
  assert.equal(await js('document.querySelector("#notificationsPanel").hidden'), true);
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await js('document.querySelector("#bNotifications").click()');
  assert.equal(await js('(()=>{const r=document.querySelector("#notificationsPanel").getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight})()'), true);
  if (process.env.GRILL_NOTIFICATIONS_SCREENSHOT) {
    const shot = await cdp("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(process.env.GRILL_NOTIFICATIONS_SCREENSHOT, Buffer.from(shot.data, "base64"));
  }
  await js('document.querySelector("#resumeNotice").hidden=true;document.querySelector("#finishedNotice").hidden=true;document.querySelector("#queueNotice").textContent=""');
  assert.equal(await js('document.querySelector("#notificationCount").textContent'), "0");
  assert.equal(await js('document.querySelector("#notificationControl").hidden'), true);
  assert.equal(await js('document.querySelector("#notificationsPanel").hidden'), true);
  assert.equal(await js('document.activeElement.id'), "bConnection");
  assert.equal(await js('document.querySelector("#notificationsEmpty").textContent'), "No notifications");
  await js('closeNotifications();panel=null;renderPanel();poll=noticePoll;poll(true)');
  await cdp("Emulation.clearDeviceMetricsOverride");

  // Connection checks must use fresh status, preserve drafts, and never wake a connected agent.
  await js('window.connectionApi=api;window.resumeCalls=0;window.connected=true;api=async(p,b)=>{if(p==="/api/resume"){resumeCalls++;return {ok:true}}const d=await connectionApi(p,b);if(p==="/api/state")d.listening=connected;return d};drafts.connection="unsent draft";listening=false');
  await js('document.querySelector("#bConnection").click()');
  await until(() => js('!resumeSending'));
  assert.equal(await js('resumeCalls'), 0);
  assert.equal(await js('document.querySelector("#resumeNotice").textContent'), "Agent is connected. Check complete.");
  assert.equal(await js('document.querySelector("#bConnection").getAttribute("aria-label")'), "Check connection");
  await js('connected=false;listening=true;document.querySelector("#bConnection").click()');
  await until(() => js('!resumeSending'));
  assert.equal(await js('resumeCalls'), 1);
  assert.match(await js('document.querySelector("#resumeNotice").textContent'), /request|Request/);
  await js('connected=true;checkConnection(true)');
  assert.equal(await js('resumeCalls'), 2, "Queue continuation must still wake the host");
  await js('window.checkApi=api;api=async(p,b)=>{if(p==="/api/state")throw Error("Server unavailable");return checkApi(p,b)};checkConnection()');
  assert.equal(await js('resumeCalls'), 2);
  assert.equal(await js('drafts.connection'), "unsent draft");
  await js('offline=true;renderHeader()');
  assert.equal(await js('document.querySelector("#bConnection").disabled'), false);
  await js('api=connectionApi;clearError();document.querySelector("#resumeNotice").hidden=true;poll(true)');

  const usageVisible = () => js('document.querySelector("#usageTotal").getClientRects().length > 0');
  const typeKeys = async (keys, modifiers = 0) => {
    for (const key of keys) {
      await cdp("Input.dispatchKeyEvent", { type: "keyDown", key, modifiers });
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key });
    }
  };
  assert.equal(await usageVisible(), false);
  await js('window.testInput=document.body.appendChild(document.createElement("textarea"));testInput.focus()');
  await typeKeys("8888");
  await js('testInput.remove();delete window.testInput');
  assert.equal(await usageVisible(), false);
  await typeKeys("8887888");
  assert.equal(await usageVisible(), false);
  await typeKeys("8");
  assert.equal(await usageVisible(), true);
  assert.equal(await js('document.querySelector("#usageTotal").textContent'), "Session tokens: no data");
  await js('window.originalApi=api;api=async(...args)=>{const d=await originalApi(...args);if(args[0]==="/api/state")d.sessionUsage={total_tokens:120,input_tokens:100,cached_input_tokens:80,output_tokens:20,reasoning_output_tokens:5};return d};poll()');
  assert.equal(await js('document.querySelector("#usageTotal").textContent'), "Session tokens: 120");
  assert.equal(await js('document.querySelector("#usageDetails").textContent.startsWith("Input across all requests: 100\\nUncached: 20\\nCached: 80\\nOutput: 20\\nIncluding reasoning: 5")'), true);
  assert.equal(await js('/[А-Яа-я]/.test(document.querySelector("#usageDetails").textContent)'), false);
  assert.equal(await js('document.querySelector("#usageDetails").hidden'), true);
  await js('Object.assign(S.sessionUsage,{tokens_complete:false,since_start_tokens:null});renderUsage()');
  assert.ok(await js('document.querySelector("#usageTotal").textContent.includes("⚠")'));
  assert.ok(await js('document.querySelector("#usageDetails").textContent.includes("Token data is incomplete")'));
  await js('Object.assign(S.sessionUsage,{tokens_complete:true,since_start_tokens:25});renderUsage()');
  assert.ok(await js('document.querySelector("#usageDetails").textContent.includes("Cache share: 80%")'));
  assert.ok(await js('document.querySelector("#usageDetails").textContent.includes("this session: 25")'));
  await js('S.sessionUsage.tree={complete:false,workers:2,available:1,parent:{input_tokens:40},workerUsage:{input_tokens:60}};renderUsage()');
  assert.equal(await js('document.querySelector("#usageDetails").textContent.includes("Worker telemetry is incomplete")'), true);
  assert.equal(await js('document.querySelector("#usageDetails").textContent.includes("Worker agents: 1/2")'), true);
  await js('S.sessionUsage.tree.complete=true;renderUsage()');
  assert.equal(await js('document.querySelector("#usageDetails").textContent.includes("Includes the main session and worker agents.")'), true);
  assert.equal(await js('/[А-Яа-я]/.test(document.querySelector("#usageDetails").textContent)'), false);
  await js('poll()');
  const headerHeight=await js('document.querySelector("header").getBoundingClientRect().height');
  const counter=await js('(()=>{const r=document.querySelector("#usageTotal").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
  await cdp("Input.dispatchMouseEvent",{type:"mouseMoved",...counter});
  assert.equal(await js('document.querySelector("#usageDetails").hidden'), false);
  assert.equal(await js('document.querySelector("header").getBoundingClientRect().height'),headerHeight);
  await js('poll()');
  assert.equal(await js('document.querySelector("#usageDetails").hidden'), false);
  await cdp("Input.dispatchMouseEvent",{type:"mouseMoved",x:0,y:0});
  assert.equal(await js('document.querySelector("#usageDetails").hidden'), true);
  await js('document.querySelector("#usageTotal").focus()');
  assert.equal(await js('document.querySelector("#usageDetails").hidden'), false);
  await cdp("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape"});
  assert.equal(await js('document.querySelector("#usageDetails").hidden'), true);
  await js('document.querySelector("#usageTotal").blur();document.querySelector("#usageTotal").focus()');
  await typeKeys("8888", 8); // Some layouts require Shift to type digits.
  await js('poll()');
  assert.equal(await usageVisible(), false);
  assert.equal(await js('document.querySelector("#usageDetails").hidden'), true);
  await js('offline=true;renderHeader()');
  assert.equal(await js('document.querySelector("#usageTotal").textContent'), "Session tokens: no data");
  await js('api=originalApi;hideUsage();poll()');

  await js('window.hintApi=api;api=async(...args)=>{const d=await hintApi(...args);if(args[0]==="/api/state")d.sessionHint="rollover";return d};poll()');
  assert.equal(await js('document.querySelector("#sessionHint").hidden'), false);
  assert.match(await js('document.querySelector("#sessionHint").textContent'), /new session/);
  await js('offline=true;renderUsage()');
  assert.equal(await js('document.querySelector("#sessionHint").hidden'), true);
  await js('api=hintApi;poll()');
  assert.equal(await js('document.querySelector("#sessionHint").hidden'), true);
  const id = (await api("state")).nodes.find(n => n.kind === "q").id;
  await api("answer", { id, answer: "Test" });
  const e = await api("wait?timeout=5");
  await until(() => js('document.querySelector("#conn").classList.contains("working")'));
  assert.equal(await js('document.querySelector("#conn").textContent'), "Agent is reviewing an answer…");
  assert.equal(await js('getComputedStyle(document.querySelector("#conn i")).animationName'), "work-breathe");
  assert.equal(await js('document.querySelector("#brandActivity").classList.contains("active")'), true);
  await js("window.beforeReload=true");
  await cdp("Page.reload"); await until(() => js('!window.beforeReload&&typeof loaded!=="undefined"&&loaded&&S.currentWork?.type==="answer"'));
  await js('poll=async()=>{};listening=false;renderHeader()');
  assert.equal(await js('document.querySelector("#conn").className'), "conn working");
  await js('offline=true;renderHeader()');
  assert.equal(await js('document.querySelector("#conn").className'), "conn dead");
  await js('offline=false;renderHeader();openPanel({mode:"node",id:S.nodes.find(n=>n.kind==="q").id})');
  await cdp("Emulation.setDeviceMetricsOverride", { width: 420, height: 800, deviceScaleFactor: 1, mobile: false });
  assert.equal(await js('(()=>{const r=document.querySelector("#conn i").getBoundingClientRect();return r.width===8&&r.height===8})()'), true);
  assert.equal(await js('document.querySelector(".agent-controls").getBoundingClientRect().right<=innerWidth'), true);
  await js('showUsage()');
  assert.equal(await js('(()=>{const r=document.querySelector("#usageDetails").getBoundingClientRect();return r.left>=0&&r.right<=innerWidth})()'),true);
  await js('hideUsage()');
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  assert.equal(await js('getComputedStyle(document.querySelector("#conn i")).animationName'), "none");
  await api("apply", { type: "answer", id, token: e.token, status: "ok", verdict: "Checked" });
  await api("locale", { language: "ru" });
  await js("window.beforeReload=true");
  await cdp("Page.reload"); await until(() => js('!window.beforeReload&&typeof loaded!=="undefined"&&loaded&&document.documentElement.lang==="ru"'));
  await js('window.activePoll=poll;poll=async()=>{};listening=false;S.currentWork={type:"spec"};renderHeader()');
  assert.equal(await js('document.querySelector("#conn").textContent'), "Агент составляет спеку…");
  for (const type of ["answer","discuss","reread","reevaluate","question","idea","preview","spec","knowledge","more","finish"]) {
    await js(`S.currentWork={type:${JSON.stringify(type)}};renderHeader()`);
    assert.equal(await js('document.querySelector("#conn").className'), "conn working", type);
  }
  await js('S.currentWork=null;listening=true;renderHeader()');
  assert.equal(await js('document.querySelector("#conn").textContent'), "Агент на связи");
  assert.equal(await js('getComputedStyle(document.querySelector("#conn i")).animationName'), "none");
  // Stop is available without a listener and during finish; failed transport is
  // not acknowledged as a stopped server, and repeated clicks share one request.
  await js('S.currentWork=null;listening=false;S.finishPending=true;renderHeader();window.stopApi=api;window.stopCalls=[];api=async(p,b)=>{stopCalls.push(p);return new Promise((resolve,reject)=>{window.rejectStop=reject})};document.querySelector("#bStop").click();document.querySelector("#bStop").click()');
  assert.deepEqual(await js('stopCalls'), []);
  assert.equal(await js('document.activeElement.id'), "stopNo");
  await js('document.querySelector("#stopDialog [value=yes]").click()');
  await until(() => js('stopSending'));
  assert.deepEqual(await js('stopCalls'), ["/api/control/stop"]);
  assert.equal(await js('document.querySelector("#bStop").getAttribute("aria-busy")'), "true");
  await js('rejectStop(new Error("Stop rejected"))'); await until(() => js('!stopSending'));
  assert.equal(await js('stopped'), false);
  assert.equal(await js('document.querySelector("#bStop").disabled'), false);
  await js('api=stopApi;drafts.keep="Unsent draft";window.retainedAction=enqueueLocal("discuss",{id:"root",message:"Retained before Stop",conversationId:"main"}).actionId;stopMap(true)');
  await until(() => js('stopped&&!stopSending'));
  assert.equal(await js('drafts.keep'), "Unsent draft");
  assert.equal(await js('document.querySelector("#bStop").disabled'), true);
  assert.match(await js('document.querySelector("#conn").textContent'), /Карта сохранена.*Сервер остановлен/);
  await js('window.stoppedOutboxSize=outbox.length;openPanel({mode:"project",id:"root",tab:"discuss"});drafts["d:"+chatKey("root")]="Keep this stopped draft";renderPanel();submitDiscuss()');
  assert.equal(await js('drafts["d:"+chatKey("root")]'), "Keep this stopped draft");
  assert.equal(await js('outbox.length===stoppedOutboxSize'), true);
  await js('clearError();panel=null;renderPanel()');
  if (process.env.GRILL_STOP_SCREENSHOT_DIR) {
    fs.mkdirSync(process.env.GRILL_STOP_SCREENSHOT_DIR, { recursive: true });
    for (const width of [1280, 390]) {
      await cdp("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
      const shot = await cdp("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(process.env.GRILL_STOP_SCREENSHOT_DIR, `stop-ru-${width}.png`), Buffer.from(shot.data, "base64"));
    }
  }
  await until(() => server.exitCode !== null);
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1000) }));
  // Simulate explicit Hub Play on the same port. A different board must never
  // receive this tab's retained inputs; the same claimed board can resume.
  const portBeforeStop = new URL(url).port;
  server = spawn(process.execPath, [cli, "serve", "--dir", dir, "--name", "check", "--port", portBeforeStop], { cwd, stdio: "ignore", windowsHide: true });
  await until(async () => { try { return (await api("hub")).paused; } catch { return false; } });
  await js('poll=activePoll;poll(true)');
  assert.equal(await js('stopped'), true);
  await api("hub/claim", {});
  await js('window.resumeApi=api;window.failResumeState=true;api=async(p,b)=>{if(p==="/api/state"&&failResumeState){failResumeState=false;throw new Error("Transient state failure")}return resumeApi(p,b)};poll(true)');
  assert.equal(await js('stopped'), true, "Failed state read must retain recovery and its outbox restart");
  await js('poll(true)');
  await until(() => js('!stopped&&!offline'));
  const retainedAction = await js('retainedAction');
  await until(async () => (await api("state")).actionQueue.actions.some(a => a.id === retainedAction));
  assert.equal(await js('drafts["d:"+chatKey("root")]'), "Keep this stopped draft");
  assert.equal(await js('document.querySelector("#bStop").disabled'), false);
  // Enter activates the default No: pause processing and keep the HTTP server.
  await js('api=resumeApi;document.querySelector("#bStop").click()');
  assert.equal(await js('document.activeElement.id'), "stopNo");
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await until(() => js('stopped&&!stopSending'));
  assert.equal(await js('offline'), false);
  assert.equal((await api("hub")).paused, true);
  assert.equal(server.exitCode, null);
  assert.match(await js('document.querySelector("#conn").textContent'), /сервер работает/);
  assert.equal(await js('document.querySelector("#bStop").disabled'), false);
  await js('window.stopBeforeReload=true');
  await cdp("Page.reload");
  await until(() => js('!window.stopBeforeReload&&typeof loaded!=="undefined"&&loaded&&stopped'));
  assert.equal(await js('offline'), false);
  assert.match(await js('document.querySelector("#conn").textContent'), /сервер работает/);
  // The user can later choose Yes on the paused but readable map.
  await js('document.querySelector("#bStop").click();document.querySelector("#stopDialog [value=yes]").click()');
  await until(() => server.exitCode !== null);
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1000) }));
  console.log("Current work, Stop confirmation/default No, recovery and Yes shutdown browser checks passed");
} finally {
  // Close Chromium normally so its profile-owning subprocesses exit on Windows.
  if (ws?.readyState === WebSocket.OPEN) {
    await Promise.race([cdp("Browser.close").catch(() => {}), sleep(2000)]);
    if (browser?.exitCode === null) await Promise.race([new Promise(resolve => browser.once("exit", resolve)), sleep(2000)]);
  }
  if (ws) ws.close();
  await end(browser); await end(server);
  try { fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
  catch (error) {
    if (!["EBUSY", "ENOTEMPTY", "EPERM"].includes(error.code)) throw error;
    console.warn(`Browser profile cleanup deferred (${error.code}); retained ${cwd}`);
  }
}
