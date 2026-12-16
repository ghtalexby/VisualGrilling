// A view for a single, uninterrupted inbox consumer. Never mutate the canonical event.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const bytes = value => Buffer.byteLength(JSON.stringify(value));
function local(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 16000) throw Error("Недоступный контекст");
  return fs.readFileSync(file, "utf8");
}

function background(event, inbox, seen) {
  const dir = path.dirname(inbox), index = event.knowledge?.index;
  if (![dir, path.resolve(".grill")].some(root => path.join(root, "knowledge-agent-index.json") === index)) return;
  try {
    const session = local(path.join(dir, "session.md"));
    const { revision, ...sources } = JSON.parse(local(index));
    if (!revision || revision !== event.knowledge.revision) return;
    // The map revision changes even when all selected source documents are identical.
    const key = createHash("sha256").update(JSON.stringify([dir, index, session, sources])).digest("hex").slice(0, 24);
    return key === seen ? { key, unchanged: true } : { key, session, sources };
  } catch { return; } // Keep ordinary file reads when the shared index is unavailable.
}

export function changeView(previous, event, header, seen) {
  if (event.contextScope !== "live" || event.capturedForSpec || event.workerContext ||
      !["answer", "discuss", "question", "reevaluate", "reread", "knowledge"].includes(event.type)) return;
  const { deliveryTraceId, mapRevision, evidenceRevision, actionIds, causes, ...change } = structuredClone(event);
  const base = previous.contextScope === "live" && !previous.capturedForSpec && !previous.workerContext &&
    previous.hubEpoch === event.hubEpoch && previous.language === event.language ? previous : null;
  const before = base?.context?.questionTitles, titles = change.context?.questionTitles;
  if (typeof before === "string" && typeof titles === "string") {
    const old = new Set(before.split("\n")), current = new Set(titles.split("\n"));
    const diff = { remove: [...old].filter(line => !current.has(line)), add: [...current].filter(line => !old.has(line)) };
    if (bytes(diff) < bytes(titles)) {
      change.context.titleChanges = diff;
      delete change.context.questionTitles;
    }
  }
  // Never use a partial/related node as evidence for a different representation.
  const known = new Map((base?.context?.focus || []).map(node => [node.id, JSON.stringify(node)]));
  const cards = change.context?.focus || change.nodes || [];
  let references = 0;
  for (const [i, node] of cards.entries()) {
    if (node.id && known.get(node.id) === JSON.stringify(node)) {
      cards[i] = { unchangedFocusId: node.id };
      references++;
    }
  }
  if (change.type === "answer") {
    const card = change.context?.focus?.find(n => n.id === change.id);
    if (card) {
      if (card.q === change.question) delete change.question;
      if (card.why === change.why) delete change.why;
      if (card.area === change.area) delete change.area;
      if (card.pending?.answer === change.answer) delete card.pending.answer;
    }
  }
  const result = { type: header.type, id: header.id, token: header.token, name: header.name, language: header.language,
    hubEpoch: header.hubEpoch, inbox: header.inbox, change,
    ...(references || change.context?.titleChanges ? { from: base.token } : {}),
    background: background(event, header.inbox, seen) };
  if (bytes(result) <= 15500) return result;
}
