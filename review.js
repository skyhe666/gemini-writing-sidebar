export const MAX_SOURCE_LENGTH = 60000;
export const MAX_PARAGRAPH_LENGTH = 8000;

export function emptyDraft() {
  return { source: "", context: "", paragraphs: [], index: 0, pending: null };
}

export function splitDraft(draft, source) {
  const previous = new Map();
  for (const paragraph of draft.paragraphs) {
    const copies = previous.get(paragraph.original) ?? [];
    copies.push(paragraph);
    previous.set(paragraph.original, copies);
  }
  const paragraphs = [];
  let cursor = 0;
  for (const part of source.split(/(\r?\n[ \t]*\r?\n[ \t\r\n]*)/)) {
    const original = part.trim();
    if (original) {
      const start = cursor + part.length - part.trimStart().length;
      const saved = previous.get(original)?.shift();
      paragraphs.push({ id: crypto.randomUUID(), edits: null, notes: [], ...saved, original, start });
    }
    cursor += part.length;
  }
  const selected = draft.paragraphs[draft.index]?.id;
  return { ...draft, source, paragraphs, index: Math.max(0, paragraphs.findIndex((p) => p.id === selected)) };
}

export function draftText(paragraph) {
  const accepted = (paragraph.edits ?? []).filter((edit) => edit.decision === "accept");
  let output = "";
  let cursor = 0;
  for (const edit of accepted) {
    output += paragraph.original.slice(cursor, edit.start) + edit.after;
    cursor = edit.start + edit.before.length;
  }
  return output + paragraph.original.slice(cursor);
}

export function documentText(draft) {
  let output = "";
  let cursor = 0;
  for (const paragraph of draft.paragraphs) {
    output += draft.source.slice(cursor, paragraph.start) + draftText(paragraph);
    cursor = paragraph.start + paragraph.original.length;
  }
  return output + draft.source.slice(cursor);
}

function readEnvelope(text, id) {
  const candidates = [
    ...Array.from(text.matchAll(/\x60\x60\x60(?:json)?\s*([\s\S]*?)\x60\x60\x60/gi), (match) => match[1]),
    text.trim().replace(/^json\s*(?=\{)/i, ""),
  ];
  for (const candidate of candidates) {
    // Gemini can attach a code-language label or a copy button to the block.
    const first = candidate.indexOf("{");
    const last = candidate.lastIndexOf("}");
    if (first < 0 || last < first) continue;

    let value;
    try {
      value = JSON.parse(candidate.slice(first, last + 1));
    } catch {
      continue;
    }
    if (value?.id === id && value.end === id) return value;
  }
  return null;
}

function validateFields(edit) {
  if (!edit || typeof edit.before !== "string" || !edit.before.trim()
      || typeof edit.after !== "string" || typeof edit.reason !== "string"
      || edit.after.length > MAX_PARAGRAPH_LENGTH || edit.reason.length > 600) {
    throw new Error("Gemini 返回的改动字段不完整。可重新发送这次请求。");
  }
}

export function readReview(text, request, paragraph) {
  const payload = readEnvelope(text, request.id);
  if (!payload) return null;
  if (!Array.isArray(payload.edits) || payload.edits.length > 12
      || !Array.isArray(payload.notes) || payload.notes.some((note) => typeof note !== "string")) {
    throw new Error("Gemini 返回的格式不符合逐条审阅要求。可重新发送这次请求。");
  }

  const notes = payload.notes.slice(0, 10).map((note) => note.slice(0, 800));
  if (request.targets.length) {
    const proposals = new Map();
    const anchors = new Map(request.targets.map((target) => [target.id, target.before]));
    for (const edit of payload.edits) {
      validateFields(edit);
      if (proposals.has(edit.id) || !anchors.has(edit.id) || anchors.get(edit.id) !== edit.before) {
        throw new Error("Gemini 改动了批注范围。之前的采纳与批注已保留。");
      }
      proposals.set(edit.id, edit);
    }
    if (proposals.size !== anchors.size) {
      throw new Error("Gemini 漏掉了部分批注。可重新发送这次请求。");
    }
    return {
      notes: [...new Set([...paragraph.notes, ...notes])].slice(-10),
      edits: paragraph.edits.map((edit) => {
        const proposal = proposals.get(edit.id);
        if (!proposal || edit.decision === "accept") return edit;
        return {
          ...edit, after: proposal.after, reason: proposal.reason, comment: "",
          decision: proposal.after === edit.before ? "keep" : "pending",
        };
      }),
    };
  }

  const edits = [];
  let omitted = 0;
  for (const edit of payload.edits) {
    validateFields(edit);
    if (edit.before === edit.after) continue;
    const start = paragraph.original.indexOf(edit.before);
    if (start < 0 || paragraph.original.indexOf(edit.before, start + 1) !== -1) {
      omitted += 1;
      continue;
    }
    edits.push({
      id: crypto.randomUUID(), start, before: edit.before, after: edit.after,
      reason: edit.reason, decision: "pending", comment: "",
    });
  }
  edits.sort((a, b) => a.start - b.start);

  const safeEdits = edits.filter((edit) => !edits.some((other) => (
    edit !== other && other.start < edit.start + edit.before.length
    && edit.start < other.start + other.before.length
  )));
  omitted += edits.length - safeEdits.length;
  if (omitted) notes.push(`有 ${omitted} 条建议无法在原文唯一定位或与其他改动重叠，已跳过。`);
  if (omitted && !safeEdits.length) throw new Error(notes.at(-1));
  return { edits: safeEdits, notes };
}
