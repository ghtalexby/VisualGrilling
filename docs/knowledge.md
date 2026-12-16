# Shared project knowledge

The semantic workflow and editable format are specified in [knowledge.md](../skills/grill/knowledge.md). `knowledge.mjs` handles deterministic file operations; `grill.mjs` owns event tokens and map state. No new dependency, model service or background extraction is required.

## Storage and navigation

The Summary button “Knowledge documents and sources” toggles its document list and selected document together. Collapsing remains effective across polling and late index responses; reopening refreshes the index without changing map state.

`docs/vgril/` holds editable topical knowledge, with generated specs in `specs/`. `.grill/knowledge-index.json` is a generated project-wide navigation index, independent of the selected map name and `--dir`. `.grill/knowledge-ops/` contains a project-wide writer lock, pending transaction, completed/conflicted journals and retained original backups. These are runtime data, not authored knowledge. Neither init nor resetting one map deletes shared knowledge.

The index lists maps under the selected maps root and project Markdown/MDX/RST/text documents with content hashes, fresh headings/excerpts and relative-link availability. It skips symlinks, `.git`, `.grill`, `node_modules` and Examples. Outside the project `docs/` tree it also skips build/cache/environment directories named `target`, `build`, `dist`, `out`, `coverage`, `.next`, `.nuxt`, `.cache`, `.venv`, `venv` and `__pycache__` (case-insensitive). These directories are excluded before enumeration, so inaccessible build artifacts cannot abort navigation. This is an explicit directory policy, not a `.gitignore` interpreter; ignored authored documentation can still be indexed. An unreadable nonexcluded directory produces a path-specific warning while readable documentation remains in the index. Such warnings still block knowledge saving until resolved or explicitly skipped at finish; they are never treated as complete context. Budgets are 1000 documents, 10000 visited directory entries, depth 12 and 200000 characters per document; top-level text documents and docs/ are scanned before other trees. Reaching the entry or document budget returns a partial index with a path-specific warning instead of throwing. The discovered inventory remains available for excluding the offending directory; ordinary events can still be delivered. Warnings block knowledge saving until resolved or explicitly skipped at finish; a partial index is never treated as complete context. Links to local servers are explicitly local-only; web links are not claimed verified. Missing local targets are marked unavailable. No source code content is indexed.

## Analysis file exclusions

New maps use [bounded startup source selection](../skills/grill/source-scout.md).
Before start, `sources --prepare --topic ...` writes a pending policy in the
selected map directory. One fresh read-only host agent explores bounded directory
metadata and selected files, returning roots, reasons, evidence and limitations.
The primary session saves the selection before init. No event handler launches a
model; all grading remains in the primary session. Hosts without an agent tool
use a disclosed bounded inline fallback. Existing maps retain their legacy scan
until an explicit selection is saved; continuation never reruns selection.

`<map>/knowledge-sources.json` stores `{status,topic,roots:[{path,reason}]}`.
Selected maps have their own full/compact index files in that same directory;
event metadata supplies the correct absolute paths. The project-wide filenames
above remain the legacy fallback. Shared knowledge files, writer locks and user
exclusions retain their project-wide ownership. Selected paths are traversed
directly through their ancestors, without listing unrelated siblings. Code files
can be selected for agent inspection but are not added to the text-document index.
`docs/vgril/` remains included for cross-map identity/provenance checks, subject to
user exclusions. Empty roots means shared knowledge only, never full-project scan.
Pending selection produces an explicit warning and blocks init/knowledge commits.

Knowledge files shows the map topic and reasons and offers Edit map sources.
The editor accepts one project-relative path per line with `/` for directories;
changes affect only this map. Existing reasons survive edits, new paths are marked
as user selections. Save uses compare-and-swap against the policy captured when
editing began; conflicts preserve the draft. Cancel editing and refresh before
retrying a conflict. Removed, ignored, malformed or symlink paths cannot be added.
Shared exclusion controls below retain their existing behavior for all maps.
Selection changes invalidate active evidence, including knowledge saves. Extend
sources between deliveries; an active event blocked by missing scope fails
explicitly before extension and user retry. Unselected material is unexamined,
never evidence of missing functionality. New document provenance must come from
selected paths or shared knowledge; historical embedded sources remain preserved.

Both full and compact indexes include `selection` (null for legacy). Selection
participates in `documentsRevision` alongside documents, exclusions and warnings.

The Knowledge files entry in the spec dropdown, after Summary opens a drawer with Included and Ignored filters, a left Directories tab and a right Files tab. Directories is a collapsible folder-only tree; Files lists full paths. Each tab retains its own case-insensitive name/path search. Search shows matching full paths independently of collapsed ancestors. Included lists discovered text documents, including unreadable/oversized files with their errors. Remove excludes a file or an entire directory subtree; Restore removes that exact exclusion rule. Nested explicit exclusions remain after restoring a parent. Neither action deletes a file. Refresh rescans the project. The existing extension/directory/traversal policy applies; this is a document inventory, not a source-code inventory.

Project-relative exclusions persist in `.grill/knowledge-ignore.json`, shared by all maps and custom map roots. Ignored paths remain restorable even if the file disappears. Entries ending in `/` exclude a directory and all descendants, including future files, before enumeration. Other entries match exact files. They are skipped before reading, hashing, parsing or indexing, produce no size/read warnings, and cannot be read through the knowledge viewer or used as new knowledge sources/write targets. Existing embedded historical snapshots remain. Workers honor `index.ignored` during manual context selection too. Existing answers and already delivered context are not erased; use Reread or retry a failed finish explicitly after changing exclusions.

`GET /api/knowledge` adds `files:[{path,error?}]`, `directories:[path]` (included directories with trailing `/`), `ignored:[path]` and `documentsRevision`. `files` contains included candidates (including failed reads); `documents` remains only successfully indexed documents. `documentsRevision` hashes documents, ignored paths and warnings; a changed exclusion policy invalidates an in-flight knowledge save even for an oversized document. Protected `POST /api/knowledge-ignore {path,ignored:boolean}` returns `{ok:true}`; mutations serialize under the project writer lock. Paths are bounded to 1000 characters; there are at most 1000 exclusions. Adding requires a discovered file or directory; restoring a saved missing path is allowed. The UI then refreshes the index.

## Writes and recovery

Agent writes are serialized per project by an exclusive PID lock. A dead owner can be reclaimed under a separate exclusive reclamation guard; live owners cause an explicit retryable error. If a process dies during reclamation itself, a retained `reclaim/` guard blocks further reclamation safely; inspect the lock owner and remove only that empty guard after confirming no reclaimer remains. The complete expected document-index revision is checked under the writer lock. Each target must have a matching SHA-256 expected version and valid managed metadata. New targets require `expected:null`; user documents without the marker cannot be replaced. Paths, record identity, sources and limits are validated before a journal is published.

The journal contains the full intended files. The writer renames originals to retained operation-specific backups, verifies their content hash again, then exclusively creates replacements. It never replaces an editor-created target. Restart exposes a pending operation as blocked; index refreshes never publish it. Retry restores any missing originals, archives the owning operation, and requests fresh extraction against the actual partial results. A conflicting operation is visible, blocks saving, and keeps originals and partial outputs. Only the owning map can archive that journal through retry or skip; unrelated maps cannot discard it. Restore uses exclusive creation. If skip cannot archive an inaccessible journal, it records a warning and still permits finishing, but that journal is never resumed automatically. Completed operations retain their backups. Administrators may archive old journals/backups after checking them; there is no automatic destructive retention policy.

This is recoverability, not filesystem-wide atomicity for arbitrary editors. Files may be temporarily absent/partially published during a multi-file operation; the index is rebuilt after publication. External editors do not participate in the lock. Changes before or during the rename are detected, while a process holding an old file descriptor can write the retained backup later. Such late writes remain recoverable there; no portable Node filesystem primitive guarantees a compare-and-swap against a noncooperating editor. Atomic-save editors creating a competing target cause exclusive creation to fail. No old backup is discarded.

Sources and their text snapshots are embedded in each Markdown record, so a repository clone without `.grill` retains provenance. Existing historical sources survive updates even if their original is gone. New sources must match the captured current-map evidence projection, archived raw node, or document hash/excerpt. Current-map `sources` deliver only `{card,version}`: write the managed metadata source with `path:sourcePath`, `map`, `session`, `card` and `version`, omitting `snapshot`. On apply the server injects the exact captured JSON snapshot for that session/card/version; unknown versions return 400 before publication. Previously stored historical sources and manual refinements remain preserved. Semantic fields never enter this stable projection or its hash, so annotation-only updates do not make knowledge sources stale. Semantic truth, user acceptance and author authenticity remain agent/user responsibilities; Git name is provenance, not authentication.

## Queue and protocol

Each event gains `knowledge:{index,revision,documents,maps,warnings}` or `{error}`. Read the actual index and selected documents, not just the counters. `GET /api/knowledge` refreshes navigation; `GET /api/knowledge-document?path=…` reads a bounded project document for the source viewer. Both are protected by the normal Host and `x-grill:1` checks.

Successful reread queues a separate `knowledge` event only if knowledge.finishOnly=false and at least `knowledge.rereadThreshold` answered cards changed since the last successful extraction (default 5, integer 1–500, set in the maps-root `config.json`). Finish cancels automatic reread as before, but queues its own mandatory knowledge stage and waits for submitted work, explicit rereads and specifications. Knowledge delivery includes `token,reason,title,brief,arch,session,author,date,sourcePath,map,nodes,sources`. `nodes` use compact context; `sources:[{card,version}]` omit duplicated snapshots. The server retains the exact captured evidence until apply. A successful file commit, including an explicit empty `files` result, records answered-source digests in `knowledgeSeen`; failures and skipped extraction do not establish a saved baseline. Manual retry/import and mandatory finish extraction bypass the reread threshold. Apply checks the delivery token and semantic map revision. A stale result is rejected and requeued. It never changes spec snapshots. `knowledgeJob` persists queued/thinking/blocked status; public `knowledgePending` omits tokens and source snapshots. `knowledgeResult` exposes saved/error/skipped status, paths, operation ID or error.

`apply knowledge` accepts `files` or `error` with optional `questions`. Retry and explicit user skip use protected POST `/api/knowledge-retry` and `/api/knowledge-skip`. Skip is allowed only for blocked saving during finish. Clarification questions created during finish fail that finish action but keep its boundary: their cards remain answerable, and after answering them the user explicitly retries the failed stage at the queue tail (`/api/knowledge-retry`) or skips it. Outside finish, answering every clarification card re-arms extraction automatically. `apply finish` must echo the token and is rejected before the memory stage completes. Restart recovers knowledge and finish delivery. `POST /api/knowledge-import` requests a separate historical semantic review; it does not mechanically promote historical answers to current decisions.

CLI commands: `knowledge`, `knowledge-import`, `knowledge-retry`, `knowledge-skip`, `spec-migrate`, with the usual map options. `spec-migrate` and automatic migration on the next spec request operate only on the selected map's owned `docs/specs/grill-<name>.md`. The destination is `docs/vgril/specs/`; collisions fail, outgoing relative links are rebased, the original is retained, and the canonical `specFile` changes only after verification. Retained originals keep old incoming links usable; agents must report and update those references during a requested project migration. This deliberately preserves manual edits and makes interrupted copies repeatable.

## Verification

Run `node dev/check-knowledge.mjs`, `node dev/check-knowledge-browser.mjs`, existing API checks, workers/maps, locale and the simulator. Existing suites use `knowledge-fixture.mjs` to acknowledge no-op extraction explicitly; the knowledge suite covers the new stage directly. Real-agent acceptance remains separate: cross-session term reuse with provenance, rejected unaccepted suggestions, incompatible definitions and focused resolution, topical document selection after manual edits, and unknown historical authors. Deterministic file/API checks do not establish semantic quality.

Agent navigation uses `.grill/knowledge-agent-index.json`, a compact projection with paths, versions, headings, managed identities/status, errors, warnings and exclusions. Full provenance/inventory remains in `knowledge-index.json`. `knowledge --compact` selects the projection; event metadata provides both index paths.
