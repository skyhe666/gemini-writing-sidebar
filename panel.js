import { MODES, buildPrompt } from "./skills.js";
import { MAX_PARAGRAPH_LENGTH, documentText, draftText, readReview, replyId, restoreDraft, splitDraft } from "./review.js";

const $ = (selector) => document.querySelector(selector);
const STORAGE_PREFIX = "paragraph-polish:";
const GEMINI_ORIGIN = "https://gemini.google.com";
const REPLY_TIMEOUT = 90000;
const replies = new Map();
const messages = new Map();
const openComments = new Set();
const inputBuffers = new Map();

const stored = await chrome.storage.local.get([
  STORAGE_PREFIX + "mode", STORAGE_PREFIX + "proposal", STORAGE_PREFIX + "paper",
]);
const drafts = Object.fromEntries(Object.keys(MODES).map((key) => [
  key, restoreDraft(stored[STORAGE_PREFIX + key]),
]));
let mode = Object.hasOwn(MODES, stored[STORAGE_PREFIX + "mode"]) ? stored[STORAGE_PREFIX + "mode"] : "paper";
let view = "review";
let sourceOpen = !drafts[mode].paragraphs.length;
let reading = false;
let dispatching = false;
let figureSending = false;
let nextRecoveryPoll = 0;
let lastTextInput = 0;

const activeDraft = () => drafts[mode];
const activeParagraph = () => activeDraft().paragraphs[activeDraft().index];
const inProgress = (request) => ["queued", "sending", "waiting"].includes(request?.phase);

function jobs() {
  return Object.entries(drafts).flatMap(([key, draft]) => draft.paragraphs
    .filter((paragraph) => paragraph.request)
    .map((paragraph) => ({ key, paragraph, request: paragraph.request })));
}

function isCurrent({ key, paragraph, request }) {
  return drafts[key].paragraphs.some((item) => item.id === paragraph.id && item.request === request);
}

function status(text, level = "", key = mode) {
  messages.set(key, { text, level });
  if (key === mode) renderStatus();
}

function save(key = mode) {
  return chrome.storage.local.set({ [STORAGE_PREFIX + key]: drafts[key] }).then(() => true, () => {
    status("Chrome 本地保存失败。请先复制当前稿，避免丢失。", "error", key);
    return false;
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

function renderChanges(paragraph) {
  const list = $("#review");
  list.replaceChildren();
  const original = element("section", "", "box original");
  original.append(element("h2", "本段原文"), element("p", paragraph.original, "prose"));
  list.append(original);

  for (const edit of paragraph.edits ?? []) {
    const locked = inProgress(paragraph.request) && paragraph.request.targets.some((target) => target.id === edit.id);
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

const REQUEST_TITLES = {
  queued: "排队中",
  sending: "正在发送",
  waiting: "等待 Gemini",
  attention: "这段需要处理",
  paused: "这段已暂停",
};
const REQUEST_DETAILS = {
  queued: "Gemini 可用后会发送。你可以继续查看和编辑其他段落。",
  sending: "正在把这段送到 Gemini。其他段落可以照常使用。",
  waiting: "回复会自动回到这段。你可以先看下一段。",
  attention: "可以重新发送这段，也可以接回已有回复。",
  paused: "可以接回已有回复，或发起一次新请求。",
};

function hasDecisions(paragraph) {
  return paragraph?.edits?.some((edit) => edit.decision !== "pending" || edit.comment.trim());
}

function renderProgress() {
  const draft = activeDraft();
  const paragraphs = draft.paragraphs;
  const overview = $("#review-overview");
  const active = paragraphs.filter((paragraph) => inProgress(paragraph.request)).length;
  const attention = paragraphs.filter((paragraph) => paragraph.request?.phase === "attention").length;
  const ready = paragraphs.filter((paragraph) => paragraph.edits?.some((edit) => edit.decision === "pending")).length;
  overview.textContent = [
    ready && `${ready} 段待审阅`,
    active && `${active} 段处理中`,
    attention && `${attention} 段待恢复`,
  ].filter(Boolean).join(" · ");
  overview.hidden = !overview.textContent;
  for (const [index, option] of [...$("#paragraph-index").options].entries()) {
    const paragraph = paragraphs[index];
    if (!paragraph) continue;
    const label = REQUEST_TITLES[paragraph.request?.phase]
      ?? (paragraph.edits?.some((edit) => edit.decision === "pending") ? "待审阅"
        : paragraph.edits?.length ? "已审阅"
          : paragraph.notes.length ? "有核对提示" : paragraph.edits ? "已审阅" : "");
    option.textContent = `第 ${index + 1} / ${paragraphs.length} 段` + (label ? ` · ${label}` : "");
  }
}

function renderFooter() {
  const paragraph = activeParagraph();
  const request = paragraph?.request;
  const requestCard = $("#request-card");
  const manual = $("#manual");
  if ((request?.id ?? "") !== manual.dataset.request) {
    manual.dataset.request = request?.id ?? "";
    manual.open = false;
    $("#raw-reply").value = "";
  }
  requestCard.hidden = !request || view === "figure";
  requestCard.dataset.phase = request?.phase ?? "";
  manual.hidden = request?.phase === "queued" || request?.phase === "sending";
  $("#request-title").textContent = REQUEST_TITLES[request?.phase] ?? "";
  $("#request-detail").textContent = request?.detail || REQUEST_DETAILS[request?.phase] || "";
  $("#stop-tracking").hidden = !inProgress(request);
  $("#stop-tracking").textContent = request?.phase === "queued" ? "移出队列" : "暂停接收";
  $("#review-actions").hidden = !paragraph || view === "figure";

  const send = $("#send-review");
  const count = commentTargets(paragraph).length;
  send.textContent = inProgress(request) ? REQUEST_TITLES[request.phase]
    : count ? `按批注重改（${count} 处）`
      : request ? "重新发送这段"
        : paragraph?.edits === null ? "润色本段" : "重新审阅";
  const canReview = count > 0 || !hasDecisions(paragraph);
  send.disabled = !paragraph || inProgress(request) || !canReview;
  send.title = canReview ? "" : "可以给需要继续修改的建议加批注。";
  $("#copy-draft").disabled = !paragraph;
  $("#send-figure").disabled = figureSending;
  renderProgress();
  renderStatus();
}

function render() {
  const draft = activeDraft();
  const paragraph = activeParagraph();
  const edits = paragraph?.edits ?? [];
  const figure = view === "figure";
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
  $("#open-source").setAttribute("aria-expanded", String(sourceOpen));
  $("#open-source").textContent = sourceOpen ? "收起原文" : "编辑原文";
  $("#source-form").hidden = !sourceOpen || figure;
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
    $("#previous").disabled = draft.index === 0;
    $("#next").disabled = draft.index === draft.paragraphs.length - 1;
    $("#context").placeholder = MODES[mode].context;
    $("#current-draft").textContent = draftText(paragraph);
    if (view === "review") renderChanges(paragraph);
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
  messages.delete(mode);
  void save();
  render();
  $("#scroll").scrollTop = 0;
}

async function currentGeminiTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url?.startsWith(GEMINI_ORIGIN + "/")) {
    throw new Error("请在当前 Chrome 窗口打开 gemini.google.com 的对话。");
  }
  return tab;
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
  const result = await withTimeout(bridge(tabId, "send", { prompt }), 12000);
  if (!result?.ok) throw new Error(result?.error ?? "Gemini 网页没有确认提交，请检查对话输入框。");
}

async function pageReply(tabId, id) {
  const result = await withTimeout(bridge(tabId, "reply", { id }), 8000);
  return result?.texts ?? (result?.text ? [result.text] : []);
}

async function withTimeout(operation, milliseconds) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Gemini 网页暂时没有响应。")), milliseconds);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function updateJob(entry, phase, detail = "") {
  if (!isCurrent(entry)) return;
  const wasInProgress = inProgress(entry.request);
  Object.assign(entry.request, { phase, detail });
  const saved = save(entry.key);
  if (mode === entry.key) {
    if (wasInProgress !== inProgress(entry.request) && entry.request.targets.length
        && activeParagraph()?.id === entry.paragraph.id && view === "review") {
      renderChanges(activeParagraph());
    }
    renderFooter();
  }
  return saved;
}

async function copy(text, success) {
  try {
    await navigator.clipboard.writeText(text);
    status(success);
  } catch {
    status("无法写入剪贴板。请将焦点切回侧栏后再试。", "error");
  }
}

function finishReview(entry, texts) {
  if (!isCurrent(entry)) return false;
  const { key, request } = entry;
  const paragraph = drafts[key].paragraphs.find((item) => item.id === entry.paragraph.id);
  const result = readReview(texts, request, paragraph);
  if (!result) return false;
  if (!request.targets.length && hasDecisions(paragraph)) {
    throw new Error("等待期间这段已有新的审阅决定，现有改动已保留。");
  }
  // If a recovered reply is late, keep decisions and comments made after it was sent.
  const previous = new Map((paragraph.edits ?? []).map((edit) => [edit.id, edit]));
  for (const target of request.targets) {
    const edit = previous.get(target.id);
    if (edit && target.decision !== undefined && (edit.comment !== target.comment || edit.decision !== target.decision)) {
      result.edits = result.edits.map((item) => item.id === edit.id ? edit : item);
    } else {
      openComments.delete(target.id);
    }
  }

  Object.assign(paragraph, result, { lastReplyId: request.id });
  delete paragraph.request;
  replies.delete(request.id);
  void save(key);
  if (mode === key) {
    if (activeParagraph()?.id === paragraph.id) {
      status(request.targets.length ? "本段批注已重改。"
        : result.edits.length ? `本段有 ${result.edits.length} 条改动可审阅。` : "本段审阅已完成。");
      if (view === "review") renderChanges(paragraph);
      if (view === "draft") $("#current-draft").textContent = draftText(paragraph);
    }
    renderFooter();
  }
  return true;
}

async function receiveReply(entry) {
  const { request } = entry;
  try {
    const texts = await pageReply(request.tabId, request.id);
    if (!isCurrent(entry) || request.phase === "paused") return;
    const signature = JSON.stringify(texts);
    if (texts.length && signature !== replies.get(request.id)) {
      replies.set(request.id, signature);
      if (finishReview(entry, texts)) return;
    }
    if (request.phase === "attention") return;
    const hasEnd = texts.some((text) => [...text.matchAll(/\bend"?\s*:\s*"/g)]
      .some((match) => text.startsWith(request.id, match.index + match[0].length)));
    if (hasEnd) {
      updateJob(entry, "attention", "找到了这段的回复，但还没读出改动。可重新发送，或打开回复恢复选项。");
    } else if (Date.now() - request.started > REPLY_TIMEOUT) {
      updateJob(entry, "attention", "这段暂未收到回复。可继续其他段落，也可以重新发送。");
    }
  } catch (error) {
    if (!isCurrent(entry) || request.phase === "paused" || request.phase === "attention") return;
    const knownIssue = /改动|批注|审阅|格式/.test(error.message);
    updateJob(entry, "attention", knownIssue ? error.message
      : "暂时读不到原 Gemini 对话。打开原对话后，可以从回复恢复选项接回。");
  }
}

async function pollReplies() {
  if (reading) return;
  reading = true;
  try {
    const now = Date.now();
    const pollRecovery = now >= nextRecoveryPoll;
    if (pollRecovery) nextRecoveryPoll = now + 10000;
    const entries = jobs().filter(({ request }) => request.tabId
      && (request.phase === "waiting" || (pollRecovery && request.phase === "attention" && now - request.started < 600000)));
    await Promise.allSettled(entries.map(receiveReply));
  } finally {
    reading = false;
  }
}

function conversationURL(url) {
  return url?.split("#")[0];
}

async function dispatchQueued() {
  if (dispatching || figureSending || Date.now() - lastTextInput < 1500) return;
  const entries = jobs();
  const busyTabs = new Set(entries.filter(({ request }) => request.phase === "waiting"
    || request.phase === "sending").map(({ request }) => request.tabId));
  const entry = entries.filter(({ request }) => request.phase === "queued" && request.tabId
    && !busyTabs.has(request.tabId) && (request.nextAttempt ?? 0) <= Date.now())
    .sort((a, b) => a.request.started - b.request.started)[0];
  if (!entry) return;

  dispatching = true;
  const { request } = entry;
  try {
    const tab = await withTimeout(chrome.tabs.get(request.tabId), 5000);
    if (!isCurrent(entry) || request.phase !== "queued") return;
    if (conversationURL(tab.url) !== request.conversation) {
      updateJob(entry, "attention", "原 Gemini 对话已切换。可在当前对话重新发送这段。");
      return;
    }
    if (!await updateJob(entry, "sending")) throw new Error("这段的请求无法保存，请重试。");
    if (!isCurrent(entry) || request.phase !== "sending") return;
    const result = await withTimeout(bridge(request.tabId, "send", { prompt: buildPrompt(request) }), 12000);
    if (!isCurrent(entry) || request.phase !== "sending") return;
    if (result?.busy && Date.now() - request.started < 180000) {
      request.nextAttempt = Date.now() + 3000;
      updateJob(entry, "queued", "Gemini 还在处理上一条消息。空闲后会自动发送这段。");
      return;
    }
    if (!result?.ok) throw new Error(result?.error || "Gemini 未确认发送。请检查网页输入框后重试。");
    request.started = Date.now();
    updateJob(entry, "waiting");
  } catch (error) {
    if (isCurrent(entry) && inProgress(request)) updateJob(entry, "attention", error.message);
  } finally {
    dispatching = false;
  }
}

async function startReview() {
  const paragraph = activeParagraph();
  const key = mode;
  if (!paragraph || inProgress(paragraph.request)) return;
  const targets = commentTargets(paragraph).map(({ id, before, after, comment, decision }) =>
    ({ id, before, after, comment, decision }));
  if (!targets.length && hasDecisions(paragraph)) return;
  if (paragraph.original.length > MAX_PARAGRAPH_LENGTH) {
    status("这段超过 8000 字符。请在原文中插入空行，拆成更短的段落。", "error");
    return;
  }

  replies.delete(paragraph.request?.id);
  const request = {
    id: crypto.randomUUID(), mode: key, paragraphId: paragraph.id, targets,
    original: paragraph.original, currentDraft: draftText(paragraph), context: activeDraft().context,
    started: Date.now(), tabId: null, phase: "queued",
  };
  paragraph.request = request;
  const entry = { key, paragraph, request };
  status("");
  updateJob(entry, "queued");
  if (targets.length && view === "review") renderChanges(paragraph);
  try {
    const tab = await currentGeminiTab();
    if (!isCurrent(entry) || request.phase !== "queued") return;
    request.tabId = tab.id;
    request.conversation = conversationURL(tab.url);
    void save(key);
    void dispatchQueued();
  } catch (error) {
    if (request.phase === "queued") updateJob(entry, "attention", error.message);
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
document.addEventListener("input", (event) => {
  if (event.target instanceof HTMLTextAreaElement) lastTextInput = Date.now();
});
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
    const { text } = await bridge((await currentGeminiTab()).id, "selection");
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
function currentJob() {
  const paragraph = activeParagraph();
  return paragraph?.request ? { key: mode, paragraph, request: paragraph.request } : null;
}

$("#copy-prompt").addEventListener("click", () => {
  const job = currentJob();
  if (job) void copy(buildPrompt(job.request), "已复制这段的润色指令。");
});

$("#read-page-reply").addEventListener("click", async () => {
  const entry = currentJob();
  if (!entry) return;
  $("#read-page-reply").disabled = true;
  try {
    const tab = await currentGeminiTab();
    let texts = await pageReply(tab.id, entry.request.id);
    if (!isCurrent(entry)) return;
    // The first read can switch Gemini's Tree view to Code.
    if (!texts.length) texts = await pageReply(tab.id, entry.request.id);
    if (finishReview(entry, texts)) return;
    const phase = entry.request.phase === "paused" ? "paused" : "attention";
    entry.request.tabId = tab.id;
    updateJob(entry, phase, "当前对话还没有这段的完整回复。可以返回原对话，也可以重新发送这段。");
  } catch (error) {
    if (mode === entry.key && activeParagraph()?.id === entry.paragraph.id) status(error.message, "error");
  } finally {
    $("#read-page-reply").disabled = false;
  }
});

$("#stop-tracking").addEventListener("click", () => {
  const entry = currentJob();
  if (!entry) return;
  updateJob(entry, "paused", entry.request.phase === "queued"
    ? "已移出队列。这段可以随时重新发送。"
    : "侧栏已暂停接收。已有回复仍可从原对话恢复。");
  void dispatchQueued();
});

$("#import-reply").addEventListener("click", () => {
  const current = currentJob();
  if (!current) return;
  try {
    const text = $("#raw-reply").value;
    if (finishReview(current, text)) return;
    const id = replyId(text);
    if (!id) {
      status("这份回复还不完整。可以继续其他段落，或复制完整回复后再导入。", "error");
      return;
    }

    const other = jobs().find(({ request }) => request.id === id
      && request.phase !== "queued" && request.phase !== "sending");
    if (other && finishReview(other, text)) {
      const number = drafts[other.key].paragraphs.findIndex((item) => item.id === other.paragraph.id) + 1;
      status(`这条回复已放回${MODES[other.key].label}的第 ${number} 段。你可以继续当前段。`);
      return;
    }
    const number = activeDraft().paragraphs.findIndex((paragraph) => paragraph.lastReplyId === id) + 1;
    status(number ? `这是第 ${number} 段已接收的回复。当前段仍可重新发送。`
      : `这条回复不属于第 ${activeDraft().index + 1} 段的本次请求。可重新发送当前段。`);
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
  if (figureSending) return;
  if (dispatching) return status("Gemini 正在接收一段文字，发送完成后可继续绘图。");
  const prompt = figurePrompt();
  if (!prompt) return;
  figureSending = true;
  renderFooter();
  try {
    await sendToGemini((await currentGeminiTab()).id, prompt);
    status("绘图指令已提交。请在当前 Gemini 对话查看生成结果。", "", "proposal");
  } catch (error) {
    status(error.message + " 可复制绘图指令，打开 Gemini 的「图片」入口后粘贴。", "error", "proposal");
  } finally {
    figureSending = false;
    renderFooter();
  }
});

loadInputs();
render();
function updateRequests() {
  void pollReplies();
  void dispatchQueued();
}
updateRequests();
setInterval(updateRequests, 1250);
