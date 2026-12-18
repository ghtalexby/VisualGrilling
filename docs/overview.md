# Overview

## What this is

**VisualGrilling** is a Codex and Claude Code skill for visual project grilling: a tough review in which the agent asks questions that can determine whether a project survives, grades answers, and probes weak spots.

The interaction takes place on a browser map:

- The agent works in the user's **current Codex or Claude Code session**, without an additional API key.
- The map is a local page at `http://127.0.0.1:<port>/`, served by `grill.mjs`.
- Codex checks its current host's launch mode: a confirmed --no-daemon host uses blocking wait; otherwise it defaults to hybrid waiting: after each round it waits up to 15 seconds for an event, then on timeout arms an event-driven monitor without repeating wake-up verification (except explicit user requests or diagnosed transport failures): it ends its turn while idle, and the map server wakes the same session for one event at a time.
- The browser queues events on the local server; the agent retrieves them with `wait` calls or a background `watch` on hosts with automatic wake-up and responds with `apply`.

## User workflow

1. In the project, ask Claude Code to `grill my project`, or ask Codex `$grill grill my project`. You can include an idea brief.
2. Following `SKILL.md`, the agent selects the language of the request before running `grill.mjs start`. The browser opens with a localized loading message.
3. Before the first index, one bounded read-only scout selects sources for this map's launch topic. The primary session saves the paths and reasons, reads relevant evidence, then sends `init`: title, brief, MVP architecture, the first five main questions (P1–P5, most critical first) and remaining concrete candidates as a hidden reserve. Knowledge files lets you edit this map's selection. Shared user exclusions still apply to every map. Without host agent support, the primary session reports that limitation and performs the same bounded selection.
4. Answer on the map with multiple options and a free-text comment in one answer. Answers are queued; you can submit several without waiting.
5. The agent repeats event retrieval → grade → apply (monitor delivery in Codex, or wait/watch in other modes), assigning Closed / Weak / Gap / Verify, explaining the verdict, and adding follow-up questions. Code claims are checked against files. The discussion tab lets you clarify or dispute a verdict; when a user decision is established, the agent automatically updates the question grade without asking for another submission. From any map discussion, you can also ask to reread the whole map or mark another named question; the agent queues the corresponding action without requiring a button click.
6. The arrow beside Create spec / Update spec opens Summary, a read-only overview with results, errors, document viewing and Markdown export. It remains available during specification generation. Reread remains in the header and adding questions in the root menu. The square Stop beside the agent status opens a confirmation. No (focused by default, including Enter) stops processing and keeps the server readable; Yes also closes the server; Cancel/Escape changes nothing. Both stop choices immediately fence processing, even without a listener, preserving accepted answers and pending work without requesting a summary or report. Resume through Play in the Hub or explicitly ask the current Codex session to resume; it uses `start --continue --resume-stopped`. Knowledge files is the second entry in that same dropdown, after Summary; knowledge saving recovery actions live there.
7. Branches can drift apart, or an answer in one branch can settle a question in another. Reread in the header makes the agent review the whole map: it closes what was answered elsewhere, merges matching answers, and turns disagreements into new cards, without losing your answers. It also removes resolved, duplicate or obsolete reserve candidates and issues zero to three useful questions. Enable automatic exhaustion reread in Settings to request the next batch when all active questions have been answered. New maps default to manual review. Edits are graded immediately. The server rechecks dependencies at Reread, Spec or Finish by default.
8. If the session closes or the agent stops after about 30 idle minutes in blocking mode, ask it to `continue grilling`. State and queued events are preserved.

A project can have several named maps, such as `arch` and `money`, each in `.grill/<name>/`. Ask which grillings exist to list them (`grill.mjs list`), or `continue grilling money` to resume one. At level 1, one session can serve several maps; level 0 and Codex monitor mode require separate sessions. Use the header switcher to visit sibling maps. Finishing processes earlier actions, then stops at a persisted boundary; later actions remain queued until explicit continuation.

## Language

Hover over the header's Grilling map brand text to see the installed release version. `npm run release` increments its patch number; see [development.md](development.md#release-version).

The agent uses the language of the user's launch request for the page, questions, options, verdicts, discussion replies, summary, report, and generated specification. An explicit requested language takes precedence. Language is stored per map and survives restart and `init`; resuming with an explicit launch request selects the language again. Merely answering in another language does not switch the interface.

English and Russian UI dictionaries are built in. Other languages use a complete plain-text dictionary supplied by the agent before opening the page. Legacy maps default to Russian until a language is selected. Developer documentation is in English.

## Question statuses

At any stage, Create spec generates an implementation plan from graded answers at `docs/vgril/specs/grill-<name>.md`. Update spec rebuilds the entire file; manual edits are replaced and unrelated documents are protected. One split control occupies the former Summary position in the header. Its main button submits the request without switching the drawer and displays pending work; its independent arrow opens a Summary entry without requesting generation. Summary contains no map-changing actions. Grilling continues until the separate Stop action. Without an agent, the specification request waits in the saved queue.

| Code | English label | Meaning |
|---|---|---|
| `open` | Open | No answer yet |
| `ok` | Closed | Specific, convincing answer |
| `weak` | Weak | Vague or flawed answer |
| `gap` | Gap | No substantive answer |
| `verify` | Verify | Based on an untested assumption |

Queued and Reviewing are visual processing states stored in `node.pending`, not question statuses.

## Repository layout

```text
skills/grill/          working skill; edit this copy
  SKILL.md             map setup and waiting-mode selection
  worker.md            shared procedure and event routing
  events/              rules loaded only for the current event
  hybrid.md            Default Codex 15-second wait, then monitor workflow
  monitor.md           Explicit pure monitor workflow
  dispatcher.md        retired compatibility pointer
  parallel-maps.md     multi-map routing for level 1
  config.default.json  knowledge threshold and session rollover settings
  grill.mjs            HTTP server and CLI bridge
  hub/                 stable registry, local controller and Codex adapter
  context.mjs          evidence projection, index and semantic navigation
  ui.html              self-contained vanilla JavaScript map template
  i18n.mjs             locale validation and page rendering
  locales/en.json      English translations; keys are Russian source phrases
test-project/          simulator workspace (.gitkeep is tracked; application sources are absent)
hub/                   Windows native messaging host, installer and Chrome extension
dev/                   simulator, linking, reset, API checks, and the README clip recorder
  fixtures/init.json   simulator's initial questions
docs/                  developer documentation
Examples/              original claude-grill reference; leave untouched
CLAUDE.md              Claude Code context and documentation links
AGENTS.md              Codex instructions and documentation links
package.json           npm scripts; no dependencies
```

Requires Node 18+ (`fetch` and `AbortSignal.timeout`). No build step, linter, or automated test framework is configured; standalone API checks are available.

Use `npm run link:codex` for the test workspace or `npm run link:codex:global` to also link `~/.agents/skills/grill`. Invoke with `$grill grill my project`. `link` and `link:global` are the Claude Code equivalents. After installation, restart the host; the agent starts the server itself.

## Windows Boards Hub

The optional Chrome extension lists registered boards across projects. Search and project groups work alongside Active, which means unfinished regardless of server or agent availability. Closed counts include only current `kind:q` cards graded `ok`; open counts include current `open`, `weak`, `gap`, and `verify` questions. Obsolete cards, root, ideas and previews contribute to neither count.

Open reuses a running board. Play preserves its data and queue, requests the previous Codex session when available or creates an owned background session; command submission alone does not confirm an event consumer. Hub Stop stops the server and processing, preserving a user's terminal session and stopping an owned background process. It does not finish the board or generate a report. Closing a browser tab changes neither processing nor completion.

Completion, server availability, agent state and last observation time are separate. Background chat exposes login and approval requests. Failed helper startup retains the last successful list marked stale, with retry and recovery guidance. Missing directories retain their entries; path recovery checks the board ID. Registration occurs on server startup, including old boards on their next start, without a disk-wide historical import.

See [the Windows installation guide](../hub/README.md). Developer installation uses a per-user native host plus Chrome's manual Load unpacked step. Store publication, clean Windows installation, real model lifecycle and post-reboot startup require separate acceptance; fixture checks do not establish production readiness.

## Ideas on the project map

Use the root menu to attach an idea; the draft becomes a persistent card only after Attach. Creation immediately queues analysis with full branch evidence and indexed access to the entire map, including when the agent is disconnected. Discuss it in the drawer or select Analyze idea to request reassessment. The agent can conclude without new questions when existing answers suffice. Ideas use the familiar five grades and an explanation; ideas match status filters and their counters, but do not count toward question coverage.

Text edits preserve history and automatically reassess the branch; changes to descendant answers also trigger reassessment. Editing during work invalidates old results. Deletion removes the whole branch only after confirmation and waits for work affecting it. Generated specs include only closed idea branches with their risks. If idea text changes during spec generation, the old request is canceled and a new snapshot follows reassessment. Closing an idea never starts implementation.

## Visual explanations

Use Create preview on root/question menus for an interactive wireframe or a diagram. Preview cards have separate projects, manual generation, version history and per-version saved values; they are not graded questions. Git is an external dependency for this feature. See [preview.md](preview.md). `preview.mjs` owns storage and protocol, and `preview-view.mjs` provides the isolated renderer.

## Coverage, discussion and navigation

Root and Reread show one global coverage value: displayed current questions divided by displayed questions plus hidden candidates. Closed questions and follow-ups count; ideas, previews and obsolete questions do not. Unassessed reserve displays no invented percentage. 100% means only that the known reserve is empty, not that answers are satisfactory or all possible questions are known.

Clarifying answers trigger substantive parent reassessment, preserving original answers and prior verdicts. A parent closes only when branch evidence resolves the weakness. New agent discussion replies highlight their cards until the corresponding discussion is open in an active tab; read state is shared across browsers. Message badges count both participants. Nonempty discussion badges are highlighted buttons that open that card’s discussion directly; empty badges remain muted text. Opening a discussion scrolls to its latest message, including when reopening the same card or switching from the answer tab. The Answer/Discuss tabs stick below the panel header while scrolling; messages hidden behind them are not marked read. Project chat is available from the header and the root context menu. I do not understand requests an explanation of the question without sending the existing discussion draft. Separate copy controls appear at the top right of each text block on mouse hover and copy only that question, answer, verdict or chat message. Answers and verdicts occupy separate blocks. Successful copying animates a check mark on the button without shifting content. The same placement applies to answer/verdict history and merged sources; the full Markdown export keeps its button below the export field.

Question card context menus also offer Copy question and Copy answer. Questions copy their full text, prefixed with `P-<priority>` on a separate line for main questions; follow-ups copy their text without a priority prefix. Answers copy the pending submission when present, otherwise the saved answer. Copy answer is disabled when neither exists; obsolete question cards support copying too.

Status filters include ideas and allow zero matches, showing only root when empty. Ancestors provide context but do not inflate match counts. A hidden selected card closes its panel while preserving drafts. Double-clicking empty canvas (outside cards and connection strokes) performs the same fit as Show all. The Show all icon fits the currently visible cards while preserving the status filter, branch isolation and open drawer. Automatic fits can go below 10%; manual zoom has a 10% minimum and accounts for the open drawer.

The connection row orders status, Check connection, then Stop. Check connection fetches fresh agent listening status from the server and reports the result. If disconnected, it asks the bound host session to resume the selected map without opening a drawer; sending the request does not mark the agent connected or reset the map. See [development.md](development.md#check-connection-and-host-session-connection) for Codex and Claude Code setup.

Discussion questions appear automatically on the map, including questions from project and idea chat. The agent reuses existing cards across the whole map, links each question in its reply and places new questions under the appropriate parent. One user message can answer several cards; each receives its own assessment, with original user text and earlier answers preserved. Explanations alone create no cards.

The independent Obsolete toggle adds historical cards to the selected status results regardless of their old grade. It defaults off and is remembered separately for each map in the browser. Historical ancestors needed by current descendants remain dimmed context even with the toggle off; they never count as active tasks.

The agent status line names the task currently delivered for this map (reviewing an answer, writing a reply, rereading, preparing a spec, and other task types). Its green dot breathes while that task remains unfinished, even after the connection grace period expires. The existing animated brand icon remains. Idle connected agents show the usual connection label; server outages keep their separate message. Reduced-motion preferences disable animation while retaining the task text.

Type `8888` outside editable fields to show or hide the session counter in the header. It starts hidden on every page load and includes work outside the map. Hover over it or focus it with the keyboard for input, uncached input, cache, output and reasoning counts in a floating tooltip. Input includes repeated context across all requests, not just the current context. Unsupported or unavailable statistics show no data.

Hover over the map name/title to copy a ready-to-paste continuation request for another agent session. It includes the project directory, saved map paths, skill and CLI paths, language and exact start command. Keyboard focus and touch devices also expose the control. Copying does not transfer the active event listener; stop the previous session from serving the map before resuming elsewhere.

The project chat keeps its conversation dropdown on the left and compact + button on the right in the fixed drawer header. The controls match light/dark themes and truncate long titles without widening the drawer. Start a new conversation or return to an older one; labels use each conversation’s first message. Existing chat remains the first conversation. Each conversation preserves its own browser draft and saved messages. All conversations can queue messages; the server processes adjacent messages from one conversation together in FIFO order.


Every mutation receives a durable action receipt before execution. The header queue circle counts waiting messages and internal tasks, separately from current work and the 20-action admission limit. Hover to inspect, click to pin, and use the problem icon to revisit errors. Root offers an archive of removed cards and preserved inputs; reread reviews that evidence. Submission remains available while the agent works. Every waiting mode prepares and applies events in the bound session without per-event children.

Accepted actions update the browser immediately: submitted answers, chat messages, idea edits, new cards and deletions are visible while processing waits in FIFO order. Pending cards remain read-only until created. Cancellation or failure restores canonical content; failures are available in queue problems.

The Notifications button immediately before the agent status shows the number of active header notices (connection result, finished map, queue acknowledgement and session rollover hint). Clicking opens their list without expanding the header or changing the drawer. It starts closed, updates while open, and closes on outside click or Escape. With zero notices the button is hidden and any open list closes; the count is active notices, not unread history. Submission errors retain their existing toast.


Every weak/gap/verify question receives a gap review across the map. Existing questions are reused; checked answers from other branches appear as sourced supplements beside the original answer and in exports. All necessary missing clarifications appear as ordinary children at any depth. If a grading result omits this check, a separate durable follow-up task repairs it without another user submission. Closed children alone never prove the original answer; ordinary reserve issuance still uses its existing batch size.

The bound session reads complete required evidence and writes/preflights token-specific local results before applying them. The compact knowledge index aids navigation; historical descendant usage remains counted with completeness labels. Real matched cost/quality acceptance is separate from deterministic checks.

The arrow next to Check connection offers **Continue in a new session** for Codex. It finishes reserved work, saves notes and asks the current agent to create one fresh task and transfer this same map. Browser submissions remain queued during transfer. The old task stops serving the map and retains its history; it is not deleted or recursively archived. The menu and notifications show progress or an actionable transport/host error. Automatic creation requires the host create_thread tool. The title copy button supports untransferred maps and prepared manual handoffs. After attachment, use the connection dropdown again for another session switch; title-copy alone cannot rebind a protected map.

Settings is the last entry in the Summary / Knowledge files dropdown. Its 0–30 second slider delays new answer/chat processing until submissions pause; 0 keeps immediate delivery. Inputs remain visible and durable while waiting. Settings also select automatic reread after the last open card or explicit reread only, and a system, light, dark or blue theme. All settings are saved per map; correction checks and active work continue independently.

Settings also offer filter auto-centering: fit the currently visible map like double-clicking empty space, or preserve pan and zoom when disabled.

A graded answer offers Discuss beside Change answer. It opens discussion with the existing agent verdict visible as a quoted grade explanation and focuses the message field. Opening it sends nothing and creates no synthetic chat history; the next submitted message includes the verdict quote through the existing discussion contract.
