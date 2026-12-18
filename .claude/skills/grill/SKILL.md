---
name: grill
description: Interactive project grilling in the browser, with a map of questions, answers, and weak spots. Use when the user asks to grill a project, idea, or architecture, stress-test an idea, continue grilling, or list existing grillings, in any language.
---

# Project grilling

The connection dropdown can explicitly request continuation in a fresh Codex task. On a queued transfer notification, `type:transfer` from wait/watch, or a transfer fence, read [session-transfer.md](session-transfer.md) before taking more work. Finish the reserved event and save notes, then create exactly one fresh task via the host tool. Never treat this as finish or reset. A prepared transfer fences the old consumer; the new task claims the same map before start. Title-copy continuation works for maps without a transfer fence and for prepared manual handoffs. After attachment, another session switch must use the connection dropdown again; a copied start command cannot bypass ownership.

Run a tough project review: ask critical questions, let the user answer on an interactive browser map, grade each answer, and probe weak spots. Keep questions and answers on the map. In chat, provide short status updates rather than repeating the discussion.

Use the user's current Codex or Claude Code session. No separate API key or nested model process is needed. The skill directory contains this `SKILL.md` (use the skill-list path in Codex or Base directory for this skill in Claude Code). Requires Node 18+. Run commands from the user's project, using an absolute path to `grill.mjs`; do not change into the installed skill directory.

A project can have several named maps, such as `arch`, `money`, or `security`, stored in `.grill/<name>/` under the current working directory. Names use lowercase Latin letters, digits, and hyphens, up to 40 characters; Windows reserved names `con`, `prn`, `aux`, `nul`, `com0`–`com9`, and `lpt0`–`lpt9` are forbidden. Every command below means `node "<skill directory>/grill.mjs" <command> --name <name>`, abbreviated as `G <command>`. Pass the current map's `--name` to every command except `list`. Legacy unnamed maps use `.grill/state.json`, appear with `"name": null`, and require commands without `--name`.

## Map Stop and Hub Play

When the local boards hub launches or resumes this map, it supplies a captured epoch. Use `G hub --attach --hub-epoch <epoch>` from the selected Codex thread before the waiting loop. Include that exact `--hub-epoch` in every subsequent command (or set `GRILL_HUB_EPOCH` to that supplied value). Copy event `hubEpoch` unchanged into all apply results, including notes and multipart replies. Preserve it across compaction and monitor wake-ups. Never obtain a newer epoch to bypass rejection.

`G hub --status` reads lifecycle status. `G hub --claim` is the local controller's idempotent lease preparation; it does not prove agent attachment. `G hub --stop` fences results immediately and stops the map server while preserving accepted results and pending events. The square map-header Stop asks whether to stop the server. No (default/Enter) fences processing and keeps the server readable; Yes also closes it; Cancel changes nothing. Both stop choices call /api/control/stop, even without a listener. Stop is separate from `finish`; it creates no summary. After a user Stop, end this map loop even if the next command only reports an unavailable server. Do not restart, finish current work, save a report or refresh the epoch; wait for explicit Play or a new user request to resume in this session. A late-result or stopped-epoch 409 ends the current map loop without rearming. Play or explicitly authorized CLI resumption resumes the same state and replays unfinished work: do not use `init`, reset answers, create a replacement map or duplicate the consumer. The controller owns background process cleanup; preserve a user's terminal session.

For a moved live board, the Hub validates the destination and original endpoint, stops it without writing stale in-memory state, confirms shutdown, then fences and restarts from the moved journal. Play supplies the new captured epoch after recovery; never refresh an old agent's epoch or relocate files yourself to bypass rejection.

### Resume after Stop without Hub

When the user explicitly asks to resume/restart a stopped map in the current Codex session, use `G start --continue --resume-stopped --lang <language>`. Play is an alternative, not a prerequisite. This flag is only for an existing paused map, never for recovery after a stale result, automatic wake-up, timeout or Stop notification. First verify the selected map and absence of another consumer. Omit old `--hub-epoch` and unset an inherited `GRILL_HUB_EPOCH` for this one user-authorized launch. The command starts the server if necessary, atomically accepts the paused lifecycle and binds this session; it does not launch a model or initialize the map. Capture the returned `hubEpoch` and use it unchanged in every following command/result, including start, monitor and notes. Then follow normal continuation and the selected waiting loop. Active maps, changed epochs and competing resumes are rejected; never retry with refreshed credentials automatically. Missing Codex binding is an error; Claude users still use Hub Play. A copied continuation request is explicit user authorization when it asks to continue this stopped map.

## Map storage: choose before the first command

The project working directory and the maps root are different paths. For new maps, use `<project>/.grill` unless the user explicitly requests another storage location. `--dir` is the maps root itself: the CLI does not append `.grill`. Passing `--dir <project>` puts named maps and root-level runtime files directly in the project root; do not do this merely to identify the project.

Keep cwd at the project root. For the default layout, either omit `--dir` consistently or pass the absolute `<project>/.grill` path to every command, including `list`. For a custom root, pass that selected absolute root consistently instead. Before `start` or `init`, resolve the resulting state path: a named map must be `<maps root>/<name>/state.json`, with `.grill` present for the default layout.

When resuming an existing map (including Check connection or copied continuation context), preserve its supplied maps root and name even if it uses a custom or older layout. Do not silently relocate it or initialize a replacement in `.grill`; moving existing maps is a separate user-requested task. Paths shown as `.grill/<name>/` below assume the default layout; for custom roots, use the selected map directory for locale and other map-state files too.

## Language: select before opening the page

Use the language in which the user asked to start or resume grilling, unless they explicitly request another language. Do not infer it from repository documentation or the browser language. Use it for the interface, title, brief, architecture, question areas, questions, options, verdicts, discussion replies, summary, report content, and specification headings and body.

For English or Russian, pass `--lang en` or `--lang ru` to `G start` before the browser opens. Regional tags such as `en-GB` also work. For another language:

1. Read `<skill directory>/locales/en.json`. Keep all keys exactly as written; translate every value into the requested language.
2. Write a UTF-8 JSON file at `.grill/<name>/locale.json` (or the unnamed map directory) with `{ "language": "<BCP-47 tag>", "messages": { /* all translated entries */ } }`. This is a permitted map-state write.
3. Values must be nonempty plain text, at most 2000 characters each, without `<`, `>`, `&`, ASCII double quotes, or control characters. Use typographic quotes if needed. Preserve the meaning of UI warnings and actions; some entries are fragments around dynamic counts or paths.
4. Run `G start --locale "<absolute path to locale.json>"`. Do not open the map before its dictionary is ready.

The server validates and saves the language before opening the page. Existing pages reload when their locale changes. Language survives restart and `init`. With no language option, a map retains its saved language; legacy maps default to Russian. Existing answers and chat are not automatically translated. Changing the language of an individual answer does not switch the page. Every work event includes `language`; follow it when generating content.

## 1. Choose the grilling

`node "<skill directory>/grill.mjs" list` (`G list`) returns all maps, newest first: `name`, `title`, `counts` by status, `queue` of waiting actions, `finished`, `updated` (UTC), `url` if running, and `listening` if an agent has listened or been active within three minutes. That activity may be your own session after a pause.

- If the user asks which grillings exist, run `G list` and show a table: name, title, open/closed/gap/weak/verify counts, completion, local update time, and whether the map is open. Say when the list is empty. Mark maps this session serves; leave their watches running. Do not start another loop just to list maps.
- If asked to continue, use a supplied name, or the only map you have been serving in this session. If several are served, ask which one. Otherwise list maps: use the only map; if several, ask which; if none, explain and offer a new one.
- An explicit new grilling, a specific topic such as monetization, or a new idea brief means a new map. Choose a short topic name (`money`, otherwise `main`) or the supplied name. Check `G list` first. If the name exists, show it and ask whether to resume or create another name such as `money-2`. Never overwrite another map. Continue to step 2.
- A general request such as `grill my project` or `grill my idea`, without an explicit new/continue instruction, requires `G list`. If empty, create a named map and continue to step 2. Otherwise show maps and ask whether to resume one or create a new one.

Always name new maps; do not create unnamed maps.

If a map selected for resumption has an empty `title` and all-zero counts, initialization was interrupted. Follow step 2 with the same name.

Before resuming, if `listening:true` and this map is not in your served-map table, another session may be serving it. Warn the user and proceed only after confirmation that no other session is listening. Then run `G start --continue` with the language option described above and go to step 4; `--continue` releases late actions held after a finish.

When opening a map, name it in a short localized message, for example: Map “arch” is open: <URL>. Level 1 can serve several maps under the dispatcher rules below. At level 0, parallel maps require separate agent sessions; one session listens to one map.

## Shared project knowledge

Use the [shared context-selection rules](worker.md#context-selection). For a new map, complete [startup source selection](source-scout.md) before requesting `G knowledge --compact`. One bounded read-only scout chooses sources for the launch topic; the primary session saves the selection and owns every event. Read [knowledge.md](knowledge.md) only for knowledge extraction or explicit import/migration. Every event refreshes this navigation. Grilling also authorizes managed knowledge writes through `apply knowledge`; it does not authorize implementation or Git publication. Follow knowledge.md for changedIds and indexed evidence on incremental reread extraction. Handle knowledge before finish and on import. Only knowledge.finishOnly=false enables threshold extraction after rereads. Do not stop serving a blocked knowledge job: users can answer its clarification cards, retry or explicitly skip saving during finish. Historical import is explicit via `G knowledge-import`; generated spec migration uses `G spec-migrate`.

## 2. Gather context and initial questions

Before any initial project-content inspection, load `<project>/.grill/knowledge-ignore.json` if present (a project-relative path array; entries ending in `/` exclude the entire directory subtree, including future files, shared across maps). Exclude those files from initial and later analysis, even before a server/index exists. If the policy cannot be read or parsed, resolve that error before reading project documents. After start, refresh exclusions from the knowledge index's `ignored` list; see `worker.md`.

1. Use a brief supplied in the user's message.
2. Otherwise inspect applicable AGENTS.md and use [startup source selection](source-scout.md) to choose relevant README, docs, manifests, modules and schemas. Run that selection for brief-supplied projects too, before broad analysis or indexing. Read selectively from the saved selection. Grilling does not authorize fixing the project: check claims against files and write only map state, source selection, locale data, reports, and requested generated specifications.
3. If there is neither a brief nor a meaningful project, ask in one message for the product, users, problem, revenue model, and MVP architecture. Wait for the answer.
4. The scout workflow already starts the localized loading page; reuse that server. Finish reading selected sources while the user sees the loading screen.
5. Prepare `brief` (3–6 sentences about product, user, problem, revenue model; state uncertainty), `arch` (MVP components, stack, data, external services, manual work or stubs), and a concrete list of the questions identified in this round, across different areas and ordered by criticality. Show the first five as main questions and save the rest as the hidden `reserve`; do not replace real candidates with an estimated count. Supply `reserve:[]` only after checking that no further useful candidates are known.

A good main question determines whether the project can survive. Ground it in project details such as module names, code decisions, and README numbers rather than generic audience questions. Secrets, missing migrations, provider lock-in, and manual work disguised as automation are valid topics.

Send the questions in the selected language:

```bash
G init <<'EOF'
{"title":"Short name, up to 40 characters","brief":"...","arch":"...",
 "reserve":[{"id":"candidate-1","parentId":"root","area":"Risks","q":"Another identified question","why":"Why it matters","options":["Option A","Option B"]}],
 "questions":[{"area":"Monetization","q":"Question, up to 140 characters","why":"Why it matters, up to 160 characters","options":["2–4 realistic answers, strongest first"]}]}
EOF
```

Use localized area names for: Problem, Customer, Market, Monetization, Technology, Data, Security, Team, Legal, Growth, Risks. The server accepts free-text areas.

Tell the user in one localized line that the named map is open at its URL and that they should answer on the map while you review.

Question objects may include `recommendation:{option,reason}` with an exact existing option and a short project-specific reason (260 characters). Omit it when uncertain. This is visual guidance only.

### Answer batches

An answer event can offer up to four additional first answers in `batch`. Use one result when independent. Inspect each offered card, answer and shared title index. Apply the full answer, evidence, coverage and semantics rules separately. Never treat an offered answer as committed evidence. If the answers interact, require a new main question or restructuring, or evidence is uncertain, omit batch and grade only the primary answer.

For a batch, submit the normal primary result with `ancestors:[]` and add `batch:[{actionId,id,status,verdict,coverage,ancestors:[],semantics,children}]` in exact offer order. Include all offered grades. Only the outer result has type, token and any hubEpoch. Keep links and sources independent across answers. On batch rejection 400, check the current token and send the primary grade alone. Never replay a committed transaction.

For every delivered event, follow [worker.md](worker.md) and only the event file selected by its routing table.

## Map context commands

Events use focused context and a compact map index; follow [shared context rules](worker.md#focused-map-context). Read-only `G node <id> [<id>...]`, `G branch <id>`, `G index` (or `G index --questions` for current question titles), `G search <text>`, `G related <id>` and `G search --topic <topic>` retrieve evidence without advancing the queue. Attach semantics to each answer assessment; topics, links and summaries aid navigation, never replace user evidence. Focused events include graph evidence and compact lexical navigation (`relatedIndex`, or ranked `relatedIds` into an inline index); root chat is delivered only when root is the target. A live reevaluate may include multiple branches of one action. Manual `G reread` is full; automatic rereads are incremental after the first successful reread.

## 3. Pass JSON safely

For `init` and every `apply`, follow the canonical [JSON passing instructions](worker.md#pass-json-safely), including quoted heredocs or PowerShell UTF-8 here-strings. `G` is notation, not an installed command. Keep the maps root selected above: omit `--dir` consistently for the default layout, or pass the same explicit maps root everywhere, including `list`.

## 4. Grilling loop

### 4.0 Choose how to wait

Codex: use the hybrid workflow below by default for new and continued maps: wait up to 15 seconds after each round, then arm monitor only on timeout. Pure monitor remains available on explicit request. Shared-server wake-up is already confirmed for this setup; do not require a new probe or choose level 0 merely because the current conversation lacks verification history. Check the current host's launch mode as described below. Use the continuous level 0 blocking-wait loop only when the user explicitly requests it, the current host is running standalone with --no-daemon, or a concrete diagnosed host/transport failure prevents monitor operation; explain the reason before falling back.

Other hosts: use inline level 1 only if the host supports a background shell command and automatically resumes you on completion. Otherwise use inline level 0. The primary session prepares and applies every event; per-event child agents are not part of grilling.

- Claude Code: Bash with `run_in_background`, `G watch --max-wait 1800`.
- Kimi Code CLI: Bash with `run_in_background=true`, `G watch --max-wait 540` for its default ten-minute background limit. Use a longer value only if the user raised that limit.

Host behavior varies by version: verify automatic completion wake-up and the host's background time limit before relying on level 1; otherwise fall back to level 0. Keep max-wait below that limit.

### Codex hybrid: default waiting mode

Read [hybrid.md](hybrid.md). After each completed round use `G wait --timeout 15 --inbox`; process an arriving event and repeat, or arm monitor on timeout and end the turn. Use plain apply, including for monitored events, then stop the completed subscription before waiting again. Never wait after a new finish.

### Codex monitor: event-driven wake-up

When explicitly selecting pure monitor (immediate arm without the 15-second wait), read [monitor.md](monitor.md) and follow that workflow.

### 4.1 Level 1: background wait

1. Arm `G watch --inbox --max-wait <N>` in the background, remembering its task identifier. End your turn with a one-line localized status, such as: Map “arch” is open, I will react to your answers.
2. On automatic completion, read the command's output. A work event uses the shared handling rules below: handle it, apply the result, then follow section 4.5 before arming one new watch for that map. `{"expired":true}` means re-arm silently, without a chat message. Exit code 2 means run `G start` with the map's selected language option, then re-arm. Other failures require diagnosis; do not treat them as events or silently retry forever.
3. Never arm a second watch for the same map while one is running, and never run `wait` alongside it. Do not re-arm until the delivered work has been applied or rejected as stale.
4. If the user chats while the watch is armed, answer normally and leave it running.
5. There is no 30-minute idle pause at level 1. Stop when the user says they are done: stop the background task first, then run `G stop`.

### 4.2 Level 0: blocking wait

Read [changes.md](changes.md) once. For continuous blocking use submit.mjs with `--changes --wait 50` and consume next.change directly as documented there. This overrides routine file rereads in worker.md and handoff.md. Keep all evidence checks.

Run `G wait --timeout 50 --inbox --ready`. Use its change view immediately as described in changes.md. It waits for user actions and prints one JSON event or a large-event inbox header. Set the shell tool timeout above 50 seconds. If the tool returns a running-process identifier, wait through its continuation tool (`write_stdin` in Codex); that is not yet a map event. Do not start another `wait` before the first finishes, or before applying the delivered event. Provide brief status updates if the environment requires them, without repeating answers in chat.

- `{"type":"timeout"}`: repeat `G wait --timeout 50 --inbox --ready`. After about 30 minutes without events, stop and say in the selected language that grilling is paused, the map is saved, and the user can ask to continue. New answers will queue. Reset the idle timer after any event. All later waits also use `--timeout 50`.
### 4.3 Shared event handling

Read [worker.md](worker.md) and handle the delivered event exactly as described there. Read only its routed event file; the procedure and event rules apply at every level. After it returns, resume the selected waiting loop, subject to the finished-map rule in section 4.5 at level 1. Explicit chat requests for a specification enqueue it with `G spec`; this session only processes the delivered spec event. Explicit requests to reread the whole map run `G reread`. To mark a question from host chat, scan `G index`, read candidates with `G node`, identify its ID, then send `{id,message}` through `G discuss`, preserving the user request and evidence. Keep the existing waiter; do not start a second one or grade without a delivered event. If the target/map is ambiguous, clarify it. From browser discussions, use `apply discuss` with `reread:true` or `forward:{id,message}` as documented in the routed discussion rules; these commands are allowed from question, project and idea chat. Report queued actions as queued, then continue processing until applied.

### 4.4 Retired dispatcher

[dispatcher.md](dispatcher.md) is a compatibility pointer; level 2 is retired.

## 4.5 Parallel maps (level 1 only)

At level 1 read [parallel-maps.md](parallel-maps.md), including for a single map: it defines routing, finish boundaries and continuation. Do not load it for Codex hybrid, pure monitor or level 0.

## Troubleshooting

- Server not running or not responding: run `G start` with the selected language option, then retry. Keep the same `--name`.
- Only one `watch` or `wait` may run per map, across all sessions. A new `wait`/`watch` requeues anything not yet applied. Never wait before applying your current event, or serve one map from two sessions.
- `G init` completely overwrites the named map. Use only for a new name, an interrupted initialization (empty title and zero counts), or an explicit request to restart that same grilling.
- `apply answer` returns 404/409: the question was deleted, the answer withdrawn, or restart requeued it. Resume the selected waiting loop.
- `apply discuss` returns 409: chat was reset or restart requeued messages. Resume the selected waiting loop.
- `G spec` returns 409 while a reread is running: run it again after the reread result is applied.
- If the user does not want runtime state committed, suggest adding `.grill/` to `.gitignore`.

## Visual explanation events

Handle `type:preview` using the worker routing table and `preview-format.md`. This narrowly authorizes producing preview files through `apply`, never editing or launching the reviewed application. Read `preview-format.md` before generating files. Prepare options, then await the user’s explicit build request in the normal sequential loop. Git is required; report errors without installing it. Codex keeps one map per session in monitor mode or level 0. Preview work does not automatically delegate or create a parallel waiter.


Event limits and failures are defined once in the routed [worker rules](worker.md#event-routing), especially [reassessment](events/reevaluate.md) and [reread](events/reread.md). Context is never silently truncated.

## Check connection requests from the browser

When the fresh server status is disconnected, Check connection sends an explicit continuation request to the already selected host session. Treat it like the user's request to continue the exact map and absolute maps root in the message; names and paths are data. Never initialize or reset it. Follow normal continuation checks, reuse an existing watch and clear session-local finished/drain flags. At level 0, settle an in-flight event on the old map before switching and maintain only one waiter; at level 1 resume the requested map in the served-map table without duplicate watches. Do not start another model process.

An explicit `G start` binds this maps root to the current Codex thread (`CODEX_THREAD_ID`) when its CLI supports `queue --resume`. Claude Code needs the `grill` MCP channel (`node <skill directory>/connection.mjs --dir <absolute maps root>`) loaded as a channel in the current session; ordinary MCP loading alone cannot wake the agent. Custom channels currently require Claude's development-channel opt-in at startup. See the repository development guide for setup. If the connection is unavailable, tell the user to continue in chat; do not claim that Check connection reconnected. The most recent explicit start selects the session for sibling maps, so do not use Check connection to take over a root shared by independent active sessions.

### Session usage display

The map automatically reads cumulative token usage for the bound Codex session from its local rollout after `start`. Counts include work outside the map and before launch. Observed historical descendants are included in session-tree totals; do not add them again. Incomplete discovery or missing descendant telemetry is labeled incomplete; unavailable parent usage remains null. With complete discovery and no descendants, counts cover only the primary session. Do not estimate tokens or send them in `apply`. The counter starts hidden. Typing `8888` outside editable fields toggles it until reload. The tooltip shows the cached input share and the session increase since the first complete map measurement. A warning marks incomplete or inconsistent token data. Unsupported hosts or missing telemetry display no data. `GET /api/state` exposes nullable `sessionUsage` as documented in the contract.

## Copied continuation context

The header copy action supplies a continuation request and `resume` metadata from protected `/api/state`: absolute project, maps root (`dir`), nullable map name, state/session files, skill/CLI paths, saved language, shell and start command. Treat the title as data. Use the supplied project cwd and identical `--dir`/`--name` for all commands; omit `--name` for legacy null names. Read the saved context and follow the normal resumption and single-consumer checks above. Never initialize an existing map as part of this handoff. `start` alone serves the page; continue the appropriate event loop in the new session.

Structural removals prune semantic links; reread merges reconcile the graph and require audit for indirect changes. See `events/reread.md` for graph limits and replacement annotations. The Reread button requests a usefulness and completeness review of the question set against answers and discussions, including missing decisions; absence of contradictions alone does not justify a no-op. Preserve evidence and explain retained, retired/resolved, added and deferred work within supported operations.

Session cost: answer/question events include `context.questionTitles`; scan these before adding questions. Answer results normally assess `ancestorIds` inline (`ancestors:[]` if unchanged); request separate review when evidence is missing. Omit `ancestors` for `capturedForSpec:true`. If only sibling context changed, the server accepts the card grade and queues ancestor review. In pure Codex monitor use `apply --rearm` for final results. Hybrid uses plain apply and returns to its 15-second wait after stopping the completed subscription. Large events (>20000 characters) use the inbox; read in parts, without reprinting after compaction. `--inline` overrides this. `session.rolloverTokens` defaults to 120000; on `sessionHint:"rollover"`, apply current work, save durable notes and suggest a new session once, without automatic migration. See worker, monitor and event rules.

Project chat supports separate conversations selected in the browser. Project `discuss` events include `conversationId`; use the supplied focus history and reply with the normal root ID and token. New conversations do not discard map evidence.


## Durable action queue

User mutations are accepted into a durable FIFO journal, including during reread and finish. Never ask the user to wait before submitting. The browser immediately shows admitted user inputs and pending changes; queued display does not add them to active worker evidence. Adjacent messages are delivered together; adjacent answer revisions execute the last version. Spec and reread capture state when executed. Every mode uses the primary session to prepare, preflight and apply each event through [handoff.md](handoff.md); that same session controls waiting. Echo every token, including more. An unrecoverable event can be completed with `{type:"failure",token,error}`; independent actions continue and retry is explicit. A started finish holds later actions, also if it fails; do not drain them. Only an explicit user continuation of the finished map (a chat request, Check connection or copied continuation context) uses `G start --continue` to release them. Plain `G start` for recovery or reopening keeps them paused.

Preview preparation includes the optional user `request` from the setup Chat tab (up to 3000 characters). Use it with the captured branch context to suggest relevant options; preparation still waits for an explicit build request.

Mandatory clarification coverage follows [worker.md](worker.md) and [coverage.md](coverage.md) for every weak/gap/verify grading path, including ancestor and reread assessments. Handle `followup` events through [events/followup.md](events/followup.md). Reuse clarification in the assessed card without a duplicate, as specified in coverage.md. Cover all gaps at every depth without quotas; preserve original answers, provenance and frozen snapshots.

All events use [local result files](handoff.md). The primary session reads bounded complete evidence, prepares results and runs local preflight before apply, including coverage.sources and explicit live ancestor intent. Give the hybrid 15-second wait a 20–30-second shell yield. Explanation-only chat stays reply-only unless evidence or judgment changes. The compact knowledge index preserves exclusions and warnings; full inventory remains available. Historical descendant usage remains counted with explicit completeness labels.

Legacy `workerReuse` and `roles.griller` entries are inactive compatibility inputs; they cannot enable child preparation. Upgrade only after settling work or safely restarting/requeuing the map; never mix old/new live consumers.

Map Settings (last item below Summary and Knowledge files) persist a 0–30 second input delay, exhaustion reread mode, theme and filter auto-centering. A delay is server-side idle time after the last admitted answer/chat; do not bypass it or poll for progress. Existing waiting modes and event handling are unchanged. New maps default to manual exhaustion review. In this candidate session.deferReview defaults to true. Apply corrections immediately, then check affected parents and revisit cross-branch edits at Reread, Spec or Finish. Keep mandatory gap coverage. knowledge.finishOnly defaults to true, preserving explicit import and final extraction.
