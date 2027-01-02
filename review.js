export const MAX_SOURCE_LENGTH = 60000;
export const MAX_PARAGRAPH_LENGTH = 8000;

export function emptyDraft() {
  return { source: "", context: "", paragraphs: [], index: 0 };
}

export function restoreDraft(saved = emptyDraft()) {
  const { pending, ...draft } = saved;
  return {
    ...draft,
    paragraphs: draft.paragraphs.map((paragraph) => {
      const request = paragraph.request ?? (pending?.paragraphId === paragraph.id ? pending : null);
      if (!request) return paragraph;
      if (request.phase === "sending" || !request.phase || (request.phase === "queued" && !request.tabId)) {
        const phase = request.tabId ? "waiting" : "attention";
        return { ...paragraph, request: { ...request, phase } };
      }
      return paragraph;
    }),
  };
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

function readTree(text) {
  const tokens = text.match(/"(?:\\[\s\S]|[^"\\])*"|[\w$]+|[^\s]/g) ?? [];
  let cursor = 0;

  function expect(token) {
    if (tokens[cursor++] !== token) throw new Error("Invalid tree");
  }

  function value(depth) {
    if (depth > 4) throw new Error("Invalid tree depth");
    const token = tokens[cursor++];
    if (token?.startsWith('"')) return JSON.parse(token);

    if (token === "{") {
      const fields = Object.create(null);
      while (tokens[cursor] !== "}") {
        const label = tokens[cursor++];
        const key = label?.startsWith('"') ? JSON.parse(label) : label;
        if (!/^[a-zA-Z_$][\w$]*$/.test(key ?? "") || Object.hasOwn(fields, key)) {
          throw new Error("Invalid tree key");
        }
        expect(":");
        fields[key] = value(depth + 1);
        if (tokens[cursor] === ",") cursor += 1;
      }
      expect("}");
      return fields;
    }

    if (token === "[") {
      const items = [];
      while (tokens[cursor] !== "]") {
        if (tokens[cursor + 1] === ":") {
          expect(String(items.length));
          expect(":");
        }
        items.push(value(depth + 1));
        if (tokens[cursor] === ",") cursor += 1;
      }
      expect("]");
      return items;
    }

    throw new Error("Invalid tree value");
  }

  const result = value(0);
  return cursor === tokens.length ? result : null;
}

function readEnvelope(texts, id) {
  for (const text of [texts].flat()) {
    const candidates = [
      ...Array.from(text.matchAll(/\x60\x60\x60[^\S\r\n]*[a-z]*[^\S\r\n]*\r?\n([\s\S]*?)\x60\x60\x60/gi), (match) => match[1]),
      text,
    ];
    for (const candidate of candidates) {
      if (id && !candidate.includes(id)) continue;
      const first = candidate.indexOf("{");
      const last = candidate.lastIndexOf("}");
      if (first < 0 || last < first) continue;
      const object = candidate.slice(first, last + 1);
      let payload;
      try {
        payload = JSON.parse(object);
      } catch {
        // Gemini's Tree view omits quotes on keys and adds array row indices.
        try {
          payload = readTree(object);
        } catch {
          continue;
        }
      }
      if (typeof payload?.id === "string" && payload.end === payload.id && (!id || payload.id === id)) return payload;
    }
  }
  return null;
}

export function replyId(text) {
  return readEnvelope(text)?.id;
}

function locateEdit(original, edit) {
  const exact = original.indexOf(edit.before);
  if (exact !== -1) {
    return original.indexOf(edit.before, exact + 1) === -1
      ? { start: exact, before: edit.before, after: edit.after }
      : null;
  }

  // A model can add a space beside punctuation that was absent in the source.
  const before = edit.before.trim();
  const start = original.indexOf(before);
  return start !== -1 && original.indexOf(before, start + 1) === -1
    ? { start, before, after: edit.after.trim() }
    : null;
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
      if (proposals.has(edit.id) || !anchors.has(edit.id) || anchors.get(edit.id).trim() !== edit.before.trim()) {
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
        const after = proposal.before === edit.before ? proposal.after
          : edit.before.slice(0, edit.before.length - edit.before.trimStart().length)
            + proposal.after.trim() + edit.before.slice(edit.before.trimEnd().length);
        return { ...edit, after, reason: proposal.reason, comment: "", decision: after === edit.before ? "keep" : "pending" };
      }),
    };
  }

  const edits = [];
  let omitted = 0;
  for (const edit of payload.edits) {
    validateFields(edit);
    if (edit.before === edit.after) continue;
    const anchor = locateEdit(paragraph.original, edit);
    if (!anchor) {
      omitted += 1;
      continue;
    }
    if (anchor.before === anchor.after) continue;
    edits.push({
      id: crypto.randomUUID(), ...anchor,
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
