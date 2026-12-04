# Startup source scout

Run once before initializing a new map, never from an event handler. This is the
only automatic child-agent exception to the single-session event workflow.
Use the host's native agent tool, not a nested CLI/model process. If that tool is
unavailable or repository policy prohibits delegation, disclose the limitation
and perform the same bounded reconnaissance in the primary session.

The primary session chooses the map name/root and language, reads applicable
repository instructions and project exclusions, then runs
`G sources --prepare --topic <launch question>` **before** `G start`. Prepare is
idempotent for a saved selection and refuses to change an existing legacy map.
For interrupted initialization reuse its saved selection; if it is pending,
resume scouting. For an interrupted legacy initialization use `expected:null`
when saving an explicit selection. Do not reset or silently narrow resumed maps.
Start the loading page with the chosen language, but do not request the knowledge
index or initialize questions until selection is complete.

Give exactly one fresh read-only scout the launch question/brief, project cwd,
absolute CLI path, map name/root, language and applicable repository rules.
Do not give it the accumulated conversation. Its task:

- Read `.grill/knowledge-ignore.json` before project contents; never inspect
  ignored paths. A directory exclusion covers all descendants. Malformed or
  unreadable policy is a blocker, not an empty exclusion list.
- Use `G sources --browse` for the root and `--browse --path docs/` for a
  relevant directory. Each call inspects at most 200 entries, never recurses,
  and reports `truncated`. Use at most 12 directory calls, depth at most 4,
  and read at most 8 relevant files, each at most 12000 characters. Target known
  paths from the launch brief or README if a listing is truncated. Do not run
  recursive file listings, index the project, or enumerate bulk imports.
- Select README/project instructions and topic-relevant documentation, manifests,
  schemas and key source files. Prefer exact files or narrow directories;
  do not select an entire import/upload tree to investigate one example.
  Code may be selected for manual verification, but only md/mdx/rst/txt documents
  enter the knowledge index. Shared `docs/vgril/` records are always available
  unless explicitly ignored by the user.
- Return `{topic,roots:[{path,reason}]}` (at most 100 roots) plus a concise
  evidence summary and limitations. Use project-relative paths, `/` separators,
  trailing `/` for directories and a short reason in the map language. Empty
  roots are valid for a brief-only discussion. Distinguish observations from
  inference; truncation or an unselected file never proves missing functionality.
- Do not write project files, edit exclusion rules, spawn another agent, start
  or initialize a map, consume events, grade answers, or choose a waiting mode.
  Return the result to the primary session; it owns all mutations.

The primary session checks the result against exclusions and the launch topic,
reads `G sources` for the exact current selection, and writes a UTF-8 JSON file:

```json
{"expected":{"status":"pending","topic":"Launch question","roots":[]},"selection":{"status":"selected","topic":"Launch question","roots":[{"path":"README.md","reason":"Project goals"},{"path":"docs/auth/","reason":"Authentication design"}]}}
```

Run `G sources --file <file.json>`, then `G knowledge --compact`. Keep the scout's
summary for orientation; read selected primary evidence needed to verify claims
instead of repeating its entire search. Report gaps honestly and continue normal
initialization. If scouting fails, keep pending visible and retry or perform the
bounded fallback; never silently restore full-project indexing.

## Later scope changes

The user can edit paths in Knowledge files. The primary session can extend the
selection with `G sources --file` using the exact `expected` value and preserving
existing roots/reasons. Browse targeted metadata without another child agent.
Do this between deliveries; changing selection invalidates in-flight evidence.
If an active event needs an unselected source, finish it with an explicit
`type:failure` explaining the missing scope, extend the selection, and have the
user retry that failed action. Never regrade against stale context or silently
drop the action. User exclusions always win; an automatic extension cannot
restore them. Reuse persisted selections on continuation and session transfer.
