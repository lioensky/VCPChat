const api = window.utilityAPI || window.electronAPI;

document.addEventListener("DOMContentLoaded", async () => {
  // --- DOM Element References ---
  const noteList = document.getElementById("noteList");
  const newMdBtn = document.getElementById("newMdBtn");
  const newTxtBtn = document.getElementById("newTxtBtn");
  const newFolderBtn = document.getElementById("newFolderBtn");
  const saveNoteBtn = document.getElementById("saveNoteBtn");
  const noteAutoSaveToggle = document.getElementById("noteAutoSaveToggle");
  const diskConflictPanel = document.getElementById("noteDiskConflict");
  const diskConflictMessage = document.getElementById("noteDiskConflictMessage");
  const diskVersionPreview = document.getElementById("noteDiskVersion");
  const reloadDiskNoteBtn = document.getElementById("reloadDiskNoteBtn");
  const deleteNoteBtn = document.getElementById("deleteNoteBtn");
  const noteTitleInput = document.getElementById("noteTitle");
  const noteContentInput = document.getElementById("noteContent");
  const searchInput = document.getElementById("searchInput");
  const previewContentDiv = document.getElementById("previewContent");
  const editorBubble = document.querySelector(".editor-bubble");
  const previewBubble = document.querySelector(".preview-bubble");
  const customContextMenu = document.getElementById("customContextMenu");
  const resizer = document.getElementById("resizer");
  const sidebar = document.querySelector(".sidebar");
  const noteBody = document.querySelector(".note-body");
  const editorContainer = document.querySelector(".editor-container");
  const previewContainer = document.querySelector(".preview-container");
  const editorPreviewResizer = document.getElementById("editorPreviewResizer");
  const confirmationModal = document.getElementById("confirmationModal");
  const modalTitle = document.getElementById("modalTitle");
  const modalMessage = document.getElementById("modalMessage");
  const modalConfirmBtn = document.getElementById("modalConfirmBtn");
  const modalCancelBtn = document.getElementById("modalCancelBtn");
  const editorFindBar = document.getElementById("editorFindBar");
  const editorFindInput = document.getElementById("editorFindInput");
  const editorFindStatus = document.getElementById("editorFindStatus");
  const editorFindPrev = document.getElementById("editorFindPrev");
  const editorFindNext = document.getElementById("editorFindNext");
  const editorFindClose = document.getElementById("editorFindClose");
  const editorContextMenu = document.getElementById("editorContextMenu");
  const editorContextUndo = document.getElementById("editor-context-undo");
  const editorContextCut = document.getElementById("editor-context-cut");
  const editorContextCopy = document.getElementById("editor-context-copy");
  const editorContextPaste = document.getElementById("editor-context-paste");
  const editorContextSelectAll = document.getElementById(
    "editor-context-select-all"
  );
  const helpBtn = document.getElementById("helpBtn");
  const noteScopeFilter = document.getElementById("noteScopeFilter");
  const noteTagFilter = document.getElementById("noteTagFilter");
  const noteSortSelect = document.getElementById("noteSortSelect");
  const noteTemplateSelect = document.getElementById("noteTemplateSelect");
  const insertImageBtn = document.getElementById("insertImageBtn");
  const imageFileInput = document.getElementById("imageFileInput");
  const viewModeButtons = Array.from(
    document.querySelectorAll("[data-view-mode]")
  );
  const markdownToolbarButtons = Array.from(
    document.querySelectorAll("[data-markdown-action]")
  );

  // --- Custom Title Bar Elements ---
  const previewToggleBtn = document.getElementById("preview-toggle-btn");
  const minimizeNotesBtn = document.getElementById("minimize-notes-btn");
  const maximizeNotesBtn = document.getElementById("maximize-notes-btn");
  const closeNotesBtn = document.getElementById("close-notes-btn");

  // --- State Management ---
  let localNoteTree = []; // Stores the local note hierarchy
  let networkNoteTree = []; // Stores the network note hierarchy as an array of trees
  let activeNoteId = null; // ID of the note currently being edited
  let editorBase = null;
  let diskConflict = false;
  let treeLoadSequence = 0;
  let savingNote = false;
  let reconcileAfterSave = false;
  let saveRequested = null;
  let activeItemId = null; // ID of the last clicked item (note or folder)
  let selectedItems = new Set(); // Stores IDs of all selected items for multi-select
  let deleteTimer = null;
  let currentUsername = "defaultUser";
  let expandedFolders = new Set(); // Stores IDs of EXPANDED folders to persist state
  let wasSelectionListenerActive = false; // To store the state of the selection listener before dragging
  // --- Drag & Drop State ---
  let dragState = {
    sourceIds: null,
    lastDragOverElement: null,
    lastDragOverVisualElement: null,
    dropAction: null, // Can be 'before', 'after', 'inside'
    rafId: null,
    autoScrollFrameId: null,
    pendingDragOverEvent: null,
    lastPointer: null,
  };

  // --- SVG Icons ---
  const FOLDER_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="item-icon"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"></path></svg>`;
  const CLOUD_FOLDER_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="item-icon"><path d="M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"></path></svg>`;
  const NOTE_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="item-icon"><path d="M14 2H6c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6zM6 20V4h7v5h5v11H6z"></path></svg>`;
  const TOGGLE_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="folder-toggle"><path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z"></path></svg>`;

  // --- Preview Panel Toggle ---
  function updatePreviewToggleState(isPreviewCollapsed) {
    document.body.classList.toggle("preview-collapsed", isPreviewCollapsed);
    previewToggleBtn.classList.toggle("is-collapsed", isPreviewCollapsed);
    previewToggleBtn.title = isPreviewCollapsed ? "打开预览区" : "关闭预览区";
    previewToggleBtn.setAttribute(
      "aria-label",
      isPreviewCollapsed ? "打开预览区" : "关闭预览区"
    );
    previewToggleBtn.setAttribute("aria-pressed", String(isPreviewCollapsed));
    localStorage.setItem("notesPreviewCollapsed", String(isPreviewCollapsed));

    if (window.pretextBridge && window.pretextBridge.isReady()) {
      requestAnimationFrame(() =>
        window.pretextBridge.recalculateAll(window.innerWidth)
      );
    }
  }

  function togglePreviewPanel() {
    updatePreviewToggleState(
      !document.body.classList.contains("preview-collapsed")
    );
  }

  function setViewMode(mode) {
    const normalizedMode = ["editor", "split", "preview"].includes(mode)
      ? mode
      : "split";
    document.body.dataset.noteViewMode = normalizedMode;
    localStorage.setItem("notesViewMode", normalizedMode);

    viewModeButtons.forEach((button) => {
      const isActive = button.dataset.viewMode === normalizedMode;
      button.classList.toggle("is-active", isActive);
      button.setAttribute("aria-pressed", String(isActive));
    });

    if (normalizedMode === "split") {
      updatePreviewToggleState(false);
    }

    requestAnimationFrame(() => {
      if (window.pretextBridge?.isReady()) {
        window.pretextBridge.recalculateAll(window.innerWidth);
      }
    });
  }

  // --- Debounce & Utility Functions ---
  const debounce = (func, delay) => {
    let timeout;
    return (...args) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => func.apply(this, args), delay);
    };
  };

  const throttle = (func, limit) => {
    let lastFunc;
    let lastRan;
    return function () {
      const context = this;
      const args = arguments;
      if (!lastRan) {
        func.apply(context, args);
        lastRan = Date.now();
      } else {
        clearTimeout(lastFunc);
        lastFunc = setTimeout(function () {
          if (Date.now() - lastRan >= limit) {
            func.apply(context, args);
            lastRan = Date.now();
          }
        }, limit - (Date.now() - lastRan));
      }
    };
  };

  function showButtonFeedback(
    button,
    originalText,
    feedbackText,
    isSuccess = true,
    duration = 2000
  ) {
    const feedbackClass = isSuccess ? "button-success" : "button-error";
    button.textContent = feedbackText;
    button.classList.add(feedbackClass);
    button.disabled = true;
    setTimeout(() => {
      button.textContent = originalText;
      button.classList.remove(feedbackClass);
      button.disabled = false;
      button.blur();
    }, duration);
  }

  // --- Confirmation Modal Logic ---
  function showConfirmationModal(title, message) {
    return new Promise((resolve) => {
      modalTitle.textContent = title;
      modalMessage.innerHTML = message; // Use innerHTML for simple formatting
      confirmationModal.style.display = "flex";

      const confirmHandler = () => {
        cleanup();
        resolve(true);
      };

      const cancelHandler = () => {
        cleanup();
        resolve(false);
      };

      const cleanup = () => {
        modalConfirmBtn.removeEventListener("click", confirmHandler);
        modalCancelBtn.removeEventListener("click", cancelHandler);
        confirmationModal.style.display = "none";
      };

      modalConfirmBtn.addEventListener("click", confirmHandler);
      modalCancelBtn.addEventListener("click", cancelHandler);
    });
  }

  // --- Loading & Notification Helpers ---
  function showLoadingOverlay(message) {
    let overlay = document.getElementById("loading-overlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "loading-overlay";
      // Using CSS text for simplicity; ideally this would be a class
      overlay.style.cssText =
        "position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.6); display:flex; justify-content:center; align-items:center; z-index:10000; color:white; flex-direction:column;";
      const p = document.createElement("p");
      overlay.appendChild(p);
      document.body.appendChild(overlay);
    }
    overlay.querySelector("p").textContent = message;
    overlay.style.display = "flex";
  }

  function hideLoadingOverlay() {
    const overlay = document.getElementById("loading-overlay");
    if (overlay) overlay.style.display = "none";
  }

  function createModal(title, message, id, { isError = false } = {}) {
    return new Promise((resolve) => {
      const existingModal = document.getElementById(id);
      if (existingModal) existingModal.remove();

      const modal = document.createElement("div");
      modal.id = id;
      modal.className = "modal-overlay";
      modal.setAttribute("role", "dialog");
      modal.setAttribute("aria-modal", "true");
      modal.innerHTML = `
        <div class="modal-content">
          <h3 class="modal-title"></h3>
          <p class="modal-message"></p>
          <div class="modal-actions">
            <button class="modal-ok-btn button" type="button">好</button>
          </div>
        </div>
      `;

      const titleElement = modal.querySelector(".modal-title");
      const messageElement = modal.querySelector(".modal-message");
      const okButton = modal.querySelector(".modal-ok-btn");
      titleElement.textContent = String(title || "");
      if (isError) {
        messageElement.textContent = String(message || "");
        messageElement.style.color = "var(--danger-color, #f44336)";
      } else {
        // 信息窗内容由本模块提供，允许帮助文本中的基础格式。
        messageElement.innerHTML = message;
      }

      const closeHandler = () => {
        document.removeEventListener("keydown", keydownHandler);
        modal.remove();
        resolve();
      };
      const keydownHandler = (event) => {
        if (event.key === "Escape") closeHandler();
      };

      okButton.addEventListener("click", closeHandler);
      modal.addEventListener("click", (event) => {
        if (event.target === modal) closeHandler();
      });
      document.addEventListener("keydown", keydownHandler);
      document.body.appendChild(modal);
      okButton.focus();
    });
  }

  async function showInfoModal(title, message) {
    await createModal(title, message, "info-modal");
  }

  async function showErrorModal(title, message) {
    await createModal(title, message, "error-modal", { isError: true });
  }

  // --- Theme Management ---
  let currentMermaidTheme = null;
  function applyTheme(theme) {
    const currentTheme = theme || "dark"; // Fallback to dark if theme is null/undefined
    const highlightThemeStyle = document.getElementById(
      "highlight-theme-style"
    );

    document.body.classList.toggle("light-theme", currentTheme === "light");

    if (highlightThemeStyle) {
      highlightThemeStyle.href =
        currentTheme === "light"
          ? "../vendor/atom-one-light.min.css"
          : "../vendor/atom-one-dark.min.css";
    }

    // Pele 图表颜色由 CSS 变量控制，随笔记主题实时自适应，无需重新初始化引擎。
    currentMermaidTheme = currentTheme;
  }

  // --- Markdown & Preview Rendering ---
  // --- Start: Ported Pre-processing functions ---
  function deIndentHtml(text) {
    if (typeof text !== "string") return text;
    const lines = text.split("\n");
    let inFence = false;
    return lines
      .map((line) => {
        if (line.trim().startsWith("```")) {
          inFence = !inFence;
          return line;
        }
        if (!inFence && line.trim().startsWith("<")) {
          return line.trimStart();
        }
        return line;
      })
      .join("\n");
  }

  function addParserBreakerBetweenDivAndCode(text) {
    if (typeof text !== "string") return text;
    const regex =
      /(<\/div>)\s*(```(?=[\s\S]*?(?:<<<\[TOOL_REQUEST\]>>>|<<<DailyNoteStart>>>)))/g;
    return text.replace(regex, "$1\n\n<!-- -->\n\n$2");
  }

  function ensureSpecialBlockFenced(text, startTag, endTag) {
    if (typeof text !== "string" || !text.includes(startTag)) return text;
    const regex = new RegExp(
      `(\`\`\`[\\s\\S]*?${startTag}[\\s\\S]*?${endTag}[\\s\\S]*?\`\`\`)|(${startTag}[\\s\\S]*?${endTag})`,
      "g"
    );
    return text.replace(regex, (match, fencedBlock, unfencedBlock) => {
      if (fencedBlock) return fencedBlock;
      if (unfencedBlock) return `\n\`\`\`\n${unfencedBlock}\n\`\`\`\n`;
      return match;
    });
  }

  function ensureHtmlFenced(text) {
    if (typeof text !== "string") return text;
    const doctypeTag = "<!DOCTYPE html>";
    if (!text.toLowerCase().includes(doctypeTag.toLowerCase())) return text;
    let result = "";
    let lastIndex = 0;
    while (true) {
      const startIndex = text
        .toLowerCase()
        .indexOf(doctypeTag.toLowerCase(), lastIndex);
      const textSegment = text.substring(
        lastIndex,
        startIndex === -1 ? text.length : startIndex
      );
      result += textSegment;
      if (startIndex === -1) break;
      const endIndex = text
        .toLowerCase()
        .indexOf("</html>", startIndex + doctypeTag.length);
      if (endIndex === -1) {
        result += text.substring(startIndex);
        break;
      }
      const block = text.substring(startIndex, endIndex + "</html>".length);
      const fencesInResult = (result.match(/```/g) || []).length;
      if (fencesInResult % 2 === 0) {
        result += `\n\`\`\`html\n${block}\n\`\`\`\n`;
      } else {
        result += block;
      }
      lastIndex = endIndex + "</html>".length;
    }
    return result;
  }

  function extractLatexDisplayBlocks(text) {
    if (typeof text !== "string") return { markdown: text, blocks: [] };

    const lines = text.split("\n");
    const output = [];
    const blocks = [];
    let inFence = false;
    let fenceMarker = null;
    let mathLines = null;
    let escapedTransport = false;

    for (const line of lines) {
      const trimmed = line.trim();
      const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);

      if (!mathLines && fenceMatch) {
        const marker = fenceMatch[1][0];
        if (!inFence) {
          inFence = true;
          fenceMarker = marker;
        } else if (marker === fenceMarker) {
          inFence = false;
          fenceMarker = null;
        }
        output.push(line);
        continue;
      }

      // Accept both normal LaTeX delimiters (\[...\]) and text that arrived
      // with JSON-style doubled slashes (\\[...\\]).
      if (!inFence && !mathLines && /^(?:\\|\\\\)\[$/.test(trimmed)) {
        mathLines = [];
        escapedTransport = trimmed.startsWith("\\\\");
        continue;
      }

      if (mathLines) {
        if (/^(?:\\|\\\\)\]$/.test(trimmed)) {
          let expression = mathLines.join("\n");
          if (escapedTransport) expression = expression.replace(/\\\\/g, "\\");

          const id = blocks.length;
          blocks.push(expression);
          output.push("");
          output.push(
            `<div class="vcp-math-placeholder" data-vcp-math-id="${id}"></div>`
          );
          output.push("");
          mathLines = null;
          escapedTransport = false;
        } else {
          mathLines.push(line);
        }
        continue;
      }

      output.push(line);
    }

    // Preserve unmatched opening delimiters as source text instead of losing content.
    if (mathLines) {
      output.push(escapedTransport ? "\\\\[" : "\\[");
      output.push(...mathLines);
    }

    return { markdown: output.join("\n"), blocks };
  }

  function renderExtractedLatexBlocks(container, blocks) {
    if (!window.katex || typeof window.katex.render !== "function") return;

    container
      .querySelectorAll(".vcp-math-placeholder[data-vcp-math-id]")
      .forEach((node) => {
        const id = Number(node.dataset.vcpMathId);
        const expression = blocks[id];
        if (typeof expression !== "string") return;

        try {
          window.katex.render(expression, node, {
            displayMode: true,
            throwOnError: false,
          });
          node.classList.add("vcp-math-display");
        } catch (error) {
          console.warn("[Notes] KaTeX display render error:", error);
          node.textContent = `\\[\n${expression}\n\\]`;
        }
      });
  }

  function preprocessFullContent(text) {
    if (typeof text !== "string") return text;

    const htmlBlockMap = new Map();
    let placeholderId = 0;

    // Step 1: Find and protect ```html blocks.
    let processed = text.replace(/```html([\s\S]*?)```/g, (match) => {
      const placeholder = `__VCP_HTML_BLOCK_PLACEHOLDER_${placeholderId}__`;
      htmlBlockMap.set(placeholder, match);
      placeholderId++;
      return placeholder;
    });

    // Step 2: Run existing pre-processing on the text with placeholders.
    processed = deIndentHtml(processed);
    processed = addParserBreakerBetweenDivAndCode(processed);
    processed = ensureSpecialBlockFenced(
      processed,
      "<<<[TOOL_REQUEST]>>>",
      "<<<[END_TOOL_REQUEST]>>>"
    );
    processed = ensureSpecialBlockFenced(
      processed,
      "<<<DailyNoteStart>>>",
      "<<<DailyNoteEnd>>>"
    );
    processed = ensureHtmlFenced(processed);
    // Do not split fenced code info strings such as ```mermaid / ```js.
    // Splitting them into "```\nmermaid" makes marked lose the language hint.
    processed = processed.replace(/~(?![\s~])/g, "~ ");
    processed = processed.replace(/^(\s*)(```.*)/gm, "$2");
    processed = processed.replace(
      /(<img[^>]+>)\s*(```)/g,
      "$1\n\n<!-- VCP-Renderer-Separator -->\n\n$2"
    );

    // Step 3: Restore the protected ```html blocks.
    if (htmlBlockMap.size > 0) {
      for (const [placeholder, block] of htmlBlockMap.entries()) {
        processed = processed.replace(placeholder, () => block);
      }
    }

    return processed;
  }
  // --- End: Ported functions ---

  function renderMarkdown(markdown) {
    if (!window.marked || !window.hljs) {
      previewContentDiv.textContent = markdown;
      return;
    }

    // Protect \[...\] display math before marked consumes Markdown escapes.
    const extractedMath = extractLatexDisplayBlocks(markdown);

    // Use the full pre-processing pipeline
    const processedMarkdown = preprocessFullContent(extractedMath.markdown);

    // Sanitize local image paths (this part is specific to notes.js)
    const sanitizedMarkdown = processedMarkdown.replace(
      /!\[(.*?)\]\(file:\/\/([^)]+)\)/g,
      (match, alt, url) => {
        const correctedUrl = url.replace(/\\/g, "/");
        return `![${alt}](file://${correctedUrl})`;
      }
    );

    const rawHtml = marked.parse(sanitizedMarkdown);

    // --- Style Extraction & Sanitization ---
    // Extract <style> blocks to prevent DOMPurify from stripping their content.
    const styleRegex = /<style\b[^>]*>[\s\S]*?<\/style>/gi;
    const styleBlocks = rawHtml.match(styleRegex) || [];
    const htmlWithoutStyles = rawHtml.replace(styleRegex, "");

    // Sanitize the rest of the HTML.
    const cleanHtmlBody = DOMPurify.sanitize(htmlWithoutStyles, {
      // We don't need to allow 'style' tags here anymore as they are handled separately.
      ADD_TAGS: ["img", "div"],
      ADD_ATTR: ["style", "class", "data-vcp-math-id"], // Keep semantic classes and math placeholders.
      ALLOW_UNKNOWN_PROTOCOLS: true,
      FORCE_BODY: true,
    });

    // Re-combine the sanitized body with the original, un-sanitized style blocks.
    previewContentDiv.innerHTML = styleBlocks.join("\n") + cleanHtmlBody;

    // Render protected \[...\] blocks directly, bypassing marked's escape handling.
    renderExtractedLatexBlocks(previewContentDiv, extractedMath.blocks);

    // --- Extract Mermaid blocks BEFORE hljs runs (hljs would inject spans and break parsing) ---
    const mermaidNodes = collectMermaidNodes(previewContentDiv);

    // Post-rendering enhancements
    if (window.renderMathInElement) {
      renderMathInElement(previewContentDiv, {
        delimiters: [
          { left: "$", right: "$", display: true },
          { left: "\\[", right: "\\]", display: true },
          { left: "\\(", right: "\\)", display: false },
          { left: "$", right: "$", display: false },
        ],
        ignoredClasses: ["mermaid"],
        throwOnError: false,
      });
    }
    previewContentDiv
      .querySelectorAll("pre code")
      .forEach(hljs.highlightElement);
    addCopyButtonsToCodeBlocks();
    makeImagesClickable();

    // Render mermaid diagrams (async). Capture the current note id so a quick switch
    // between notes won't paint stale diagrams into the new note.
    if (mermaidNodes.length > 0) {
      const renderTokenId = activeNoteId;
      renderMermaidNodes(mermaidNodes, renderTokenId);
    }

    // --- Pretext Integration ---
    // 为笔记预览生成 Pretext 高度缓存 (使用当前预览容器宽度)
    if (
      window.pretextBridge &&
      window.pretextBridge.isReady() &&
      activeNoteId
    ) {
      const previewWidth = previewContentDiv.offsetWidth || 500;
      window.pretextBridge.estimateHeight(
        "note-" + activeNoteId,
        markdown,
        "note",
        previewWidth
      );
    }
  }

  // --- Mermaid helpers ---
  function escapeHtmlForMermaid(text) {
    if (typeof text !== "string") return "";
    return text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  // Mermaid diagram-type keyword patterns. If a fenced block starts with one of these
  // (and has no other obvious language), we treat it as mermaid even when the language
  // tag is missing or marked didn't attach a `language-*` class.
  const MERMAID_CONTENT_PATTERN =
    /^\s*(?:graph|flowchart|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie|gitGraph|mindmap|timeline|requirementDiagram|quadrantChart|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment|xychart-beta|sankey-beta|block-beta)\b/;
  const MERMAID_LANGUAGES = new Set(["mermaid", "graph", "flowchart"]);

  // Find code blocks rendered by marked and replace mermaid ones with a <div class="mermaid">
  // node that mermaid.run() can take over. Works for both:
  //   <pre><code class="language-mermaid">...</code></pre>
  //   <pre><code>graph TD ...</code></pre>   (no language tag, detected by content)
  function collectMermaidNodes(container) {
    const nodes = Array.from(container.querySelectorAll(".mermaid"));
    nodes.push(...extractMermaidBlocks(container));
    return [...new Set(nodes)];
  }

  function extractMermaidBlocks(container) {
    const nodes = [];
    const codeBlocks = container.querySelectorAll("pre code");
    codeBlocks.forEach((codeBlock) => {
      // textContent decodes HTML entities so '&gt;' becomes '>', which mermaid needs.
      const code = (codeBlock.textContent || "").trim();
      if (!code) return;

      // Look at language hints in a few common forms.
      const langClass = Array.from(codeBlock.classList).find(
        (c) => c.startsWith("language-") || c.startsWith("lang-")
      );
      const language = langClass
        ? langClass.replace(/^(?:language-|lang-)/, "").toLowerCase()
        : "";

      const matchByLanguage = MERMAID_LANGUAGES.has(language);
      // Only fall back to content sniffing when there's NO language tag, to avoid
      // hijacking unrelated code blocks (e.g. a "graph" variable in a JS snippet).
      const matchByContent = !language && MERMAID_CONTENT_PATTERN.test(code);

      if (!matchByLanguage && !matchByContent) return;

      const preElement = codeBlock.parentElement;
      if (!preElement || !preElement.parentNode) return;

      const mermaidContainer = document.createElement("div");
      mermaidContainer.className = "mermaid";
      mermaidContainer.textContent = code;
      preElement.parentNode.replaceChild(mermaidContainer, preElement);
      nodes.push(mermaidContainer);
    });
    return nodes;
  }

  function renderMermaidNodes(nodes, renderTokenId) {
    if (!nodes || nodes.length === 0) return;
    nodes.forEach((el) => {
      if (!el.isConnected || renderTokenId !== activeNoteId) return;
      const code = (el.textContent || "").trim();
      el.classList.add("pele-diagram");
      try {
        if (!window.pele || typeof window.pele.render !== "function") {
          throw new Error("本地 Pele 渲染依赖未加载。");
        }
        if (code.length > 100000) {
          throw new Error("图表源码超过 100,000 字符限制。");
        }
        const { svg } = window.pele.render(code);
        el.innerHTML = svg;
      } catch (error) {
        console.error("[Notes] Pele diagram render error:", error);
        el.classList.add("mermaid-error");
        el.innerHTML = `<div class="mermaid-error">Pele 图表渲染失败: ${escapeHtmlForMermaid(
          error.message || String(error)
        )}</div><pre>${escapeHtmlForMermaid(code)}</pre>`;
      }
    });
  }

  function addCopyButtonsToCodeBlocks() {
    previewContentDiv.querySelectorAll("pre code.hljs").forEach((block) => {
      const preElement = block.parentElement;
      if (preElement.querySelector(".copy-button")) return;
      preElement.style.position = "relative";
      const copyButton = document.createElement("button");
      copyButton.innerHTML = `<svg viewBox="0 0 24 24"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>`;
      copyButton.className = "copy-button";
      copyButton.title = "复制";
      copyButton.addEventListener("click", (e) => {
        e.stopPropagation();
        navigator.clipboard
          .writeText(block.innerText)
          .then(() => {
            copyButton.style.borderColor = "var(--success-color)";
            setTimeout(() => {
              copyButton.style.borderColor = "";
            }, 1500);
          })
          .catch((err) => console.error("无法复制:", err));
      });
      preElement.appendChild(copyButton);
    });
  }

  const NOTE_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)(?:[?#].*)?$/i;
  const NOTE_IMAGE_PATH_RE = /\/(?:images|image|comfyuigen|attachments)\//i;

  function isNoteImageUrl(rawUrl) {
    if (typeof rawUrl !== "string") return false;
    const trimmed = rawUrl.trim();
    if (!trimmed) return false;
    if (/^data:image\//i.test(trimmed)) return true;
    try {
      const parsed = new URL(trimmed, window.location.href);
      const fullPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
      return (
        NOTE_IMAGE_EXT_RE.test(parsed.pathname) ||
        NOTE_IMAGE_EXT_RE.test(fullPath) ||
        NOTE_IMAGE_PATH_RE.test(parsed.pathname)
      );
    } catch {
      return NOTE_IMAGE_EXT_RE.test(trimmed) || NOTE_IMAGE_PATH_RE.test(trimmed);
    }
  }

  function openNoteImageInViewer(targetSrc, preferredTitle = "") {
    if (!targetSrc) return;
    const seen = new Set();
    const gallery = [];
    previewContentDiv.querySelectorAll("img, a[href]").forEach((node) => {
      let src = "";
      let title = "";
      if (node.tagName === "IMG") {
        src = (node.getAttribute("src") || node.src || "").trim();
        title = (node.getAttribute("alt") || "").trim();
      } else if (node.tagName === "A") {
        const href = (node.getAttribute("href") || "").trim();
        if (isNoteImageUrl(href)) {
          src = node.href || href;
          const linkText = (node.textContent || "").trim();
          title = linkText && linkText !== href ? linkText : "";
        }
      }
      if (!src || seen.has(src)) return;
      seen.add(src);
      gallery.push({ src, title: title || "图片预览" });
    });

    let index = gallery.findIndex((item) => item.src === targetSrc);
    const title = preferredTitle || (index >= 0 ? gallery[index].title : "图片预览");
    if (index < 0) {
      gallery.push({ src: targetSrc, title });
      index = gallery.length - 1;
    }

    const detectedTheme = document.body.classList.contains("light-theme")
      ? "light"
      : "dark";

    if (api && api.openImageViewer) {
      api.openImageViewer({
        src: targetSrc,
        title,
        theme: detectedTheme,
        ...(gallery.length > 1 ? { gallery, index } : {}),
      });
    } else if (api && api.openImageInNewWindow) {
      api.openImageInNewWindow(targetSrc, title);
    } else {
      console.error("Image viewer API is not available.");
    }
  }

  function makeImagesClickable() {
    previewContentDiv.querySelectorAll("img").forEach((img) => {
      img.style.cursor = "zoom-in";
      img.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const imageUrl = img.src || img.getAttribute("src");
        const imageTitle = img.getAttribute("alt") || "图片预览";
        openNoteImageInViewer(imageUrl, imageTitle);
      });
    });

    previewContentDiv.querySelectorAll("a[href]").forEach((anchor) => {
      const rawHref = (anchor.getAttribute("href") || "").trim();
      if (!rawHref || rawHref.startsWith("#")) return;
      const resolvedHref = anchor.href || rawHref;

      if (isNoteImageUrl(rawHref) || isNoteImageUrl(resolvedHref)) {
        anchor.style.cursor = "zoom-in";
        anchor.title = anchor.title || "点击在独立图片视窗中查看";
        anchor.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const linkText = (anchor.textContent || "").trim();
          const title = linkText && linkText !== rawHref ? linkText : "画室图片预览";
          openNoteImageInViewer(resolvedHref, title);
        });
      } else if (/^(?:https?:|file:|magnet:)/i.test(rawHref)) {
        anchor.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (api && api.sendOpenExternalLink) {
            api.sendOpenExternalLink(resolvedHref);
          }
        });
      }
    });
  }

  // --- Core Data & File System Logic ---
  async function loadNoteTree() {
    const sequence = ++treeLoadSequence;
    try {
      const result = await api.readNotesTree();
      if (sequence !== treeLoadSequence) return;
      if (result.error) {
        console.error("加载笔记树失败:", result.error);
        return;
      }
      localNoteTree = result;
      renderTree();
      if (savingNote) {
        reconcileAfterSave = true;
        return;
      }
      const item = activeNoteId && findItemById(getCombinedTree(), activeNoteId);
      if (!editorBase || editorBase.id !== activeNoteId) {
        if (item) selectNote(item.id, item.path);
        else clearNoteEditor();
        return;
      }
      const sameRevision = item && item.revision === editorBase.revision
        && item.title === editorBase.title && item.content === editorBase.content;
      if (sameRevision && !diskConflict) return;
      if (diskConflict || editorIsDirty()) showDiskConflict(item || null);
      else if (item) selectNote(item.id, item.path, true);
      else clearNoteEditor();
    } catch (error) {
      console.error("加载笔记树时发生异常:", error);
    }
  }

  function editorIsDirty() {
    return editorBase && (editorBase.title !== noteTitleInput.value
      || editorBase.content !== noteContentInput.value);
  }

  function showDiskConflict(note) {
    cancelAutoSave();
    diskConflict = true;
    diskConflictMessage.textContent = note === undefined
      ? "磁盘版本已变化，正在读取；草稿已保留，自动保存已暂停。"
      : note
        ? "磁盘版本已更新；草稿已保留，自动保存已暂停。"
        : "磁盘上的笔记已移走或删除；草稿已保留，请先复制需要保留的文字。";
    diskVersionPreview.textContent = note ? `${note.title}\n\n${note.content}` : "";
    diskVersionPreview.parentElement.hidden = !note;
    reloadDiskNoteBtn.hidden = !note;
    diskConflictPanel.hidden = false;
  }

  function clearDiskConflict() {
    diskConflict = false;
    diskConflictPanel.hidden = true;
    diskVersionPreview.textContent = "";
    diskVersionPreview.parentElement.open = false;
  }

  reloadDiskNoteBtn.addEventListener("click", () => {
    const note = findItemById(getCombinedTree(), activeNoteId);
    if (diskConflict && note) selectNote(note.id, note.path, true);
  });

  function getCombinedTree() {
    return [...networkNoteTree, ...localNoteTree];
  }

  function getTagsForNote(note) {
    const tags = new Set();
    const lines = String(note.content || "").split(/\r?\n/);
    let activeFence = null;

    for (const line of lines) {
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
      if (fenceMatch) {
        const marker = fenceMatch[1][0];
        if (activeFence === marker) {
          activeFence = null;
        } else if (!activeFence) {
          activeFence = marker;
        }
        continue;
      }

      // 仅识别代码围栏外的完整标签行：
      // 标签：#学习
      // 标签：#学习 #项目
      if (activeFence) continue;
      const tagLine = line.match(
        /^\s*标签[：:]\s*(#[\p{L}\p{N}_-]+(?:\s*(?:[，,、]|\s)\s*#[\p{L}\p{N}_-]+)*)\s*$/u
      );
      if (!tagLine) continue;

      const tagPattern = /#([\p{L}\p{N}_-]+)/gu;
      let tagMatch;
      while ((tagMatch = tagPattern.exec(tagLine[1]))) {
        tags.add(tagMatch[1]);
      }
    }

    return [...tags].slice(0, 12);
  }

  function matchesNoteFilters(item, query) {
    if (item.type !== "note") return false;
    const tags = getTagsForNote(item);
    const normalizedQuery = query.trim().toLowerCase();
    const matchesQuery =
      !normalizedQuery ||
      [item.title, item.content, tags.join(" ")].some((value) =>
        String(value || "")
          .toLowerCase()
          .includes(normalizedQuery)
      );
    const matchesTag =
      !noteTagFilter.value || tags.includes(noteTagFilter.value);
    return matchesQuery && matchesTag;
  }

  function filterTree(tree, query) {
    const result = [];
    for (const item of tree) {
      if (item.type === "note") {
        if (matchesNoteFilters(item, query)) result.push(item);
      } else if (item.type === "folder") {
        const children = filterTree(item.children || [], query);
        if (children.length > 0 || (!query && !noteTagFilter.value)) {
          result.push({ ...item, children });
        }
      }
    }
    return result;
  }

  function sortTree(tree, sortMode) {
    if (sortMode === "custom") return tree;
    const sorted = tree.map((item) =>
      item.type === "folder"
        ? { ...item, children: sortTree(item.children || [], sortMode) }
        : item
    );

    return sorted.sort((a, b) => {
      if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
      if (sortMode === "title")
        return (a.name || a.title).localeCompare(b.name || b.title, "zh-CN");
      const timestampA = Number(a.timestamp || 0);
      const timestampB = Number(b.timestamp || 0);
      return sortMode === "created"
        ? timestampA - timestampB
        : timestampB - timestampA;
    });
  }

  function getAvailableTags() {
    const tags = new Set();
    const collect = (tree) =>
      tree.forEach((item) => {
        if (item.type === "note")
          getTagsForNote(item).forEach((tag) => tags.add(tag));
        if (item.type === "folder") collect(item.children || []);
      });
    collect(getCombinedTree());
    return [...tags].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }

  function refreshTagFilterOptions() {
    const selectedTag = noteTagFilter.value;
    const tags = getAvailableTags();
    noteTagFilter.replaceChildren(new Option("全部标签", ""));
    tags.forEach((tag) => noteTagFilter.add(new Option(`#${tag}`, tag)));
    noteTagFilter.value = tags.includes(selectedTag) ? selectedTag : "";
  }

  function findItemById(tree, id) {
    for (const item of tree) {
      if (item.id === id) return item;
      if (item.type === "folder" && item.children) {
        const found = findItemById(item.children, id);
        if (found) return found;
      }
    }
    return null;
  }

  function isCloudItem(id) {
    if (!networkNoteTree || networkNoteTree.length === 0) return false;
    // Check if the item exists within any of the network tree structures
    return findItemById(networkNoteTree, id) !== null;
  }

  async function getParentPath(itemId) {
    const item = findItemById(getCombinedTree(), itemId);
    if (!item || !item.path) return null;
    return await window.electronPath.dirname(item.path);
  }

  // --- DOM Rendering ---
  function renderTree() {
    noteList.innerHTML = "";
    refreshTagFilterOptions();

    const query = searchInput.value.toLowerCase();
    const sortMode = noteSortSelect.value;
    const scope = noteScopeFilter.value;
    const groups = [
      { key: "local", title: "本地笔记", tree: localNoteTree },
      { key: "network", title: "网络笔记", tree: networkNoteTree },
    ].filter((group) => scope === "all" || scope === group.key);

    const fragment = document.createDocumentFragment();
    groups.forEach((group) => {
      const filteredTree = sortTree(filterTree(group.tree, query), sortMode);
      const section = document.createElement("li");
      section.className = "note-source-group";
      section.dataset.source = group.key;

      const heading = document.createElement("div");
      heading.className = "note-source-heading";
      heading.textContent = group.title;
      section.appendChild(heading);

      if (filteredTree.length > 0) {
        const groupList = document.createElement("ul");
        groupList.className = "note-source-content";
        filteredTree.forEach((item) =>
          groupList.appendChild(createTreeElement(item))
        );
        section.appendChild(groupList);
      } else {
        const empty = document.createElement("p");
        empty.className = "note-source-empty";
        empty.textContent =
          query || noteTagFilter.value ? "没有符合条件的笔记" : "暂无笔记";
        section.appendChild(empty);
      }

      fragment.appendChild(section);
    });
    noteList.appendChild(fragment);
  }

  function createTreeElement(item) {
    const isFolder = item.type === "folder";
    const li = document.createElement("li");
    li.dataset.id = item.id;
    li.dataset.path = item.path;
    li.dataset.type = item.type;

    if (isFolder) {
      li.className = "folder-item";
      li.setAttribute("draggable", true); // Make the entire <li> draggable
      const isCollapsed = !expandedFolders.has(item.id);

      const folderHeader = document.createElement("div");
      folderHeader.className = "folder-header-row";
      // No longer draggable itself, the parent <li> is.
      let displayName = item.name || item.title;
      let icon = FOLDER_ICON; // Default icon

      // Specifically target the cloud 'dailynote' folder
      if (isCloudItem(item.id) && displayName.includes("dailynote")) {
        displayName = "VCP核心记忆库";
        icon = CLOUD_FOLDER_ICON;
        folderHeader.classList.add("dailynote-folder");
      }

      const nameSpan = `<span class="item-name">${displayName}</span>`;
      folderHeader.innerHTML = `${TOGGLE_ICON} ${icon} ${nameSpan}`;
      folderHeader
        .querySelector(".folder-toggle")
        .classList.toggle("collapsed", isCollapsed);

      // Apply selection/active styles to the header for visual consistency
      if (selectedItems.has(item.id)) folderHeader.classList.add("selected");
      if (activeItemId === item.id) folderHeader.classList.add("active");

      li.appendChild(folderHeader);

      const childrenUl = document.createElement("ul");
      childrenUl.className = "folder-content";
      childrenUl.classList.toggle("collapsed", isCollapsed);

      // PERFORMANCE: Do not build hidden subtree DOM for collapsed folders.
      // Large cloud folders can contain thousands of notes; keeping their hidden DOM around
      // makes dragover hit-testing and selector scans visibly stutter.
      if (item.children && !isCollapsed) {
        item.children.forEach((child) =>
          childrenUl.appendChild(createTreeElement(child))
        );
      }
      li.appendChild(childrenUl);

      // Event listeners are now handled by delegation on the parent noteList
    } else {
      li.className = "note-item";
      li.setAttribute("draggable", true); // Make note items draggable
      const nameSpan = `<span class="item-name">${item.title}</span>`;
      const tags = getTagsForNote(item);
      const tagSpans =
        tags.length > 0
          ? `<span class="note-tag-list">${tags
              .map((tag) => `<span class="note-tag">#${tag}</span>`)
              .join("")}</span>`
          : "";
      const timeSpan = `<span class="note-timestamp-display">${new Date(
        item.timestamp
      ).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })}</span>`;
      li.innerHTML = `${NOTE_ICON} <span class="note-item-details">${nameSpan}${tagSpans}</span> ${timeSpan}`;

      if (selectedItems.has(item.id)) li.classList.add("selected");
      if (activeItemId === item.id) li.classList.add("active");

      // Event listeners are now handled by delegation on the parent noteList
    }

    return li;
  }

  function toggleFolder(folderId) {
    if (expandedFolders.has(folderId)) {
      expandedFolders.delete(folderId);
    } else {
      expandedFolders.add(folderId);
    }
    renderTree(); // Re-render to reflect the change
  }

  // PERFORMANCE: Update only the selection/active visual state without rebuilding the tree.
  // Used by click & context-menu paths so they don't block the main thread on large trees.
  function updateSelectionVisuals() {
    // Clear current visuals
    noteList.querySelectorAll(".selected, .active").forEach((el) => {
      el.classList.remove("selected", "active");
    });

    const getVisualTarget = (li) => {
      if (!li) return null;
      return li.matches(".note-item")
        ? li
        : li.querySelector(":scope > .folder-header-row");
    };

    // Apply selection
    selectedItems.forEach((id) => {
      const li = noteList.querySelector(`li[data-id="${CSS.escape(id)}"]`);
      const target = getVisualTarget(li);
      if (target) target.classList.add("selected");
    });

    // Apply active
    if (activeItemId) {
      const li = noteList.querySelector(
        `li[data-id="${CSS.escape(activeItemId)}"]`
      );
      const target = getVisualTarget(li);
      if (target) target.classList.add("active");
    }
  }

  // --- Event Handlers ---
  function handleItemClick(event, item) {
    event.stopPropagation();
    const { id, type, path } = item;

    if (event.shiftKey && activeItemId) {
      // Shift-click for range selection
      const allItems = Array.from(noteList.querySelectorAll("[data-id]")).map(
        (el) => el.dataset.id
      );
      const startIndex = allItems.indexOf(activeItemId);
      const endIndex = allItems.indexOf(id);
      if (startIndex !== -1 && endIndex !== -1) {
        const [start, end] = [
          Math.min(startIndex, endIndex),
          Math.max(startIndex, endIndex),
        ];
        if (!event.ctrlKey) selectedItems.clear();
        for (let i = start; i <= end; i++) {
          selectedItems.add(allItems[i]);
        }
      }
    } else if (event.ctrlKey) {
      // Ctrl-click for individual selection
      if (selectedItems.has(id)) {
        selectedItems.delete(id);
      } else {
        selectedItems.add(id);
      }
    } else {
      // Simple click
      selectedItems.clear();
      selectedItems.add(id);
    }

    activeItemId = id;
    if (type === "note") {
      selectNote(id, path);
    } else {
      clearNoteEditor();
    }
    // PERFORMANCE: Avoid re-rendering the whole tree just to move the selection highlight.
    updateSelectionVisuals();
  }

  async function selectNote(id, notePath, forceReload = false) {
    if (!forceReload && editorBase?.id === id) return;
    cancelAutoSave();
    clearDiskConflict();
    activeNoteId = id;
    localStorage.setItem("lastActiveNoteId", id);

    const note = findItemById(getCombinedTree(), id);
    if (note) {
      editorBase = { ...note };
      noteTitleInput.value = note.title;
      noteContentInput.value = note.content;

      // 异步渲染：先让 UI 响应点击（显示标题和文本），再进行重度渲染
      setTimeout(() => {
        // 检查在定时器触发时，用户是否还在看这个笔记
        if (activeNoteId === id) {
          renderMarkdown(noteContentInput.value);
        }
      }, 0);

      noteTitleInput.disabled = false;
      noteContentInput.disabled = false;
    } else {
      clearNoteEditor();
    }
  }

  function clearNoteEditor() {
    cancelAutoSave();
    clearDiskConflict();
    editorBase = null;
    activeNoteId = null;
    localStorage.removeItem("lastActiveNoteId");
    noteTitleInput.value = "";
    noteContentInput.value = "";
    previewContentDiv.innerHTML = "";
    noteTitleInput.disabled = true;
    noteContentInput.disabled = true;
  }

  const NOTE_TEMPLATES = {
    learning: {
      title: "学习笔记",
      content:
        "# 学习主题\n\n标签：#学习\n\n## 学习目标\n\n## 核心知识\n\n## 示例与练习\n\n## 遇到的问题\n\n## 总结\n",
    },
    meeting: {
      title: "会议记录",
      content:
        "# 会议主题\n\n标签：#会议\n\n- 时间：\n- 参与人：\n\n## 议题\n\n## 讨论要点\n\n## 决议\n\n## 待办事项\n- [ ] \n",
    },
    project: {
      title: "项目计划",
      content:
        "# 项目名称\n\n标签：#项目\n\n## 目标\n\n## 里程碑\n- [ ] \n\n## 风险与依赖\n\n## 下一步\n",
    },
    troubleshooting: {
      title: "问题排查",
      content:
        "# 问题描述\n\n标签：#排查\n\n## 现象\n\n## 错误信息\n```text\n\n```\n\n## 排查过程\n\n## 解决方案\n\n## 后续预防\n",
    },
  };

  newMdBtn.addEventListener("click", () => createNewItem("note", ".md"));
  newTxtBtn.addEventListener("click", () => createNewItem("note", ".txt"));
  newFolderBtn.addEventListener("click", () => createNewItem("folder"));

  async function createNewItem(type, ext = ".md", template = null) {
    // Default to .md for backward compatibility if needed
    let parentPath;
    const activeItem = activeItemId
      ? findItemById(getCombinedTree(), activeItemId)
      : null;

    if (activeItem) {
      if (activeItem.type === "folder") {
        parentPath = activeItem.path;
      } else {
        // It's a note, so get its parent directory
        parentPath = await window.electronPath.dirname(activeItem.path);
      }
    } else {
      // No active item, create at root.
      parentPath = await api.getNotesRootDir();
    }

    if (type === "folder") {
      const folderName = "新建文件夹";
      const folderResult = await api.createNoteFolder({
        parentPath,
        folderName,
      });
      await loadNoteTree();
      if (folderResult?.success) startInlineRename(folderResult.id);
      return;
    }

    const newNote = {
      title: template?.title || "无标题笔记",
      content: template?.content || "",
      username: currentUsername,
      timestamp: Date.now(),
      directoryPath: parentPath,
      ext: ext, // Pass the extension to the backend
    };
    const result = await api.writeTxtNote(newNote);
    if (result.success) {
      activeItemId = result.id;
      activeNoteId = result.id;
      await loadNoteTree();
      await selectNote(result.id, result.filePath);
      noteTitleInput.focus();
      noteTitleInput.select();
      return;
    }
    await showErrorModal(
      "新建笔记失败",
      result?.error || "无法创建笔记，请重试。"
    );
  }

  async function insertImageFile(file) {
    if (!file || !file.type.startsWith("image/")) {
      await showErrorModal(
        "无法插入图片",
        "请选择 PNG、JPG、GIF 或 WebP 等图片文件。"
      );
      return;
    }
    if (!activeNoteId) {
      await showInfoModal(
        "请先打开笔记",
        "请先新建或打开一篇笔记，再插入图片。"
      );
      return;
    }

    const reader = new FileReader();
    reader.onerror = async () =>
      showErrorModal("读取图片失败", "无法读取所选图片，请重试。");
    reader.onload = async (event) => {
      const result = await api.savePastedImageToFile(
        {
          data: String(event.target.result).split(",")[1],
          extension: file.type.split("/")[1] || "png",
        },
        activeNoteId
      );
      if (!result?.success || !result.attachment) {
        await showErrorModal("插入图片失败", result?.error || "图片未能保存。");
        return;
      }

      insertTextAtSelection(
        `![${result.attachment.name}](${result.attachment.internalPath})`
      );
      showButtonFeedback(insertImageBtn, "插入图片", "已插入", true, 1200);
    };
    reader.readAsDataURL(file);
  }

  function insertTextAtSelection(text, selectionOffset = 0) {
    const { selectionStart, selectionEnd, value } = noteContentInput;
    const nextContent = `${value.slice(0, selectionStart)}${text}${value.slice(
      selectionEnd
    )}`;
    const caret = selectionStart + text.length + selectionOffset;
    noteContentInput.value = nextContent;
    noteContentInput.focus();
    noteContentInput.setSelectionRange(caret, caret);
    noteContentInput.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function applyMarkdownAction(action) {
    if (!activeNoteId) {
      showInfoModal("请先打开笔记", "请先新建或打开一篇笔记，再使用格式工具。");
      return;
    }

    const selectedText = noteContentInput.value.slice(
      noteContentInput.selectionStart,
      noteContentInput.selectionEnd
    );
    const actions = {
      bold: { prefix: "**", suffix: "**", placeholder: "加粗文字" },
      italic: { prefix: "*", suffix: "*", placeholder: "斜体文字" },
      heading: { prefix: "# ", suffix: "", placeholder: "标题" },
      bulletList: { prefix: "- ", suffix: "", placeholder: "列表项目" },
      quote: { prefix: "> ", suffix: "", placeholder: "引用内容" },
      code: { prefix: "```text\n", suffix: "\n```", placeholder: "代码" },
      link: { prefix: "[", suffix: "](https://)", placeholder: "链接文字" },
    };

    if (action === "tag") {
      const tagName = (selectedText || "标签").replace(/^#+/, "").trim();
      const selectionStart = noteContentInput.selectionStart;
      const selectionEnd = noteContentInput.selectionEnd;
      const value = noteContentInput.value;
      const needsLeadingNewline =
        selectionStart > 0 && value[selectionStart - 1] !== "\n";
      const needsTrailingNewline =
        selectionEnd < value.length && value[selectionEnd] !== "\n";
      insertTextAtSelection(
        `${needsLeadingNewline ? "\n" : ""}标签：#${tagName}${
          needsTrailingNewline ? "\n" : ""
        }`
      );
      return;
    }

    const config = actions[action];
    if (!config) return;

    const text = selectedText || config.placeholder;
    const insertion = `${config.prefix}${text}${config.suffix}`;
    const offset = selectedText ? 0 : -(config.suffix.length || 0);
    insertTextAtSelection(insertion, offset);
  }

  function showNotesHelp() {
    showInfoModal(
      "笔记快速帮助",
      `
        <strong>从这里开始</strong><br>
        • 点击“新建笔记”创建 Markdown 笔记，“新建文件夹”整理内容。<br>
        • 顶部工具栏可插入加粗、列表、代码、链接和图片。<br>
        • 使用独立标签行 <code>标签：#学习 #项目</code>，即可自动归类和筛选；正文或源码中的井号词不会被识别。<br>
        • 使用“分屏 / 编辑 / 预览”切换专注模式。<br>
        • 本地与网络笔记会分别显示；可通过来源、标签、排序筛选。<br><br>
        <strong>常用语法</strong><br>
        <code># 标题</code>　<code>**加粗**</code>　<code>- 列表</code>　<code>[链接](https://)</code><br><br>
        <strong>快捷方式</strong><br>
        <code>Ctrl+S</code> 保存　<code>Ctrl+F</code> 搜索当前笔记　<code>Ctrl+B</code> 加粗
      `
    );
  }

  // --- Save & Delete Logic ---
  const autoSavePreferenceKey = "notesAutoSaveEnabled";
  let autoSaveEnabled = localStorage.getItem(autoSavePreferenceKey) !== "false";
  let autoSaveTimer = null;

  function cancelAutoSave() {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }

  function scheduleAutoSave() {
    cancelAutoSave();
    if (!autoSaveEnabled || !activeNoteId || diskConflict) return;
    const scheduledNoteId = activeNoteId;
    autoSaveTimer = setTimeout(() => {
      autoSaveTimer = null;
      if (autoSaveEnabled && activeNoteId === scheduledNoteId) {
        void saveCurrentNote(true);
      }
    }, 3000);
  }

  function updateAutoSaveToggle() {
    noteAutoSaveToggle.setAttribute("aria-pressed", String(autoSaveEnabled));
    noteAutoSaveToggle.title = `自动保存：${autoSaveEnabled ? "已开启" : "已关闭"}`;
  }

  updateAutoSaveToggle();
  noteAutoSaveToggle.addEventListener("click", () => {
    autoSaveEnabled = !autoSaveEnabled;
    if (!autoSaveEnabled) cancelAutoSave();
    localStorage.setItem(autoSavePreferenceKey, String(autoSaveEnabled));
    updateAutoSaveToggle();
  });
  const debouncedRender = debounce(() => renderMarkdown(noteContentInput.value), 300);

  // --- Editor Search & Context Menu Logic ---
  let editorSearchMatches = [];
  let editorSearchIndex = -1;

  function isEditorFocused() {
    return document.activeElement === noteContentInput;
  }

  function updateEditorFindStatus() {
    const total = editorSearchMatches.length;
    const current = total > 0 ? editorSearchIndex + 1 : 0;
    editorFindStatus.textContent = `${current}/${total}`;
    editorFindPrev.disabled = total === 0;
    editorFindNext.disabled = total === 0;
  }

  function collectEditorSearchMatches(query, preserveIndex = false) {
    editorSearchMatches = [];
    if (!preserveIndex) {
      editorSearchIndex = -1;
    }

    if (!query) {
      editorSearchIndex = -1;
      updateEditorFindStatus();
      return;
    }

    const content = noteContentInput.value;
    const lowerContent = content.toLowerCase();
    const lowerQuery = query.toLowerCase();
    let fromIndex = 0;

    while (fromIndex <= lowerContent.length) {
      const matchIndex = lowerContent.indexOf(lowerQuery, fromIndex);
      if (matchIndex === -1) break;

      editorSearchMatches.push(matchIndex);
      fromIndex = matchIndex + Math.max(lowerQuery.length, 1);
    }

    if (editorSearchIndex >= editorSearchMatches.length) {
      editorSearchIndex = editorSearchMatches.length > 0 ? 0 : -1;
    }

    updateEditorFindStatus();
  }

  function selectEditorSearchMatch(index, options = {}) {
    const { focusEditor = true } = options;

    if (editorSearchMatches.length === 0) {
      updateEditorFindStatus();
      return;
    }

    const query = editorFindInput.value;
    editorSearchIndex =
      (index + editorSearchMatches.length) % editorSearchMatches.length;
    const matchStart = editorSearchMatches[editorSearchIndex];
    const matchEnd = matchStart + query.length;

    const lineHeight =
      parseFloat(getComputedStyle(noteContentInput).lineHeight) || 22;
    const textBeforeMatch = noteContentInput.value.slice(0, matchStart);
    const lineIndex = textBeforeMatch.split("\n").length - 1;
    const targetScrollTop = Math.max(
      0,
      lineIndex * lineHeight - noteContentInput.clientHeight / 2
    );
    noteContentInput.scrollTop = targetScrollTop;

    if (focusEditor) {
      noteContentInput.focus();
      noteContentInput.setSelectionRange(matchStart, matchEnd);
    } else {
      noteContentInput.setSelectionRange(matchStart, matchEnd);
    }

    updateEditorFindStatus();
  }

  function findEditorMatch(direction = 1) {
    const query = editorFindInput.value;
    if (!query) return;

    const prevIndex = editorSearchIndex;
    collectEditorSearchMatches(query, true);

    if (editorSearchMatches.length === 0) return;

    const selectionStart = noteContentInput.selectionStart;
    let targetIndex;

    // 如果当前选区正好对应上次选中的匹配项，按顺序循环切换到下一个或上一个
    if (
      prevIndex >= 0 &&
      prevIndex < editorSearchMatches.length &&
      editorSearchMatches[prevIndex] === selectionStart
    ) {
      if (direction >= 0) {
        targetIndex = (prevIndex + 1) % editorSearchMatches.length;
      } else {
        targetIndex =
          (prevIndex - 1 + editorSearchMatches.length) %
          editorSearchMatches.length;
      }
    } else {
      // 否则（光标被手动移动，或初次搜索），基于当前光标位置选择最近的匹配项
      if (direction >= 0) {
        const found = editorSearchMatches.findIndex(
          (matchIndex) => matchIndex >= selectionStart
        );
        targetIndex = found === -1 ? 0 : found;
      } else {
        let found = -1;
        for (let i = editorSearchMatches.length - 1; i >= 0; i--) {
          if (editorSearchMatches[i] < selectionStart) {
            found = i;
            break;
          }
        }
        targetIndex =
          found === -1 ? editorSearchMatches.length - 1 : found;
      }
    }

    selectEditorSearchMatch(targetIndex);
  }

  function openEditorFindBar() {
    editorFindBar.hidden = false;
    const selectedText = noteContentInput.value.slice(
      noteContentInput.selectionStart,
      noteContentInput.selectionEnd
    );
    if (selectedText && !selectedText.includes("\n")) {
      editorFindInput.value = selectedText;
    }
    editorFindInput.focus();
    editorFindInput.select();
    collectEditorSearchMatches(editorFindInput.value);
    if (editorFindInput.value) findEditorMatch(1);
  }

  function closeEditorFindBar() {
    editorFindBar.hidden = true;
    editorSearchMatches = [];
    editorSearchIndex = -1;
    noteContentInput.focus();
  }

  function runEditorCommand(command) {
    noteContentInput.focus();
    document.execCommand(command);
    if (command === "cut" || command === "paste" || command === "undo") {
      noteContentInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  async function pasteTextIntoEditor() {
    noteContentInput.focus();

    try {
      if (navigator.clipboard?.readText) {
        const text = await navigator.clipboard.readText();
        const { selectionStart, selectionEnd, value } = noteContentInput;
        noteContentInput.value = `${value.slice(
          0,
          selectionStart
        )}${text}${value.slice(selectionEnd)}`;
        const caret = selectionStart + text.length;
        noteContentInput.setSelectionRange(caret, caret);
        noteContentInput.dispatchEvent(new Event("input", { bubbles: true }));
        return;
      }
    } catch (error) {
      console.warn("读取剪贴板失败，回退到浏览器粘贴命令:", error);
    }

    runEditorCommand("paste");
  }

  function hideEditorContextMenu() {
    editorContextMenu.style.display = "none";
  }

  function updateEditorContextMenuState() {
    const hasSelection =
      noteContentInput.selectionStart !== noteContentInput.selectionEnd;
    editorContextCut.classList.toggle("disabled", !hasSelection);
    editorContextCopy.classList.toggle("disabled", !hasSelection);
  }

  function showEditorContextMenu(e) {
    e.preventDefault();
    e.stopPropagation();

    customContextMenu.style.display = "none";
    updateEditorContextMenuState();

    editorContextMenu.style.left = `${e.clientX}px`;
    editorContextMenu.style.top = `${e.clientY}px`;
    editorContextMenu.style.display = "block";
  }

  editorFindInput.addEventListener("input", () => {
    collectEditorSearchMatches(editorFindInput.value);
    if (editorSearchMatches.length > 0) {
      selectEditorSearchMatch(0, { focusEditor: false });
      editorFindInput.focus();
    }
  });

  editorFindInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      findEditorMatch(e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeEditorFindBar();
    }
  });

  editorFindPrev.addEventListener("click", () => findEditorMatch(-1));
  editorFindNext.addEventListener("click", () => findEditorMatch(1));
  editorFindClose.addEventListener("click", closeEditorFindBar);

  noteContentInput.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      openEditorFindBar();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
      e.preventDefault();
      applyMarkdownAction("bold");
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "i") {
      e.preventDefault();
      applyMarkdownAction("italic");
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      saveCurrentNote(false);
    } else if (e.key === "Escape" && !editorFindBar.hidden) {
      e.preventDefault();
      closeEditorFindBar();
    }
  });

  noteContentInput.addEventListener("contextmenu", showEditorContextMenu);

  editorContextUndo.addEventListener("click", () => {
    runEditorCommand("undo");
    hideEditorContextMenu();
  });

  editorContextCut.addEventListener("click", () => {
    if (!editorContextCut.classList.contains("disabled"))
      runEditorCommand("cut");
    hideEditorContextMenu();
  });

  editorContextCopy.addEventListener("click", () => {
    if (!editorContextCopy.classList.contains("disabled"))
      runEditorCommand("copy");
    hideEditorContextMenu();
  });

  editorContextPaste.addEventListener("click", async () => {
    await pasteTextIntoEditor();
    hideEditorContextMenu();
  });

  editorContextSelectAll.addEventListener("click", () => {
    noteContentInput.focus();
    noteContentInput.select();
    hideEditorContextMenu();
  });

  document.addEventListener(
    "keydown",
    (e) => {
      if (
        isEditorFocused() &&
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === "f"
      ) {
        e.preventDefault();
        openEditorFindBar();
      }
    },
    true
  );

  helpBtn.addEventListener("click", showNotesHelp);
  noteScopeFilter.addEventListener("change", renderTree);
  noteTagFilter.addEventListener("change", renderTree);
  noteSortSelect.addEventListener("change", renderTree);
  noteTemplateSelect.addEventListener("change", async () => {
    const template = NOTE_TEMPLATES[noteTemplateSelect.value];
    noteTemplateSelect.value = "";
    if (template) await createNewItem("note", ".md", template);
  });
  viewModeButtons.forEach((button) => {
    button.addEventListener("click", () =>
      setViewMode(button.dataset.viewMode)
    );
  });
  markdownToolbarButtons.forEach((button) => {
    button.addEventListener("click", () =>
      applyMarkdownAction(button.dataset.markdownAction)
    );
  });
  insertImageBtn.addEventListener("click", () => imageFileInput.click());
  imageFileInput.addEventListener("change", async () => {
    const [file] = imageFileInput.files;
    imageFileInput.value = "";
    if (file) await insertImageFile(file);
  });

  noteTitleInput.addEventListener("input", scheduleAutoSave);
  noteContentInput.addEventListener("input", () => {
    debouncedRender();
    scheduleAutoSave();
  });
  saveNoteBtn.addEventListener("click", () => saveCurrentNote(false));

  async function saveCurrentNote(isAutoSave = false) {
    if (!isAutoSave) cancelAutoSave();
    if (!editorBase || editorBase.id !== activeNoteId) {
      if (!isAutoSave) showButtonFeedback(saveNoteBtn, "保存", "无活动笔记", false);
      return;
    }
    if (diskConflict || (isAutoSave && !autoSaveEnabled)) return;
    if (!editorIsDirty()) return;
    if (savingNote) {
      saveRequested = { id: activeNoteId, isAutoSave: isAutoSave && saveRequested?.isAutoSave !== false };
      return;
    }

    const base = editorBase;
    const newTitle = noteTitleInput.value.trim() || "无标题笔记";
    const newContent = noteContentInput.value;
    const titleChanged = base.title !== newTitle;
    if (!titleChanged && base.content === newContent) return;

    savingNote = true;
    let shouldRefresh = false;
    try {
      const ext = await window.electronPath.extname(base.path);
      if (editorBase !== base || (isAutoSave && !autoSaveEnabled)) return;
      const expectedRevision = base.revision;
      const result = titleChanged
        ? await api.renameItem({ oldPath: base.path, newName: newTitle, newContentBody: newContent, ext, expectedRevision })
        : await api.writeTxtNote({
            ...base, title: newTitle, content: newContent, username: currentUsername,
            timestamp: Date.now(), oldFilePath: base.path, ext, expectedRevision,
          });
      shouldRefresh = result.success || result.code === "NOTE_CONFLICT";
      if (result.success) {
        const id = result.newId || base.id;
        const saved = {
          ...base, id, path: result.newPath || result.filePath || base.path,
          title: result.title ?? newTitle, content: newContent, timestamp: Date.now(),
          revision: base.revision == null ? undefined : result.revision,
        };
        const oldItem = findItemById(getCombinedTree(), base.id);
        if (oldItem) Object.assign(oldItem, saved);
        if (editorBase !== base) return;
        if (id !== base.id) {
          activeNoteId = id;
          if (activeItemId === base.id) activeItemId = id;
          if (selectedItems.delete(base.id)) selectedItems.add(id);
          if (saveRequested?.id === base.id) saveRequested.id = id;
          localStorage.setItem("lastActiveNoteId", id);
          if (autoSaveTimer !== null) scheduleAutoSave();
        }
        editorBase = saved;
        // Don't reset fields into which the user kept typing while the write was in flight.
        if ((noteTitleInput.value.trim() || "无标题笔记") === newTitle) noteTitleInput.value = saved.title;
        if (isAutoSave) {
          saveNoteBtn.classList.add("button-autosave-feedback");
          setTimeout(() => saveNoteBtn.classList.remove("button-autosave-feedback"), 700);
        } else {
          showButtonFeedback(saveNoteBtn, "保存", "已保存", true);
        }
      } else if (editorBase === base) {
        if (result.code === "NOTE_CONFLICT") showDiskConflict();
        else showButtonFeedback(saveNoteBtn, "保存", `保存失败: ${result.error}`, false);
      }
    } catch (error) {
      if (editorBase === base) showButtonFeedback(saveNoteBtn, "保存", `保存失败: ${error.message}`, false);
    } finally {
      savingNote = false;
      const requested = saveRequested;
      saveRequested = null;
      const refresh = shouldRefresh || reconcileAfterSave;
      reconcileAfterSave = false;
      if (refresh) await loadNoteTree();
      if (requested && activeNoteId === requested.id) void saveCurrentNote(requested.isAutoSave);
    }
  }

  function removeItemById(tree, id) {
    for (let i = 0; i < tree.length; i++) {
      if (tree[i].id === id) {
        tree.splice(i, 1);
        return true;
      }
      if (tree[i].type === "folder" && tree[i].children) {
        if (removeItemById(tree[i].children, id)) {
          return true;
        }
      }
    }
    return false;
  }

  deleteNoteBtn.addEventListener("click", () => handleDirectDelete(false));

  // --- Delegated Event Handlers ---

  function handleListClick(e) {
    const itemElement = e.target.closest("[data-id]");
    if (!itemElement) return;

    if (e.target.closest(".folder-toggle")) {
      e.stopPropagation();
      toggleFolder(itemElement.dataset.id);
      return;
    }

    const item = findItemById(getCombinedTree(), itemElement.dataset.id);
    if (item) {
      handleItemClick(e, item);
    }
  }

  function handleListContextMenu(e) {
    const itemElement = e.target.closest("[data-id]");
    if (!itemElement) return;

    const item = findItemById(getCombinedTree(), itemElement.dataset.id);
    if (item) {
      handleItemContextMenu(e, item);
    }
  }

  async function handleListDragStart(e) {
    const dragElement = e.target.closest('li[draggable="true"]');
    if (!dragElement || !noteList.contains(dragElement)) {
      e.preventDefault();
      return;
    }

    // Reset stale drag state from any previous interrupted drag.
    cleanupDragOverVisuals();
    dragState.sourceIds = null;
    dragState.dropAction = null;
    dragState.pendingDragOverEvent = null;
    dragState.lastPointer = null;
    if (dragState.rafId) {
      cancelAnimationFrame(dragState.rafId);
      dragState.rafId = null;
    }
    stopDragAutoScroll();

    const id = dragElement.dataset.id;
    // PERFORMANCE FIX: Manually update selection instead of re-rendering the whole tree.
    if (!selectedItems.has(id)) {
      selectedItems.clear();
      selectedItems.add(id);
      activeItemId = id;
      updateSelectionVisuals();
    }

    dragState.sourceIds = Array.from(selectedItems);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(
      "application/vnd.vcp-notes.items+json",
      JSON.stringify(dragState.sourceIds)
    );

    // Immediately add dragging class synchronously for snappier visual feedback
    dragState.sourceIds.forEach((selectedId) => {
      const el = noteList.querySelector(
        `li[data-id="${CSS.escape(selectedId)}"]`
      );
      if (el) el.classList.add("dragging");
    });

    // Asynchronously check and disable selection listener without blocking dragstart
    if (api && api.getSelectionListenerStatus) {
      api
        .getSelectionListenerStatus()
        .then((isActive) => {
          wasSelectionListenerActive = isActive;
          if (isActive && api.toggleSelectionListener) {
            api.toggleSelectionListener(false);
          }
        })
        .catch((err) => {
          console.error("Failed to get selection listener status:", err);
        });
    }
  }

  function stopDragAutoScroll() {
    if (dragState.autoScrollFrameId) {
      cancelAnimationFrame(dragState.autoScrollFrameId);
      dragState.autoScrollFrameId = null;
    }
  }

  function updateDragAutoScroll(clientY) {
    if (!dragState.sourceIds) {
      stopDragAutoScroll();
      return;
    }

    dragState.lastPointer = {
      ...(dragState.lastPointer || {}),
      clientY,
    };

    if (dragState.autoScrollFrameId) return;

    const scrollStep = () => {
      dragState.autoScrollFrameId = null;

      if (!dragState.sourceIds || !dragState.lastPointer) return;

      const listRect = noteList.getBoundingClientRect();
      const threshold = 56;
      const maxSpeed = 18;
      const { clientX, clientY: pointerY } = dragState.lastPointer;
      let speed = 0;

      if (pointerY < listRect.top + threshold) {
        speed = -Math.ceil(
          ((listRect.top + threshold - pointerY) / threshold) * maxSpeed
        );
      } else if (pointerY > listRect.bottom - threshold) {
        speed = Math.ceil(
          ((pointerY - (listRect.bottom - threshold)) / threshold) * maxSpeed
        );
      }

      if (speed !== 0) {
        noteList.scrollTop += speed;

        // After scrolling, the element under the pointer changes even if dragover does not fire.
        // Recalculate the target from viewport coordinates so top -> bottom dragging remains reliable.
        if (typeof clientX === "number") {
          scheduleDragOverUpdateFromPoint(clientX, pointerY);
        }

        dragState.autoScrollFrameId = requestAnimationFrame(scrollStep);
      }
    };

    dragState.autoScrollFrameId = requestAnimationFrame(scrollStep);
  }

  function cleanupDragOverVisuals() {
    if (dragState.lastDragOverVisualElement) {
      dragState.lastDragOverVisualElement.classList.remove(
        "drag-over-folder",
        "drag-over-target-top",
        "drag-over-target-bottom"
      );
    }
    dragState.lastDragOverElement = null;
    dragState.lastDragOverVisualElement = null;
    dragState.dropAction = null;
  }

  function getRowItemElement(row) {
    if (!row || !noteList.contains(row)) return null;
    return row.matches(".note-item") ? row : row.closest("li.folder-item");
  }

  function isInvalidDropTarget(targetElement) {
    if (!dragState.sourceIds || !targetElement) return true;

    const targetId = targetElement.dataset.id;
    if (dragState.sourceIds.includes(targetId)) return true;

    // Prevent dropping a folder into one of its own descendants.
    return dragState.sourceIds.some((sourceId) => {
      const sourceElement = noteList.querySelector(
        `li[data-id="${CSS.escape(sourceId)}"]`
      );
      return (
        sourceElement &&
        sourceElement !== targetElement &&
        sourceElement.contains(targetElement)
      );
    });
  }

  function getVisibleDropRows() {
    const listRect = noteList.getBoundingClientRect();
    return Array.from(
      noteList.querySelectorAll(".note-item, .folder-header-row")
    )
      .map((row) => {
        const itemElement = getRowItemElement(row);
        const rect = row.getBoundingClientRect();
        return { row, itemElement, rect };
      })
      .filter((entry) => {
        const { itemElement, rect } = entry;
        return (
          itemElement &&
          itemElement.matches('li[draggable="true"]') &&
          rect.bottom >= listRect.top &&
          rect.top <= listRect.bottom &&
          !isInvalidDropTarget(itemElement)
        );
      });
  }

  function computeDropIntentFromPoint(clientX, clientY) {
    if (!dragState.sourceIds) return null;

    const element = document.elementFromPoint(clientX, clientY);
    const directRow = element?.closest(".note-item, .folder-header-row");
    const directItem = getRowItemElement(directRow);

    // Only a direct hit on the folder header can become "inside".
    if (
      directRow &&
      directItem &&
      !isInvalidDropTarget(directItem) &&
      directItem.dataset.type === "folder"
    ) {
      const rect = directRow.getBoundingClientRect();
      const offsetY = clientY - rect.top;
      const insideThreshold = Math.max(6, rect.height * 0.28);

      if (
        offsetY >= insideThreshold &&
        rect.bottom - clientY >= insideThreshold
      ) {
        return {
          targetElement: directItem,
          visualElement: directRow,
          dropAction: "inside",
        };
      }
    }

    const rows = getVisibleDropRows();
    if (rows.length === 0) return null;

    // Reorder by row center, not by "nearest row". This makes downward moves deterministic:
    // pointer below a row center means "after" that row, not "before the nearest lower row".
    let candidate = rows[rows.length - 1];
    let action = "after";

    for (const entry of rows) {
      const centerY = entry.rect.top + entry.rect.height / 2;
      if (clientY < centerY) {
        candidate = entry;
        action = "before";
        break;
      }
    }

    return {
      targetElement: candidate.itemElement,
      visualElement: candidate.row,
      dropAction: action,
    };
  }

  function applyDropIntentVisuals(intent) {
    if (!dragState.sourceIds) return;

    if (!intent) {
      cleanupDragOverVisuals();
      return;
    }

    const { targetElement, visualElement, dropAction } = intent;

    if (
      dragState.lastDragOverVisualElement &&
      dragState.lastDragOverVisualElement !== visualElement
    ) {
      dragState.lastDragOverVisualElement.classList.remove(
        "drag-over-folder",
        "drag-over-target-top",
        "drag-over-target-bottom"
      );
    }

    dragState.lastDragOverElement = targetElement;
    dragState.lastDragOverVisualElement = visualElement;
    dragState.dropAction = dropAction;

    visualElement.classList.toggle("drag-over-folder", dropAction === "inside");
    visualElement.classList.toggle(
      "drag-over-target-top",
      dropAction === "before"
    );
    visualElement.classList.toggle(
      "drag-over-target-bottom",
      dropAction === "after"
    );
  }

  function scheduleDragOverUpdateFromPoint(clientX, clientY) {
    const intent = computeDropIntentFromPoint(clientX, clientY);

    dragState.pendingDragOverEvent = intent;

    if (dragState.rafId) return;

    dragState.rafId = requestAnimationFrame(() => {
      dragState.rafId = null;
      const pending = dragState.pendingDragOverEvent;
      dragState.pendingDragOverEvent = null;
      applyDropIntentVisuals(pending);
    });
  }

  function scheduleDragOverUpdate(e) {
    dragState.lastPointer = {
      clientX: e.clientX,
      clientY: e.clientY,
    };
    scheduleDragOverUpdateFromPoint(e.clientX, e.clientY);
  }

  function handleListDragOver(e) {
    e.preventDefault(); // Necessary to allow for dropping
    if (!dragState.sourceIds) return;

    e.dataTransfer.dropEffect = "move"; // 明确指示移动操作
    updateDragAutoScroll(e.clientY);
    scheduleDragOverUpdate(e);
  }

  function handleListDragLeave(e) {
    if (!noteList.contains(e.relatedTarget)) {
      cleanupDragOverVisuals();
      stopDragAutoScroll();
    }
  }

  async function handleListDrop(e) {
    e.preventDefault();
    e.stopPropagation();

    // Keep local references to avoid race conditions if dragState is mutated elsewhere.
    let dropTargetElement = dragState.lastDragOverElement;
    let dropAction = dragState.dropAction;
    const sourceIds = Array.isArray(dragState.sourceIds)
      ? [...dragState.sourceIds]
      : null;

    // Always recompute at drop time. Dragover can be stale after auto-scroll, and using the stale
    // target is exactly what caused "drag down but move up / only move a little".
    if (dragState.lastPointer) {
      const finalIntent = computeDropIntentFromPoint(
        dragState.lastPointer.clientX,
        dragState.lastPointer.clientY
      );
      if (finalIntent) {
        dropTargetElement = finalIntent.targetElement;
        dropAction = finalIntent.dropAction;
      }
    }

    // --- Cleanup visuals first ---
    cleanupDragOverVisuals();

    // --- Validate Drop ---
    if (
      !dropTargetElement ||
      !dropAction ||
      !sourceIds ||
      sourceIds.length === 0
    ) {
      handleListDragEnd(e);
      return;
    }

    const sourcePaths = sourceIds
      .map((id) => findItemById(getCombinedTree(), id)?.path)
      .filter(Boolean);
    if (sourcePaths.length !== sourceIds.length) {
      console.error("Could not find paths for all source IDs.");
      handleListDragEnd(e);
      return;
    }

    const targetId = dropTargetElement.dataset.id;
    const targetItem = findItemById(getCombinedTree(), targetId);
    if (!targetItem) {
      handleListDragEnd(e);
      return;
    }

    // --- Build Intent ---
    let target;
    try {
      target = {
        targetId: targetItem.id,
        position: dropAction,
        destPath:
          dropAction === "inside"
            ? targetItem.path
            : await window.electronPath.dirname(targetItem.path),
      };
    } catch (error) {
      console.error("Error building drop target:", error);
      handleListDragEnd(e);
      return;
    }

    // Before executing heavy async work, clear UI dragging classes but keep local data intact.
    noteList
      .querySelectorAll(".dragging")
      .forEach((el) => el.classList.remove("dragging"));
    // Do NOT immediately null out dragState.sourceIds here — let handleListDragEnd manage final reset.

    // --- Execute operation with feedback ---
    try {
      const result = await api["notes:move-items"]({ sourcePaths, target });

      if (!result || !result.success) {
        await showErrorModal("移动失败", result.error || "发生未知错误。");
      } else if (result.renamedItems && result.renamedItems.length > 0) {
        // 使用简单的字符串处理来获取文件名
        const getFileName = (path) => {
          const parts = path.split(/[\\/]/);
          return parts[parts.length - 1];
        };

        const message = result.renamedItems
          .map(
            (item) =>
              `"${getFileName(item.oldPath)}" 已重命名为 "${getFileName(
                item.newPath
              )}"`
          )
          .join("<br>");
        await showInfoModal("文件已自动重命名", message);
      }
    } catch (error) {
      console.error("handleListDrop failed unexpectedly:", error);
      await showErrorModal("移动失败", error.message);
    } finally {
      // ALWAYS reload the tree. Avoid showing a full-screen overlay to prevent flashing.
      await loadNoteTree();
      // Now perform the definitive cleanup of drag state & visuals
      handleListDragEnd(e);
    }
  }

  function handleListDragEnd(e) {
    // Prevent double execution if the drag was already fully cleaned.
    if (
      !dragState.sourceIds &&
      !dragState.lastDragOverElement &&
      !dragState.lastDragOverVisualElement &&
      !dragState.rafId
    )
      return;

    if (dragState.rafId) {
      cancelAnimationFrame(dragState.rafId);
    }
    stopDragAutoScroll();

    // Clear dragging classes
    noteList
      .querySelectorAll(".dragging")
      .forEach((el) => el.classList.remove("dragging"));

    // Clear drag over visuals
    cleanupDragOverVisuals();

    // Reset drag state
    dragState = {
      sourceIds: null,
      lastDragOverElement: null,
      lastDragOverVisualElement: null,
      dropAction: null,
      rafId: null,
      autoScrollFrameId: null,
      pendingDragOverEvent: null,
      lastPointer: null,
    };

    // Re-enable global selection listener only if it was active before the drag.
    if (api && api.toggleSelectionListener) {
      if (wasSelectionListenerActive) {
        api.toggleSelectionListener(true);
      }
      wasSelectionListenerActive = false; // Reset state
    }
  }

  let NOTES_DIR_CACHE = null; // Cache for the root directory

  // --- Context Menu ---
  function handleItemContextMenu(e, item) {
    e.preventDefault();
    e.stopPropagation();

    if (!selectedItems.has(item.id)) {
      selectedItems.clear();
      selectedItems.add(item.id);
      activeItemId = item.id;
      // PERFORMANCE: Only repaint selection state instead of rebuilding the tree.
      updateSelectionVisuals();
    }

    const menu = document.getElementById("customContextMenu");
    menu.style.left = `${e.clientX}px`;
    menu.style.top = `${e.clientY}px`;
    menu.style.display = "block";

    // Setup menu items based on selection
    // This part can be expanded to disable/enable items

    const renameBtn = document.getElementById("context-rename");
    const deleteBtn = document.getElementById("context-delete");
    const copyNoteBtn = document.getElementById("context-copy-note");

    const isProtected =
      isCloudItem(item.id) && (item.name || item.title).includes("dailynote");

    if (isProtected) {
      renameBtn.classList.add("disabled");
      deleteBtn.classList.add("disabled");
      renameBtn.onclick = null;
      deleteBtn.onclick = null;
    } else {
      renameBtn.classList.remove("disabled");
      deleteBtn.classList.remove("disabled");
      renameBtn.onclick = () => startInlineRename(item.id);
      deleteBtn.onclick = () => handleDirectDelete(true);
    }

    copyNoteBtn.onclick = async () => {
      const result = await api.copyNoteContent(item.path);
      if (result.success) {
        const originalText = copyNoteBtn.textContent;
        copyNoteBtn.textContent = "已复制!";
        setTimeout(() => {
          copyNoteBtn.textContent = originalText;
        }, 1500);
      }
    };
  }

  // Hide context menu reliably even when item click handlers stop propagation.
  document.addEventListener(
    "click",
    (e) => {
      if (!customContextMenu.contains(e.target)) {
        customContextMenu.style.display = "none";
      }
      if (!editorContextMenu.contains(e.target)) {
        hideEditorContextMenu();
      }
    },
    true
  );

  document.addEventListener(
    "contextmenu",
    (e) => {
      if (
        !e.target.closest("#noteList [data-id]") &&
        !customContextMenu.contains(e.target)
      ) {
        customContextMenu.style.display = "none";
      }
      if (
        !e.target.closest("#noteContent") &&
        !editorContextMenu.contains(e.target)
      ) {
        hideEditorContextMenu();
      }
    },
    true
  );

  function startInlineRename(itemId) {
    const item = findItemById(getCombinedTree(), itemId);
    if (!item) return;

    // Prevent renaming the protected folder
    const isProtected =
      isCloudItem(item.id) && (item.name || item.title).includes("dailynote");
    if (isProtected) {
      showErrorModal("操作禁止", "VCP核心记忆库是受保护的，不能被重命名。");
      return;
    }

    const itemElement = noteList.querySelector(`[data-id="${itemId}"]`);
    if (!itemElement) return;

    const container = itemElement.classList.contains("note-item")
      ? itemElement
      : itemElement.querySelector(".folder-header-row");

    if (!container) return;

    const nameSpan = container.querySelector(".item-name");
    if (!nameSpan) return;

    const currentName = nameSpan.textContent;
    nameSpan.style.display = "none";

    const input = document.createElement("input");
    input.type = "text";
    input.className = "inline-edit-input";
    input.value = currentName;

    nameSpan.after(input);
    input.focus();
    input.select();

    const cleanup = () => {
      input.removeEventListener("blur", handleBlur);
      input.removeEventListener("keydown", handleKeydown);
      input.remove();
      nameSpan.style.display = "";
    };

    const handleBlur = async () => {
      const newName = input.value.trim();
      cleanup();
      if (newName && newName !== currentName) {
        const item = findItemById(getCombinedTree(), itemId);
        const extension = await window.electronPath.extname(item.path);
        await api.renameItem({
          oldPath: item.path,
          newName: newName,
          ext: extension,
        });
        await loadNoteTree();
      }
    };

    const handleKeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        input.blur();
      } else if (e.key === "Escape") {
        cleanup();
      }
    };

    const handleClick = (e) => {
      e.stopPropagation();
    };

    input.addEventListener("click", handleClick);
    input.addEventListener("blur", handleBlur);
    input.addEventListener("keydown", handleKeydown);
  }

  async function handleDirectDelete(isFromContextMenu = true) {
    if (selectedItems.size === 0) {
      if (!isFromContextMenu) {
        showButtonFeedback(deleteNoteBtn, "删除", "未选择项目", false);
      }
      return;
    }

    const itemsToDelete = Array.from(selectedItems)
      .map((id) => findItemById(getCombinedTree(), id))
      .filter(Boolean);

    // Prevent deleting the protected folder
    const isProtectedFolderSelected = itemsToDelete.some(
      (item) =>
        isCloudItem(item.id) && (item.name || item.title).includes("dailynote")
    );

    if (isProtectedFolderSelected) {
      await showErrorModal("操作禁止", "VCP核心记忆库是受保护的，不能被删除。");
      return;
    }

    const containsFolder = itemsToDelete.some((item) => item.type === "folder");
    const containsCloudFolder = itemsToDelete.some(
      (item) => item.type === "folder" && isCloudItem(item.id)
    );

    let confirmed = false;
    if (containsFolder) {
      const title = "确认删除文件夹";
      let message = `你确定要删除选中的 ${selectedItems.size} 个项目吗？<br><b>此操作无法撤销。</b>`;
      if (containsCloudFolder) {
        message = `你确定要删除选中的 ${selectedItems.size} 个项目吗？<br>其中包含云文件夹，<b>删除后将无法从回收站恢复！</b>`;
      }
      confirmed = await showConfirmationModal(title, message);
    } else {
      // For notes-only deletion, still confirm but with a less alarming message.
      const title = "确认删除笔记";
      const message = `你确定要删除选中的 ${selectedItems.size} 个笔记吗？`;
      confirmed = await showConfirmationModal(title, message);
    }

    if (confirmed) {
      for (const item of itemsToDelete) {
        const result = await api.deleteItem(item.path);
        if (result.success) {
          removeItemById(localNoteTree, item.id);
          if (networkNoteTree && networkNoteTree.length > 0) {
            networkNoteTree.forEach((tree) =>
              removeItemById(tree.children, item.id)
            );
          }
        } else {
          console.error(`Failed to delete item ${item.path}:`, result.error);
        }
      }

      selectedItems.clear();
      activeItemId = null;
      clearNoteEditor();
      renderTree();

      if (!isFromContextMenu) {
        showButtonFeedback(deleteNoteBtn, "删除", "已删除", true, 1000);
      }
    }
  }

  // --- Resizer Logic ---
  function initResizer() {
    let x = 0;
    let sidebarWidth = 0;

    const mouseDownHandler = (e) => {
      x = e.clientX;
      sidebarWidth = sidebar.getBoundingClientRect().width;

      document.addEventListener("mousemove", mouseMoveHandler);
      document.addEventListener("mouseup", mouseUpHandler);
    };

    const mouseMoveHandler = (e) => {
      const dx = e.clientX - x;
      const newSidebarWidth = sidebarWidth + dx;
      sidebar.style.width = `${newSidebarWidth}px`;

      // 实时通知 Pretext 重新计算布局（应对分屏尺寸变化）
      if (window.pretextBridge && window.pretextBridge.isReady()) {
        window.pretextBridge.recalculateAll(window.innerWidth);
      }
    };

    const mouseUpHandler = () => {
      document.removeEventListener("mousemove", mouseMoveHandler);
      document.removeEventListener("mouseup", mouseUpHandler);
    };

    resizer.addEventListener("mousedown", mouseDownHandler);
  }

  // --- Editor / Preview Split Resizer Logic ---
  function initEditorPreviewResizer() {
    if (
      !noteBody ||
      !editorContainer ||
      !previewContainer ||
      !editorPreviewResizer
    )
      return;

    const minPercent = 20;
    const maxPercent = 80;
    const storageKey = "notesEditorPreviewSplitPercent";

    const clampPercent = (value) =>
      Math.min(maxPercent, Math.max(minPercent, value));

    const notifyLayoutChanged = () => {
      if (window.pretextBridge && window.pretextBridge.isReady()) {
        window.pretextBridge.recalculateAll(window.innerWidth);
      }
    };

    const applySplit = (percent) => {
      const safePercent = clampPercent(Number(percent) || 50);
      const editorBasis = `calc(${safePercent}% - 14px)`;
      const previewBasis = `calc(${100 - safePercent}% - 14px)`;

      editorContainer.style.flex = `0 0 ${editorBasis}`;
      previewContainer.style.flex = `0 0 ${previewBasis}`;
      editorPreviewResizer.setAttribute(
        "aria-valuenow",
        String(Math.round(safePercent))
      );
      editorPreviewResizer.setAttribute("aria-valuemin", String(minPercent));
      editorPreviewResizer.setAttribute("aria-valuemax", String(maxPercent));

      requestAnimationFrame(notifyLayoutChanged);
    };

    const savedPercent = parseFloat(localStorage.getItem(storageKey));
    applySplit(Number.isFinite(savedPercent) ? savedPercent : 50);

    const mouseMoveHandler = (e) => {
      const rect = noteBody.getBoundingClientRect();
      if (rect.width <= 0) return;

      const percent = clampPercent(
        ((e.clientX - rect.left) / rect.width) * 100
      );
      applySplit(percent);
    };

    const mouseUpHandler = (e) => {
      noteBody.classList.remove("is-resizing");
      document.removeEventListener("mousemove", mouseMoveHandler);
      document.removeEventListener("mouseup", mouseUpHandler);

      const rect = noteBody.getBoundingClientRect();
      if (rect.width > 0) {
        const percent = clampPercent(
          ((e.clientX - rect.left) / rect.width) * 100
        );
        localStorage.setItem(storageKey, String(Math.round(percent * 10) / 10));
        applySplit(percent);
      }
    };

    editorPreviewResizer.addEventListener("mousedown", (e) => {
      if (document.body.classList.contains("preview-collapsed")) return;

      e.preventDefault();
      noteBody.classList.add("is-resizing");
      document.addEventListener("mousemove", mouseMoveHandler);
      document.addEventListener("mouseup", mouseUpHandler);
    });
  }

  // --- Initialization ---
  async function initializeApp() {
    // Initialize theme first to prevent flash of unstyled content
    if (api) {
      // Use the new robust theme listener
      api.onThemeUpdated(applyTheme);
      try {
        const initialTheme = await api.getCurrentTheme();
        applyTheme(initialTheme);
      } catch (e) {
        console.error("Failed to get initial theme", e);
        applyTheme("dark"); // Fallback
      }
    } else {
      applyTheme("dark"); // Fallback for non-electron env
    }

    initResizer();
    initEditorPreviewResizer();
    searchInput.addEventListener("input", debounce(renderTree, 300));

    // 监听全局布局变化
    window.addEventListener("resize", () => {
      if (window.pretextBridge && window.pretextBridge.isReady()) {
        window.pretextBridge.recalculateAll(window.innerWidth);
      }
    });

    // --- Custom Title Bar Listeners ---
    const isPreviewCollapsed =
      localStorage.getItem("notesPreviewCollapsed") === "true";
    updatePreviewToggleState(isPreviewCollapsed);
    setViewMode(localStorage.getItem("notesViewMode") || "split");

    previewToggleBtn.addEventListener("click", togglePreviewPanel);

    minimizeNotesBtn.addEventListener("click", () => {
      if (api) api.minimizeWindow();
    });

    maximizeNotesBtn.addEventListener("click", () => {
      if (api) api.maximizeWindow();
    });

    closeNotesBtn.addEventListener("click", () => {
      if (api?.closeWindow) {
        api.closeWindow();
      } else {
        window.close();
      }
    });

    // --- Attach Delegated Event Listeners ---
    noteList.addEventListener("click", (e) => {
      const itemElement = e.target.closest("[data-id]");
      if (itemElement) {
        // If click is on an item, delegate to the main handler
        handleListClick(e);
      } else {
        // If click is in an empty area, clear the selection
        selectedItems.clear();
        activeItemId = null;
        activeNoteId = null;
        clearNoteEditor();
        renderTree(); // Re-render to show the cleared selection
      }
    });
    noteList.addEventListener("contextmenu", handleListContextMenu);
    noteList.addEventListener("dragstart", handleListDragStart);
    noteList.addEventListener("dragover", handleListDragOver);
    noteList.addEventListener("dragleave", handleListDragLeave);
    noteList.addEventListener("drop", handleListDrop);
    noteList.addEventListener("dragend", handleListDragEnd);

    try {
      const settings = await api.loadSettings();
      currentUsername = settings?.userName || "defaultUser";
      NOTES_DIR_CACHE = await api.getNotesRootDir();
    } catch (error) {
      console.error("加载用户设置或根目录失败:", error);
    }

    // No longer need to clear collapsed state, as the default is now collapsed.
    // --- New Initialization Logic ---
    // Subscribe before the first scan so a racing external write is not missed.
    api.onLocalNotesChanged?.(() => {
      void loadNoteTree();
    });
    await loadNoteTree();

    // 2. Try to load network notes from cache for faster startup
    // 2. Try to load network notes from cache for faster startup (now returns array)
    const cachedNetworkNotes = await api.getCachedNetworkNotes();
    // Ensure it's always an array, handling both old object format and null/undefined
    networkNoteTree = Array.isArray(cachedNetworkNotes)
      ? cachedNetworkNotes
      : cachedNetworkNotes
      ? [cachedNetworkNotes]
      : [];

    // 3. Initial render with whatever we have so far
    renderTree();

    // 4. Asynchronously ask the main process to scan for fresh network notes
    api.scanNetworkNotes();

    // 5. Listen for the updated network notes to be returned
    api.onNetworkNotesScanned((freshNetworkTree) => {
      // Ensure it's always an array, handling both old object format and null/undefined
      networkNoteTree = Array.isArray(freshNetworkTree)
        ? freshNetworkTree
        : freshNetworkTree
        ? [freshNetworkTree]
        : [];
      renderTree(); // Re-render with the fresh data
    });


    api.onSharedNoteData(async (data) => {
      // Generate a robust, unique title based on date and time, as suggested.
      const now = new Date();
      const generatedTitleSuffix = `.${String(now.getMilliseconds()).padStart(
        3,
        "0"
      )}`;
      const generatedTitle = `分享笔记 ${now.getFullYear()}-${String(
        now.getMonth() + 1
      ).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(
        now.getHours()
      ).padStart(2, "0")}.${String(now.getMinutes()).padStart(2, "0")}.${String(
        now.getSeconds()
      ).padStart(2, "0")}`;

      // Prepend the original title to the content for context.
      const finalContent = data.title
        ? `# ${data.title}\n\n${data.content || ""}`
        : data.content || "";

      const newNoteData = {
        title: `${generatedTitle}${generatedTitleSuffix}`, // Keep assistant note filenames unique under burst writes
        content: finalContent,
        username: currentUsername,
        timestamp: Date.now(),
        directoryPath: await api.getNotesRootDir(), // Create in root by default
      };

      const result = await api.writeTxtNote(newNoteData);
      if (result.success) {
        await loadNoteTree();
        // Activate the new note
        activeItemId = result.id;
        activeNoteId = result.id;
        selectNote(result.id, result.filePath);
        renderTree();
      } else {
        console.error(
          "Failed to create new note from shared content:",
          result.error
        );
      }
    });

    if (api?.windowReady) {
      api.windowReady("notes");
    }
  }

  // --- Paste Image Logic ---
  noteContentInput.addEventListener("paste", async (event) => {
    const items = (event.clipboardData || window.clipboardData).items;
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        event.preventDefault();
        await insertImageFile(item.getAsFile());
        return;
      }
    }
  });

  initializeApp();
});
