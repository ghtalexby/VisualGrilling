# VisualGrilling

A Codex and Claude Code skill for visual project grilling in your browser. The agent studies your project in the current session, opens a local map, and asks questions on it. You answer on the map; the agent grades your answers and digs deeper into weak spots. No additional API key is required.

![One-minute demo: the agent maps five questions, grades answers as Weak, Closed and Gap, revises a verdict in discussion, and writes a summary](images/promo.webp)

The clip uses a scripted demo project.

## How grilling works

1. The agent studies the code and project description and creates a map with five main questions.
2. You choose an answer option or write your own. The agent assigns a status — Closed, Weak, Gap, or Verify — explains its verdict, and adds follow-up questions.
3. Use the discussion tab to clarify a question or challenge a verdict. When discussion establishes a decision, the agent automatically updates the question grade without another submission.
4. The add-questions button expands the review with three main questions. The square Stop button opens a themed confirmation asking whether to stop the server. No is focused by default (Enter): processing stops but the map remains readable. Yes also closes the server; Cancel or Escape changes nothing. Both stop choices preserve accepted answers and pending work for Play in the Hub, work without a connected agent, and request no summary or report. Summary remains available from the specification dropdown; finish is a separate queued API action.

At any stage, **Create spec** generates an implementation plan at `docs/specs/grill-<name>.md` inside the project being reviewed. **Update spec** rebuilds the entire file, including any manual edits. Unnamed maps use `grill-legacy.md`. The simulator produces only a demonstration document marked `[sim]`.

The map and event queue are saved in `.grill/<name>/`; the final report is saved as `report.md` in that directory. Unnamed maps store their files directly in `.grill/`. If the agent session closes, new actions wait in the queue and you can resume in a new session. Only one agent session should serve a given map.

The page and agent replies use the language in which you ask to start grilling. You can also explicitly request a language. The choice is saved per map. CLI diagnostics and simulator fixtures remain Russian.

## Installation

The optional Windows **Boards Hub** lists registered maps across projects in a Chrome extension, with search, project groups and an Active filter that includes every unfinished board, even when stopped. Open returns to a running map; Play resumes Codex or starts an owned background session. Hub Stop stops that board's server and processing while retaining saved work and pending events. It does not request the map's finish report. Completion, server availability, agent state and observation time are shown separately.

### Chrome extension (Windows Boards Hub)

The extension source is in [hub/extension](hub/extension). To install the local component and load the extension:

1. Install Node.js 18+ and Codex. The installer also requires the Windows .NET Framework C# compiler.
2. From this repository's root, run:

   ```powershell
   powershell -ExecutionPolicy Bypass -File hub/install.ps1
   ```

3. Open `chrome://extensions` in Chrome and enable **Developer mode**.
4. Click **Load unpacked** and select the installed extension folder printed by the installer. By default it is `%LOCALAPPDATA%\VisualGrilling\Hub\install\extension`; if `GRILL_HUB_HOME` is set, it is `<GRILL_HUB_HOME>\install\extension`.
5. Open **VisualGrilling — Доски** from Chrome's extensions menu to view your boards. The extension binds to the local component automatically; no secret copying is needed.

Loading only the source folder does not install the local component required for board commands. After reinstalling, reload the extension in `chrome://extensions`. See [the Hub installation guide](hub/README.md) for Codex executable configuration and troubleshooting.

The Chrome Web Store listing is not published; clean-machine, terminal Codex lifecycle and post-reboot acceptance remain separate checks. Existing maps enter the registry on their next server start; the installer does not scan historical projects.

### Agent skill

Requires Node.js 18+ and an installed Claude Code or Codex. No dependency installation or build step is needed.

From this repository's root, run the command for your agent:

| Agent | Command | Skill location |
|---|---|---|
| Claude Code | `npm run link:global` | `~/.claude/skills/grill` |
| Codex | `npm run link:codex:global` | `~/.agents/skills/grill` |

The installer links to `skills/grill`, so keep this repository in place. It validates the instruction package, preserves occupied directories and unrelated links, and reports an error. To install for just one project, copy the entire `skills/grill` directory to `<project>/.claude/skills/grill` for Claude Code or `<project>/.agents/skills/grill` for Codex. Include `events/`, `worker.md`, `knowledge.md`, `preview-format.md`, and the waiting-mode files `hybrid.md`, `monitor.md`, `dispatcher.md`, and `parallel-maps.md`; copying only `SKILL.md` is insufficient.

After installation, restart Claude Code or Codex and open the project you want to review.

## Start from chat

In **Claude Code**, write:

```text
grill my project
```

In **Codex**, write:

```text
$grill grill my project
```

The agent studies the project, starts the local server, and opens the map in your browser. You do not need to start the server or simulator manually. Answer on the map and keep the agent session open.

You can also review an idea without code: add a brief describing the product, its users, the problem it solves, and how it makes money. To resume the `main` map, write `continue grilling main` in Claude Code or `$grill continue grilling main` in Codex.

Codex skill locations and `$` invocation are described in the [official Codex documentation](https://learn.chatgpt.com/docs/build-skills).

Detailed developer documentation is in [docs/](docs/README.md).

## Developer debugging

Hover over the Grilling map header text to see the installed version. Run `npm run release` for a new release (`1.0.0` → `1.0.1` → `1.0.2`); this updates the repository and copied-skill version files without publishing or creating a Git tag. See [release details](docs/development.md#release-version).

Run the following commands from this repository's root unless a directory change is shown.

### Map and server without an agent

```bash
npm run sim          # start the server in test-project/.grill, load questions, open the browser
```

Answer on the map. The simulator uses simple heuristics: `не знаю` ("I don't know") or fewer than 4 characters → Gap; more than 25 characters with a digit → Closed; `думаю…` ("I think…") → Verify; otherwise → Weak. It adds follow-up questions, replies to discussions, and handles requests for more questions, a reread, a final summary, and a specification. The summary panel shows the current map state.

`npm run sim` reinitializes the selected map. Use `--keep` to continue a saved map.

- `npm run sim:keep` — continue the existing map without overwriting it.
- `node dev/simulate.mjs --delay 5000` — increase the simulated thinking time to inspect queue states in the UI.
- `node dev/simulate.mjs --name arch` — use a named map in `test-project/.grill/arch`; `npm run list` lists all maps.
- `npm run status` — inspect the unnamed map in `test-project`.
- `npm run stop` — stop all map servers in `test-project`, preserving their data.
- `npm run reset` — stop those servers and delete `test-project/.grill`, including all maps and reports.

Ctrl+C exits the simulator but leaves the map server running. Reload with F5 after editing `ui.html`. After editing `grill.mjs`, exit the simulator, run `npm run stop`, then `npm run sim:keep`. For a named map, pass the same name: `node dev/simulate.mjs --keep --name arch`.

Run `node dev/check-watch.mjs` to check background-wait transport and recovery, and `node dev/check-spec.mjs` to check specification creation and updates. It uses a temporary project and does not affect user maps. See the [development guide](docs/development.md) for other verification scenarios.

## Single-session event handling

The bound primary session prepares, preflights and applies every event using `skills/grill/worker.md` and only its routed rules. `handoff.md` defines local inbox/result files and complete multipart preflight. Waiting modes live in `hybrid.md`, `monitor.md` and `parallel-maps.md`; `dispatcher.md` is a retired compatibility pointer. `config` merges knowledge/session settings without a server; legacy griller/reuse settings are validated but inactive. `watch --inbox` writes full events with compact headers; `apply notes` replaces changed durable notes and the server generates `session.md`. Codex defaults to hybrid (`wait --timeout 15 --inbox`, then monitor on timeout); pure monitor is explicit, and blocking wait requires explicit request, confirmed standalone host or diagnosed transport failure. Other hosts use inline levels 0/1. Never fetch or re-arm during preparation. Run `dev/check-workers.mjs` and `dev/check-monitor.mjs`.

`config.default.json` advertises knowledge extraction and session rollover settings. Valid legacy `roles.griller` and `workerReuse` entries are ignored with a stderr diagnostic; they never enable child agents. Run `node "<skill directory>/grill.mjs" config` from the project to inspect merged active settings.

`watch --inbox` writes a full event to the map's `inbox.json` and prints a short line. The server generates `session.md` with brief, architecture, language and notes updated through `apply notes`. Run `node dev/check-workers.mjs` for transport checks, or `node dev/simulate.mjs --inbox --no-open --delay 200 --name sim-workers` for simulator coverage. Host/model integration requires the manual checks in the development guide.

## Parallel maps

Level 1 can serve several maps in one session with one background watch per map and sequential event handling. Codex (hybrid, pure monitor or level 0) keeps one map per session. The header switcher uses protected, read-only `GET /api/maps` to show sibling maps under the same `--dir`; it never starts/stops servers. Finished maps are unwatched at the persisted finish boundary, including failed finish, but their servers remain readable. `watch --inbox` event and expired lines carry `name` (null for legacy). Run `node dev/check-maps.mjs`; real host validation is described in [docs/development.md](docs/development.md).

A fresh checkout includes the npm scripts and helpers, simulator fixture `dev/fixtures/init.json`, and `test-project/.gitkeep`. Runtime `.grill/` directories are ignored. Explicitly continuing a finished map resets only the session's local completion flag; it stays served until a new finish event, while the server keeps the previous summary.

Codex defaults to hybrid waiting: after each round, `grill.mjs wait --timeout 15` receives the next event or times out, then `grill.mjs monitor` arms event-driven wake-up. Pure monitor remains available on explicit request. Once armed, idle time does not trigger model turns; ordinary launches do not repeat wake-up verification. See [the monitor workflow](skills/grill/SKILL.md#codex-hybrid-default-waiting-mode) and [verification](docs/development.md#codex-monitor-verification). Blocking wait is reserved for an explicit user request, a confirmed standalone (--no-daemon) host, or a diagnosed host/transport failure.
