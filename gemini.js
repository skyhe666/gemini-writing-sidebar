(() => {
  if (globalThis.paragraphPolishBridge) return;
  globalThis.paragraphPolishBridge = true;

  const EDITORS = [
    "rich-textarea .ql-editor[contenteditable='true']",
    "rich-textarea [contenteditable='true']",
    "[contenteditable='true'][role='textbox']",
    "textarea[aria-label]",
  ];
  const SEND = [
    "button.send-button", "button[data-testid='send-button']",
    "button[aria-label='Send message']", "button[aria-label='Send prompt']",
    "button[aria-label='发送消息']", "button[aria-label='发送提示']", "button[aria-label='发送']",
  ].join(",");
  const STOP = [
    "button.stop-button", "button[data-testid='stop-button']", "button[data-test-id='stop-button']",
    "button[aria-label^='Stop response']", "button[aria-label^='Stop generating']",
    "button[aria-label^='停止回答']", "button[aria-label^='停止生成']", "button[aria-label^='停止回复']",
  ].join(",");
  const RESPONSE = "model-response, [data-test-id='model-response'], [data-testid='model-response'], message-content";
  const REPLY_BLOCK = "pre code, code, pre, code-block, json-viewer, [class*='json-tree'], .markdown";
  const SELECTION_LIMIT = 60000;
  const MAX_REPLY = 100000;
  const openedCodeViews = new Set();
  let selection = "";
  let selectionPath = "";

  document.addEventListener("selectionchange", () => {
    const current = document.getSelection();
    const text = current?.toString().trim();
    const element = current?.anchorNode?.parentElement;
    if (text && element && !element.closest("[contenteditable='true'], textarea, input")) {
      selection = text;
      selectionPath = location.pathname;
    }
  });

  const visible = (element) => element.getClientRects().length > 0;
  function editorText(editor) {
    if (editor instanceof HTMLTextAreaElement) return editor.value;
    const lines = [...editor.childNodes];
    if (editor.matches(".ql-editor") && lines.length && lines.every((line) => line.nodeName === "P")) {
      return lines.map((line) => line.innerText.replace(/\n$/, "")).join("\n");
    }
    return editor.innerText;
  }
  const normalized = (text) => text.replace(/[\u200b\ufeff]/g, "").replace(/\r\n/g, "\n").trim();
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function sendPrompt(prompt) {
    if ([...document.querySelectorAll(STOP)].some(visible)) {
      return { busy: true, error: "Gemini 仍在处理上一条消息，稍后可重试。" };
    }
    const editor = EDITORS.map((selector) => [...document.querySelectorAll(selector)].find(visible)).find(Boolean);
    if (!editor) throw new Error("找不到 Gemini 输入框。打开一个可输入的 Gemini 对话后重试。");
    const oldText = normalized(editorText(editor));
    if (oldText && oldText !== normalized(prompt)) {
      throw new Error("Gemini 输入框已有草稿。请先处理网页里的草稿，或复制本次指令手动发送。");
    }

    if (!oldText) {
      editor.focus();
      if (editor instanceof HTMLTextAreaElement) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, prompt);
        editor.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      } else {
        document.execCommand("insertText", false, prompt);
      }
    }

    for (let attempt = 0; attempt < 12; attempt += 1) {
      if (attempt) await wait(125);
      const composer = editor.closest("input-container, .input-area-container, .input-area-fieldset, form");
      const buttons = [...(composer ?? document).querySelectorAll(SEND)];
      const send = buttons.find((button) => visible(button) && !button.disabled
        && button.getAttribute("aria-disabled") !== "true");
      if (!editor.isConnected || normalized(editorText(editor)) !== normalized(prompt)) {
        throw new Error("输入框内容与本次指令不一致。请检查网页输入框，或复制指令手动发送。");
      }
      if (send) {
        send.click();
        // Gemini can ignore a click while its composer is still updating or an account dialog is open.
        for (let check = 0; check < 20; check += 1) {
          await wait(100);
          if (!editor.isConnected || !normalized(editorText(editor))) return { ok: true };
        }
        throw new Error("指令已填入 Gemini，网页尚未确认发送。请检查登录状态，或点击网页里的发送按钮。");
      }
    }
    throw new Error("Gemini 的发送按钮暂不可用。可在网页里发送已填入的指令，或复制指令。");
  }

  function openReplyCode(response, id) {
    for (const tree of response.querySelectorAll("[role='treegrid']")) {
      const text = tree.textContent;
      const first = text.indexOf(id);
      if (!visible(tree) || first < 0 || text.indexOf(id, first + id.length) < 0) continue;

      for (let container = tree.parentElement; container; container = container.parentElement) {
        const buttons = [...container.querySelectorAll("button, [role='button']")].filter(visible);
        const named = (pattern) => buttons.filter((button) => [
          button.getAttribute("aria-label"), button.innerText?.trim(),
        ].some((label) => pattern.test(label ?? "")));
        const code = named(/^(Code|代码|程式碼)$/i);
        if (code.length === 1 && named(/^Tree$/i).length === 1 && !code[0].disabled) {
          openedCodeViews.add(id);
          code[0].click();
          return true;
        }
        if (container === response) break;
      }
    }
    return false;
  }

  function findReplyTexts(id) {
    const texts = new Set();
    function collect(element) {
      const shadow = element.shadowRoot;
      for (const text of [element.textContent, element.innerText, shadow?.textContent]) {
        if (text?.includes(id)) texts.add(text.slice(0, MAX_REPLY));
      }
    }

    const responses = [...document.querySelectorAll(RESPONSE)].reverse();
    for (const response of responses) {
      if (texts.size >= 8) break;
      // The interactive Tree grid can omit closing delimiters. Its Code view
      // exposes the underlying JSON without copying through the clipboard.
      if (!openedCodeViews.has(id) && openReplyCode(response, id)) return [];
      for (const candidate of response.querySelectorAll(REPLY_BLOCK)) {
        if (texts.size >= 8) break;
        collect(candidate);
      }
      collect(response);
    }
    return [...texts];
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message.type === "polish:selection") {
      const current = document.getSelection()?.toString().trim();
      const text = current || (selectionPath === location.pathname ? selection : "");
      respond({ text: text.slice(0, SELECTION_LIMIT + 1) });
    }
    if (message.type === "polish:reply") respond({ texts: findReplyTexts(message.id) });
    if (message.type === "polish:send") {
      sendPrompt(message.prompt).then(respond, (error) => respond({ error: error.message }));
      return true;
    }
  });
})();
