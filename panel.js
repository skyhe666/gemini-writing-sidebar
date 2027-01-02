import { MODES, buildPrompt } from "./skills.js";
import { MAX_PARAGRAPH_LENGTH, documentText, draftText, emptyDraft, readReview, splitDraft } from "./review.js";

const $ = (selector) => document.querySelector(selector);
const STORAGE_PREFIX = "paragraph-polish:";
const GEMINI_ORIGIN = "https://gemini.google.com";
const replies = new Map();
const messages = new Map();
const openComments = new Set();
const inputBuffers = new Map();

const stored = await chrome.storage.local.get([
  STORAGE_PREFIX + "mode", STORAGE_PREFIX + "proposal", STORAGE_PREFIX + "paper",
]);
const drafts = Object.fromEntries(Object.keys(MODES).map((key) => [
  key, stored[STORAGE_PREFIX + key] ?? emptyDraft(),
]));
let mode = Object.hasOwn(MODES, stored[STORAGE_PREFIX + "mode"]) ? stored[STORAGE_PREFIX + "mode"] : "paper";
let view = "review";
let sourceOpen = !drafts[mode].paragraphs.length;
let working = false;
let polling = false;
let reviewAction = null;

const activeDraft = () => drafts[mode];
const activeParagraph = () => activeDraft().paragraphs[activeDraft().index];

function status(text, level = "", key = mode) {
  messages.set(key, { text, level });
  if (key === mode) renderStatus();
}

function save(key = mode) {
  return chrome.storage.local.set({ [STORAGE_PREFIX + key]: drafts[key] }).catch(() => {
    status("Chrome 本地保存失败。请先复制当前稿，避免丢失。", "error", key);
  });
}

function renderStatus() {
  const output = $("#status");
  const message = messages.get(mode);
  output.textContent = message?.text ?? "";
  output.dataset.level = message?.level ?? "";
  output.hidden = !message?.text;
}

function element(name, content, className = "") {
  const node = document.createElement(name);
  node.textContent = content;
  node.className = className;
  return node;
}

function renderExcerpt(container, original, edit, replacement) {
  const left = original.slice(Math.max(0, edit.start - 14), edit.start);
  const end = edit.start + edit.before.length;
  const right = original.slice(end, end + 14);
  const prefix = (edit.start > left.length ? "…" : "") + left;
  const suffix = right + (end + right.length < original.length ? "…" : "");
  container.replaceChildren(
    element("span", prefix, "nearby"),
    element("mark", replacement || "〔删除〕"),
    element("span", suffix, "nearby"),
  );
}

function renderChanges(paragraph, locked) {
  const list = $("#review");
  list.replaceChildren();
  const original = element("section", "", "box original");
  original.append(element("h2", "本段原文"), element("p", paragraph.original, "prose"));
  list.append(original);

  for (const edit of paragraph.edits ?? []) {
    const card = $("#edit-card").content.firstElementChild.cloneNode(true);
    card.dataset.decision = edit.decision;
    card.querySelector("h2").textContent = edit.reason || "修改措辞";
    card.querySelector(".pill").textContent = { pending: "待审阅", accept: "已采纳", keep: "已保留" }[edit.decision];
    renderExcerpt(card.querySelector(".before"), paragraph.original, edit, edit.before);
    renderExcerpt(card.querySelector(".after"), paragraph.original, edit, edit.after);

    const accept = card.querySelector(".accept");
    const keep = card.querySelector(".keep");
    const undo = card.querySelector(".undo");
    const toggle = card.querySelector(".comment-toggle");
    const comment = card.querySelector(".comment");
    const textarea = comment.querySelector("textarea");
    textarea.value = edit.comment;
    const setCommentOpen = (open) => {
      toggle.setAttribute("aria-expanded", String(open));
      comment.hidden = !open;
      if (open) openComments.add(edit.id);
      else openComments.delete(edit.id);
    };
    const decide = (decision) => {
      edit.decision = decision;
      void save();
      render();
      const next = document.querySelector(`[data-edit-id="${edit.id}"]`);
      next?.querySelector(decision === "pending" ? ".accept" : ".undo").focus();
    };

    card.dataset.editId = edit.id;
    accept.disabled = keep.disabled = undo.disabled = textarea.disabled = locked;
    accept.hidden = keep.hidden = edit.decision !== "pending";
    undo.hidden = edit.decision === "pending";
    toggle.hidden = edit.decision === "accept";
    setCommentOpen(!toggle.hidden && (Boolean(edit.comment) || openComments.has(edit.id)));
    accept.addEventListener("click", () => decide("accept"));
    keep.addEventListener("click", () => decide("keep"));
    undo.addEventListener("click", () => decide("pending"));
    toggle.addEventListener("click", () => {
      const open = comment.hidden;
      setCommentOpen(open);
      if (open) textarea.focus();
    });
    textarea.addEventListener("input", () => {
      edit.comment = textarea.value;
      toggle.textContent = edit.comment.trim() ? "有批注" : "批注";
      void save();
      renderFooter();
    });
    if (edit.comment.trim()) toggle.textContent = "有批注";
    list.append(card);
  }

  const notes = paragraph.notes;
  if (notes.length) {
    const section = element("section", "", "box notes");
    const items = element("ul", "");
    for (const note of notes) items.append(element("li", note));
    section.append(element("h2", "需要核对"), items);
    list.append(section);
  } else if (paragraph.edits?.length === 0) {
    list.append(element("p", "Gemini 未建议改动。", "box hint"));
  }
}

function commentTargets(paragraph) {
  return (paragraph?.edits ?? []).filter((edit) => edit.decision !== "accept" && edit.comment.trim());
}

function renderFooter() {
  const draft = activeDraft();
  const paragraph = activeParagraph();
  const manual = $("#manual");
  const pending = draft.pending;
  if (pending?.id !== manual.dataset.request) {
    manual.dataset.request = pending?.id ?? "";
    manual.open = Boolean(pending?.manual);
    $("#raw-reply").value = "";
  }
  manual.hidden = !pending || view === "figure";
  $("#review-actions").hidden = !paragraph || view === "figure";
  const send = $("#send-review");
  const count = commentTargets(paragraph).length;
  send.textContent = pending ? "等待 Gemini" : count ? `按批注重改（${count} 处）`
    : paragraph?.edits === null ? "发送到 Gemini" : "重新审阅";
  if (pending?.manual) send.textContent = "等待导入回复";
  const hasDecisions = paragraph?.edits?.some((edit) => edit.decision !== "pending" || edit.comment.trim());
  reviewAction = !count && hasDecisions ? "保留现有审阅记录。继续完善时，请为需重改的建议加批注。" : "";
  send.disabled = working || Boolean(pending) || Boolean(reviewAction) || !paragraph;
  send.title = reviewAction;
  $("#copy-draft").disabled = !paragraph;
  $("#read-page-reply").disabled = $("#copy-prompt").disabled
    = $("#import-reply").disabled = $("#stop-tracking").disabled = working;
  $("#send-figure").disabled = working || Object.values(drafts).some((item) => item.pending);
  renderStatus();
}

function render() {
  const draft = activeDraft();
  const paragraph = activeParagraph();
  const edits = paragraph?.edits ?? [];
  const figure = view === "figure";
  const locked = working || Boolean(draft.pending);
  for (const button of document.querySelectorAll("[data-mode]")) {
    button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
  }
  for (const button of document.querySelectorAll("[data-view]")) {
    button.setAttribute("aria-pressed", String(button.dataset.view === view));
  }
  $("[data-view='figure']").hidden = mode !== "proposal";
  $("#figure-form").hidden = !figure;
  $("#use-paragraph").disabled = !paragraph;
  $("#open-source").hidden = figure || !paragraph;
  $("#open-source").disabled = locked;
  $("#open-source").setAttribute("aria-expanded", String(sourceOpen));
  $("#open-source").textContent = sourceOpen ? "收起原文" : "编辑原文";
  $("#source-form").hidden = !sourceOpen || figure;
  $("#source-text").disabled = $("#split").disabled = $("#read-selection").disabled = locked;
  $("#split").textContent = paragraph ? "更新段落" : "开始按段审阅";
  $("#skill").textContent = MODES[mode].skill;
  $("#skill").href = MODES[mode].source;
  $("#review-count").textContent = !figure && edits.length
    ? `已采纳 ${edits.filter((edit) => edit.decision === "accept").length}/${edits.length}` : "";
  $("#workspace").hidden = !paragraph || figure;
  $("#draft-view").hidden = view !== "draft";
  $("#review").hidden = view !== "review";
  if (paragraph && !figure) {
    const select = $("#paragraph-index");
    select.replaceChildren(...draft.paragraphs.map((item, index) => {
      const option = element("option", `第 ${index + 1} / ${draft.paragraphs.length} 段`);
      option.value = index;
      option.selected = draft.index === index;
      return option;
    }));
    select.disabled = locked;
    $("#previous").disabled = locked || draft.index === 0;
    $("#next").disabled = locked || draft.index === draft.paragraphs.length - 1;
    $("#context").disabled = locked;
    $("#context").placeholder = MODES[mode].context;
    $("#current-draft").textContent = draftText(paragraph);
    if (view === "review") renderChanges(paragraph, locked);
  }
  renderFooter();
}

function loadInputs() {
  const draft = activeDraft();
  $("#source-text").value = inputBuffers.get(mode) ?? draft.source;
  $("#context").value = draft.context;
  $("#context-field").open = Boolean(draft.context);
}

function changeParagraph(index) {
  activeDraft().index = index;
  void save();
  render();
  $("#scroll").scrollTop = 0;
}

async function activeGeminiTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url?.startsWith(GEMINI_ORIGIN + "/")) {
    throw new Error("请在当前 Chrome 窗口打开 gemini.google.com 的对话。");
  }
  return tab.id;
}

async function bridge(tabId, type, data = {}) {
  const message = { type: "polish:" + type, ...data };
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (error) {
    if (!/Receiving end does not exist|Could not establish connection/i.test(error.message)) throw error;
    // A Gemini tab that was opened before the extension was loaded has no content script yet.
    await chrome.scripting.executeScript({ target: { tabId }, files: ["gemini.js"] });
    return chrome.tabs.sendMessage(tabId, message);
  }
}

async function sendToGemini(tabId, prompt) {
  const result = await bridge(tabId, "send", { prompt });
  if (!result?.ok) throw new Error(result?.error ?? "Gemini 网页没有确认提交，请检查对话输入框。");
}

async function pageReply(tabId, id) {
  const result = await bridge(tabId, "reply", { id });
  return result?.texts ?? (result?.text ? [result.text] : []);
}

function markForManualImport(key, message, level = "") {
  const request = drafts[key].pending;
  request.manual = true;
  void save(key);
  status(message, level, key);
  if (key === mode) {
    renderFooter();
    $("#manual").open = true;
  }
}

async function copy(text, success) {
  try {
    await navigator.clipboard.writeText(text);
    status(success);
  } catch {
    status("无法写入剪贴板。请将焦点切回侧栏后再试。", "error");
  }
}

function finishReview(key, text) {
  const draft = drafts[key];
  const request = draft.pending;
  const paragraph = draft.paragraphs.find((item) => item.id === request?.paragraphId);
  if (!paragraph) return false;
  const result = readReview(text, request, paragraph);
  if (!result) return false;
  for (const target of request.targets) openComments.delete(target.id);
  Object.assign(paragraph, result);
  draft.pending = null;
  replies.delete(key);
  void save(key);
  status(request.targets.length
    ? `已重改 ${request.targets.length} 处批注。`
    : result.edits.length ? `已收到 ${result.edits.length} 条可审阅的改动。`
      : "已收到审阅结果。", "", key);
  if (mode === key) {
    if (view !== "figure") view = "review";
    render();
  }
  return true;
}

async function pollReplies() {
  if (working || polling) return;
  polling = true;
  try {
    for (const [key, draft] of Object.entries(drafts)) {
      const pending = draft.pending;
      if (!pending?.tabId) continue;
      try {
        const texts = await pageReply(pending.tabId, pending.id);
        if (draft.pending !== pending) continue;
        if (texts.length) {
          const signature = JSON.stringify(texts);
          if (signature !== replies.get(key)) {
            replies.set(key, signature);
            if (finishReview(key, texts)) continue;
          }
        }
        if (pending.manual) continue;
        const hasEnd = texts.some((text) => [...text.matchAll(/\bend"?\s*:\s*"/g)]
          .some((match) => text.startsWith(pending.id, match.index + match[0].length)));
        if (hasEnd) {
          markForManualImport(key, "已找到本次回复，但还未读出改动。可在网页切到「代码」，再点「读取当前网页回复」。");
        } else if (Date.now() - pending.started > 120000) {
          markForManualImport(key, "仍在等待 Gemini。可检查网页进度，或手动导入回复。");
        }
      } catch (error) {
        if (draft.pending !== pending || pending.manual) continue;
        markForManualImport(key, error.message.includes("改动") || error.message.includes("批注") || error.message.includes("格式")
          ? error.message : "暂时无法自动读取回复。请打开原 Gemini 对话，再点「读取当前网页回复」。", "error");
      }
    }
  } finally {
    polling = false;
  }
}

async function startReview() {
  const draft = activeDraft();
  const paragraph = activeParagraph();
  const key = mode;
  if (!paragraph || draft.pending || working || reviewAction) return;
  if (paragraph.original.length > MAX_PARAGRAPH_LENGTH) {
    status("这段超过 8000 字符。请在原文中插入空行，拆成更短的段落。", "error");
    return;
  }
  const targets = commentTargets(paragraph).map(({ id, before, after, comment }) => ({ id, before, after, comment }));
  const request = {
    id: crypto.randomUUID(), mode: key, paragraphId: paragraph.id, targets,
    original: paragraph.original, currentDraft: draftText(paragraph), context: draft.context,
    started: Date.now(), tabId: null, manual: false,
  };
  working = true;
  draft.pending = request;
  render();

  try {
    request.tabId = await activeGeminiTab();
    await save(key);
    await sendToGemini(request.tabId, buildPrompt(request));
    status("指令已提交，正在等待 Gemini 回复。", "", key);
  } catch (error) {
    request.manual = true;
    status(error.message, "error", key);
    if (mode === key) $("#manual").open = true;
  } finally {
    working = false;
    void save(key);
    render();
  }
}

const FIGURES = {
  route: ["技术路线图", "沿主要研究路径组织阶段，标明每阶段的输入、方法和输出及真实的验证关系。"],
  framework: ["项目框架图", "把项目目标放在上层，按实际任务划分模块，标明模块之间真实的依赖或支撑关系。"],
  workflow: ["实施流程图", "按已有执行顺序组织任务，只有材料明确说明时才画分支和反馈环。"],
};

function figurePrompt() {
  const material = $("#figure-source").value.trim();
  if (!material) {
    status("请先填写绘图材料，或引用当前段落。", "error");
    return null;
  }
  const [label, structure] = FIGURES[$("#figure-type").value];
  const requirements = $("#figure-notes").value.trim();
  return [
    `请生成一张适用于中文项目申请书的${label}，直接输出生成的图片。`,
    structure,
    "使用白底和少量深色，保证标签清晰、箭头方向明确，整体适合嵌入 A4 申请书。中文标签简短，保留项目术语原样。",
    "只使用以下材料已有的事实，不添加数据、成果、机构、合作方或未经说明的验证环节。",
    ...(requirements ? ["排版与标注要求：" + requirements] : []),
    "绘图材料：" + material,
  ].join("\n");
}

for (const button of document.querySelectorAll("[data-mode]")) {
  button.addEventListener("click", () => {
    mode = button.dataset.mode;
    if (view === "figure" && mode !== "proposal") view = "review";
    sourceOpen = !activeDraft().paragraphs.length || inputBuffers.has(mode);
    void chrome.storage.local.set({ [STORAGE_PREFIX + "mode"]: mode }).catch(console.error);
    loadInputs();
    render();
    $("#scroll").scrollTop = 0;
  });
}
for (const button of document.querySelectorAll("[data-view]")) {
  button.addEventListener("click", () => {
    view = button.dataset.view;
    render();
    $("#scroll").scrollTop = 0;
  });
}
$("#open-source").addEventListener("click", () => { sourceOpen = !sourceOpen; render(); });
$("#source-text").addEventListener("input", (event) => inputBuffers.set(mode, event.target.value));
$("#source-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const draft = activeDraft();
  const source = $("#source-text").value;
  if (!source.trim()) return status("请先粘贴原文，或导入网页选中的文字。", "error");
  const result = splitDraft(draft, source);
  const retained = new Set(result.paragraphs.map((paragraph) => paragraph.id));
  const lost = draft.paragraphs.some((paragraph) => paragraph.edits !== null && !retained.has(paragraph.id));
  if (lost && !window.confirm("更新原文会移除已改写段落的审阅记录。继续更新吗？")) return;
  drafts[mode] = result;
  inputBuffers.delete(mode);
  sourceOpen = false;
  view = "review";
  void save();
  status("");
  render();
});

$("#read-selection").addEventListener("click", async () => {
  const key = mode;
  try {
    const { text } = await bridge(await activeGeminiTab(), "selection");
    if (!text) return status("请先在 Gemini 网页选中文字。", "error", key);
    if (text.length > 60000) return status("选中的文字超过 60000 字符，请缩小范围。", "error", key);
    inputBuffers.set(key, text);
    if (key === mode) $("#source-text").value = text;
    status("已导入选中文字。", "", key);
  } catch (error) {
    status(error.message, "error", key);
  }
});

$("#context").addEventListener("input", (event) => {
  activeDraft().context = event.target.value;
  void save();
});
$("#paragraph-index").addEventListener("change", (event) => changeParagraph(Number(event.target.value)));
$("#previous").addEventListener("click", () => changeParagraph(activeDraft().index - 1));
$("#next").addEventListener("click", () => changeParagraph(activeDraft().index + 1));
$("#copy-draft").addEventListener("click", () => void copy(draftText(activeParagraph()), "已复制当前段。"));
$("#copy-document").addEventListener("click", () => void copy(documentText(activeDraft()), "已复制全文。"));
$("#send-review").addEventListener("click", () => void startReview());
$("#copy-prompt").addEventListener("click", () => void copy(buildPrompt(activeDraft().pending), "已复制。请粘贴到 Gemini，发送后导入回复。"));
$("#read-page-reply").addEventListener("click", async () => {
  const key = mode;
  const request = drafts[key].pending;
  if (!request || working) return;
  working = true;
  renderFooter();
  try {
    const tabId = await activeGeminiTab();
    const texts = await pageReply(tabId, request.id);
    if (drafts[key].pending !== request) return;
    request.tabId = tabId;
    if (!finishReview(key, texts)) {
      markForManualImport(key, "未读到本次请求的完整回复。请打开原对话，或切到「代码」后复制回复导入。");
    }
  } catch (error) {
    status(error.message, "error", key);
  } finally {
    working = false;
    render();
  }
});
$("#stop-tracking").addEventListener("click", () => {
  activeDraft().pending = null;
  replies.delete(mode);
  void save();
  status("已放弃接收本次回复。");
  render();
});
$("#import-reply").addEventListener("click", () => {
  try {
    if (!finishReview(mode, $("#raw-reply").value)) {
      status("未找到本次请求的完整 JSON。请复制整段 Gemini 回复后重试。", "error");
    }
  } catch (error) {
    status(error.message, "error");
  }
});
$("#use-paragraph").addEventListener("click", () => {
  const text = draftText(activeParagraph());
  if (text.length > MAX_PARAGRAPH_LENGTH) return status("本段太长，请在绘图材料里输入摘要。", "error");
  $("#figure-source").value = text;
  $("#figure-source").focus();
});
$("#copy-figure").addEventListener("click", () => {
  const prompt = figurePrompt();
  if (prompt) void copy(prompt, "已复制绘图指令。可在 Gemini 的「图片」入口粘贴生成。");
});
$("#figure-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (working || Object.values(drafts).some((draft) => draft.pending)) return;
  const prompt = figurePrompt();
  if (!prompt) return;
  working = true;
  renderFooter();
  try {
    await sendToGemini(await activeGeminiTab(), prompt);
    status("绘图指令已提交。请在当前 Gemini 对话查看生成结果。", "", "proposal");
  } catch (error) {
    status(error.message + " 可复制绘图指令，打开 Gemini 的「图片」入口后粘贴。", "error", "proposal");
  } finally {
    working = false;
    renderFooter();
  }
});

loadInputs();
render();
void pollReplies();
setInterval(() => void pollReplies(), 1250);
