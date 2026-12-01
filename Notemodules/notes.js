import { createDocumentContentSurface } from '../modules/renderer/documentContentSurface.js';
const api = window.utilityAPI || window.electronAPI;

document.addEventListener("DOMContentLoaded", async () => {
  // --- DOM Element References ---
  const noteList = document.getElementById("noteList");
  const rootReturnBtn = document.getElementById("rootReturnBtn");
  const rootCountBadge = document.getElementById("rootCountBadge");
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
  const previewSurface = createDocumentContentSurface({ root: previewContentDiv, parser: window.marked, animationIslands: true,
    sanitize: (html, options) => window.DOMPurify.sanitize(html, options) });
  window.addEventListener('pagehide', () => previewSurface.dispose(), { once: true });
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

  // --- Gallery & Navigation Elements ---
  const galleryView = document.getElementById("galleryView");
  const editorView = document.getElementById("editorView");
  const galleryBreadcrumb = document.getElementById("galleryBreadcrumb");
  const galleryTitle = document.getElementById("galleryTitle");
  const galleryMeta = document.getElementById("galleryMeta");
  const subfolderStrip = document.getElementById("subfolderStrip");
  const noteCardGrid = document.getElementById("noteCardGrid");
  const backToGalleryBtn = document.getElementById("backToGalleryBtn");
  const backToGalleryLabel = document.getElementById("backToGalleryLabel");
  const sidebarTagList = document.getElementById("sidebarTagList");

  // --- Cover & Zen Mode Elements ---
  const editorCoverBox = document.getElementById("editorCoverBox");
  const editorCoverMedia = document.getElementById("editorCoverMedia");
  const changeCoverInlineBtn = document.getElementById("changeCoverInlineBtn");
  const removeCoverInlineBtn = document.getElementById("removeCoverInlineBtn");
  const addCoverSubtleBtn = document.getElementById("addCoverSubtleBtn");
  const openCoverModalBtn = document.getElementById("openCoverModalBtn");
  const coverSyntaxBadge = document.getElementById("coverSyntaxBadge");
  const coverModalBackdrop = document.getElementById("coverModalBackdrop");
  const closeCoverModalBtn = document.getElementById("closeCoverModalBtn");
  const coverPickerGrid = document.getElementById("coverPickerGrid");
  const uploadCoverBtn = document.getElementById("uploadCoverBtn");
  const coverFileInput = document.getElementById("coverFileInput");
  const clearCoverModalBtn = document.getElementById("clearCoverModalBtn");

  const zenFontBtn = document.getElementById("zenFontBtn");
  const zenFontLabel = document.getElementById("zenFontLabel");
  const zenPaperBtn = document.getElementById("zenPaperBtn");
  const zenPaperLabel = document.getElementById("zenPaperLabel");
  const zenWidthBtn = document.getElementById("zenWidthBtn");
  const zenWidthLabel = document.getElementById("zenWidthLabel");
  const zenCoverToggleBtn = document.getElementById("zenCoverToggleBtn");
  const zenCoverToggleLabel = document.getElementById("zenCoverToggleLabel");
  const editorFooterStats = document.getElementById("editorFooterStats");
  const floatingToolbar = document.getElementById("floatingToolbar");

  // --- Search & Toolbar Elements ---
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
  const editorContextSelectAll = document.getElementById("editor-context-select-all");
  const helpBtn = document.getElementById("helpBtn");
  const noteScopeFilter = document.getElementById("noteScopeFilter");
  const noteTagFilter = document.getElementById("noteTagFilter");
  const noteSortSelect = document.getElementById("noteSortSelect");
  const galleryLayoutButtons = Array.from(
    document.querySelectorAll("[data-gallery-layout]")
  );
  const noteTemplateSelect = document.getElementById("noteTemplateSelect");
  const insertImageBtn = document.getElementById("insertImageBtn");
  const imageFileInput = document.getElementById("imageFileInput");
  const viewModeButtons = Array.from(document.querySelectorAll("[data-view-mode]"));
  const markdownToolbarButtons = Array.from(
    document.querySelectorAll("[data-markdown-action]")
  );

  // --- Custom Title Bar Elements ---
  const previewToggleBtn = document.getElementById("preview-toggle-btn");
  const minimizeNotesBtn = document.getElementById("minimize-notes-btn");
  const maximizeNotesBtn = document.getElementById("maximize-notes-btn");
  const closeNotesBtn = document.getElementById("close-notes-btn");

  // --- State Management ---
  let localNoteTree = [];
  let networkNoteTree = [];
  let activeNoteId = null;
  let editorBase = null;
  let diskConflict = false;
  let treeLoadSequence = 0;
  let savingNote = false;
  let reconcileAfterSave = false;
  let saveRequested = null;
  let activeItemId = null;
  let selectedItems = new Set();
  let currentUsername = "defaultUser";
  const NOTES_STATE_KEYS = {
    lastActiveNoteId: "lastActiveNoteId",
    stageView: "notesStageView",
    currentFolderId: "notesCurrentFolderId",
    expandedFolders: "notesExpandedFolders",
    sidebarWidth: "notesSidebarWidth",
    scopeFilter: "notesScopeFilter",
    tagFilter: "notesTagFilter",
    sortMode: "notesSortMode",
    searchQuery: "notesSearchQuery",
    scrollState: "notesScrollState",
    galleryLayout: "notesGalleryLayout",
  };
  let expandedFolders = loadExpandedFolders();
  let galleryLayout = loadGalleryLayout();
  let pendingRestoreNoteId =
    localStorage.getItem(NOTES_STATE_KEYS.lastActiveNoteId) || null;
  let pendingRestoreFolderId =
    localStorage.getItem(NOTES_STATE_KEYS.currentFolderId) || null;
  let pendingRestoreStage =
    localStorage.getItem(NOTES_STATE_KEYS.stageView) || "gallery";
  let pendingRestoreTagFilter =
    localStorage.getItem(NOTES_STATE_KEYS.tagFilter) || "";
  let pendingScrollRestore = loadScrollState();
  let currentFolderId = null; // null = 根目录; string = 文件夹 id
  let currentStageView = "gallery"; // 'gallery' | 'editor'
  let galleryRenderKey = null;
  let coverModalTargetNoteId = null;
  let wasSelectionListenerActive = false;
  let NOTES_DIR_CACHE = null;

  const sidebarScrollEl = document.querySelector(".sidebar-scroll");
  const galleryScrollEl = document.querySelector(".gallery-scroll");
  const editorScrollEl = document.querySelector(".editor-scroll-surface");

  function loadExpandedFolders() {
    try {
      const raw = localStorage.getItem(NOTES_STATE_KEYS.expandedFolders);
      const parsed = raw ? JSON.parse(raw) : [];
      return new Set(
        Array.isArray(parsed)
          ? parsed.filter((id) => typeof id === "string" && id)
          : []
      );
    } catch {
      return new Set();
    }
  }

  function saveExpandedFolders() {
    try {
      localStorage.setItem(
        NOTES_STATE_KEYS.expandedFolders,
        JSON.stringify([...expandedFolders])
      );
    } catch {
      return;
    }
  }

  function saveCurrentFolderState() {
    try {
      if (currentFolderId) {
        localStorage.setItem(NOTES_STATE_KEYS.currentFolderId, currentFolderId);
      } else {
        localStorage.removeItem(NOTES_STATE_KEYS.currentFolderId);
      }
    } catch {
      return;
    }
  }

  function loadScrollState() {
    try {
      const raw = localStorage.getItem(NOTES_STATE_KEYS.scrollState);
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  function saveScrollState() {
    try {
      localStorage.setItem(
        NOTES_STATE_KEYS.scrollState,
        JSON.stringify({
          noteId: activeNoteId || null,
          folderId: currentFolderId || null,
          sidebar: sidebarScrollEl?.scrollTop || 0,
          gallery: galleryScrollEl?.scrollTop || 0,
          editorSurface: editorScrollEl?.scrollTop || 0,
          editor: noteContentInput?.scrollTop || 0,
          preview: previewContentDiv?.scrollTop || 0,
        })
      );
    } catch {
      return;
    }
  }

  function loadGalleryLayout() {
    try {
      return localStorage.getItem(NOTES_STATE_KEYS.galleryLayout) === "list"
        ? "list"
        : "card";
    } catch {
      return "card";
    }
  }

  function setGalleryLayout(layout, { persist = true } = {}) {
    galleryLayout = layout === "list" ? "list" : "card";
    noteCardGrid.classList.toggle("list-layout", galleryLayout === "list");
    noteCardGrid.dataset.layout = galleryLayout;
    galleryLayoutButtons.forEach((btn) => {
      const active = btn.dataset.galleryLayout === galleryLayout;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    if (persist) {
      try {
        localStorage.setItem(NOTES_STATE_KEYS.galleryLayout, galleryLayout);
      } catch {
        return;
      }
    }
  }

  function restoreFilterControls() {
    const savedScope = localStorage.getItem(NOTES_STATE_KEYS.scopeFilter);
    if (
      savedScope &&
      Array.from(noteScopeFilter.options).some(
        (opt) => opt.value === savedScope
      )
    ) {
      noteScopeFilter.value = savedScope;
    }
    const savedSort = localStorage.getItem(NOTES_STATE_KEYS.sortMode);
    if (
      savedSort &&
      Array.from(noteSortSelect.options).some((opt) => opt.value === savedSort)
    ) {
      noteSortSelect.value = savedSort;
    }
    const savedQuery = localStorage.getItem(NOTES_STATE_KEYS.searchQuery);
    if (typeof savedQuery === "string" && savedQuery) {
      searchInput.value = savedQuery;
    }
    setGalleryLayout(loadGalleryLayout(), { persist: false });
  }

  function restoreScrollPositions(restoredNoteId) {
    if (!pendingScrollRestore) return;
    const saved = pendingScrollRestore;
    if (sidebarScrollEl && typeof saved.sidebar === "number" && saved.sidebar > 0) {
      requestAnimationFrame(() => {
        sidebarScrollEl.scrollTop = saved.sidebar;
      });
    }
    if (
      galleryScrollEl &&
      currentStageView === "gallery" &&
      (saved.folderId || null) === (currentFolderId || null) &&
      typeof saved.gallery === "number" &&
      saved.gallery > 0
    ) {
      requestAnimationFrame(() => {
        galleryScrollEl.scrollTop = saved.gallery;
      });
    }
    if (restoredNoteId && saved.noteId === restoredNoteId) {
      if (editorScrollEl && typeof saved.editorSurface === "number" && saved.editorSurface > 0) {
        requestAnimationFrame(() => {
          editorScrollEl.scrollTop = saved.editorSurface;
        });
      }
      if (typeof saved.editor === "number" && saved.editor > 0) {
        requestAnimationFrame(() => {
          noteContentInput.scrollTop = saved.editor;
        });
      }
      if (typeof saved.preview === "number" && saved.preview > 0) {
        setTimeout(() => {
          requestAnimationFrame(() => {
            if (activeNoteId === restoredNoteId) {
              previewContentDiv.scrollTop = saved.preview;
            }
          });
        }, 0);
      }
    }
    pendingScrollRestore = null;
  }

  async function restoreLastNotesSession({ finalizeMissing = false } = {}) {
    const combinedTree = getCombinedTree();
    let folderWaiting = false;

    if (pendingRestoreFolderId) {
      const folder = findItemById(combinedTree, pendingRestoreFolderId);
      if (folder && folder.type === "folder") {
        currentFolderId = folder.id;
        pendingRestoreFolderId = null;
        if (pendingRestoreStage !== "editor") {
          activeItemId = folder.id;
          selectedItems.clear();
          selectedItems.add(folder.id);
        }
        refreshDirectoryData();
      } else if (finalizeMissing) {
        pendingRestoreFolderId = null;
        saveCurrentFolderState();
      } else {
        folderWaiting = true;
      }
    }

    if (pendingRestoreNoteId && !activeNoteId) {
      const targetId = pendingRestoreNoteId;
      const item = findItemById(combinedTree, targetId);
      if (item && item.type === "note") {
        pendingRestoreNoteId = null;
        selectedItems.clear();
        selectedItems.add(item.id);
        activeItemId = item.id;
        await selectNote(item.id, item.path);
        if (pendingRestoreStage === "editor") {
          switchStageView("editor");
        } else {
          updateSelectionVisuals();
        }
        restoreScrollPositions(item.id);
        return true;
      }
      if (finalizeMissing) {
        pendingRestoreNoteId = null;
        localStorage.removeItem(NOTES_STATE_KEYS.lastActiveNoteId);
      } else {
        return false;
      }
    }

    if (!folderWaiting && (finalizeMissing || !pendingRestoreNoteId)) {
      restoreScrollPositions(activeNoteId);
    }
    return false;
  }

  let dragState = {
    sourceIds: null,
    lastDragOverElement: null,
    lastDragOverVisualElement: null,
    dropAction: null,
    rafId: null,
    autoScrollFrameId: null,
    pendingDragOverEvent: null,
    lastPointer: null,
  };

  // --- Minimalist Hairline SVG Icons ---
  const FOLDER_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="item-icon"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>`;
  const CLOUD_FOLDER_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="item-icon"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>`;
  const TOGGLE_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" class="folder-toggle"><path d="m6 9 6 6 6-6"/></svg>`;

  // --- Cover Presets (Scheme A: <!-- cover: ... -->) ---
  // Trusted static artwork only. Single-quoted URLs also fit the card's HTML style attribute.
  function coverPreset(id, label, from, to, motif) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="128" viewBox="0 0 240 128"><g fill="none" stroke="#fff" stroke-opacity=".35" stroke-width="1.1" stroke-linejoin="round" stroke-linecap="round">${motif}</g></svg>`;
    const art = encodeURIComponent(svg).replace(/'/g, '%27');
    return { id, label, syntax: `preset://${id}`, css: `url('data:image/svg+xml,${art}') right center / auto 100% repeat-x, linear-gradient(115deg, ${from}, ${to})` };
  }

  const COVER_PRESETS = [
    coverPreset('mist-slate', '雾蓝山岚', '#718fa2', '#94acb8', '<path d="M0 87Q17 82 43 63T89 62Q111 69 133 45T180 43Q203 66 240 87M0 99Q31 84 61 85T122 72T177 65T240 99M20 106h36m111-28h28"/>'),
    coverPreset('warm-sand', '暖砂宣纸', '#b19b81', '#cbbba4', '<path d="M9 26l26-3m7 1l8-1m20 26l34-5m22-22l19-3m22 66l37-6M31 94l19-2m30 22l29-5m68-77l28-4m8 77l16-3M52 62l10 2m60 17l22 2"/>'),
    coverPreset('dusk-violet', '暮霭星紫', '#877d9e', '#a69ab6', '<path stroke-opacity=".24" d="m42 71 37-30 35 12 40-28 49 14"/><path d="m79 36 1 4 4 1-4 1-1 4-1-4-4-1 4-1zm75-15v8m-4-4h8"/><g fill="white" fill-opacity=".5" stroke="none"><circle cx="42" cy="71" r="1.6"/><circle cx="114" cy="53" r="1.6"/><circle cx="203" cy="39" r="1.6"/><circle cx="183" cy="92" r="1"/></g>'),
    coverPreset('sage-paper', '松烟青绿', '#779489', '#9ab2a2', '<path d="M132 121q23-44 77-91m-61 65-6-23m6 23 24-8m-11-10-4-22m4 22 24-8m-10-7-2-20m2 20 21-8m-9-5 1-17m-1 17 18-6"/>'),
    coverPreset('ink-wash', '淡墨素影', '#737e88', '#98a1a7', '<path d="M0 81q28-12 59 0t61 0 60 0 60 0M0 88q28-10 59 0t61 0 60 0 60 0M0 97q28-7 59 0t61 0 60 0 60 0"/><circle cx="174" cy="47" r="13"/>'),
    coverPreset('amber-clay', '秋陶暮光', '#b68874', '#caa28b', '<path d="M113 93a40 40 0 0 1 80 0m-74 0a34 34 0 0 1 68 0m-62 0a28 28 0 0 1 56 0M86 98h127m-109 6h77m-43-60-2-6m18 4v-7m16 10 3-6"/>'),
  ];

  const COVER_COMMENT_RE = /^<!--\s*cover:\s*([^>]+?)\s*-->\s*(?:\r?\n)?/im;

  function parseCoverFromContent(content) {
    const match = String(content || "").match(COVER_COMMENT_RE);
    return match ? match[1].trim() : null;
  }

  function stripCoverComment(content) {
    return String(content || "").replace(COVER_COMMENT_RE, "");
  }

  function setCoverInContent(content, coverValue) {
    const clean = stripCoverComment(content).replace(/^\r?\n/, "");
    if (!coverValue) return clean;
    return `<!-- cover: ${coverValue} -->\n${clean}`;
  }

  function resolveCoverVisual(coverValue) {
    if (!coverValue) return null;
    if (coverValue.startsWith("preset://")) {
      const presetId = coverValue.slice("preset://".length).trim();
      const found = COVER_PRESETS.find((p) => p.id === presetId);
      if (found) return { type: "preset", css: found.css, label: found.label, raw: coverValue };
    }
    let src = coverValue;
    if (!/^(?:https?:|data:|file:|blob:)/i.test(src)) {
      if (/^[a-zA-Z]:[\\/]/.test(src) || src.startsWith("/")) {
        src = `file://${src.replace(/\\/g, "/")}`;
      }
    } else if (src.startsWith("file://")) {
      src = `file://${src.slice(7).replace(/\\/g, "/")}`;
    }
    return { type: "image", src, raw: coverValue };
  }

  // --- Stage & View Mode Management ---
  function syncZenModeClass() {
    const currentViewMode = document.body.dataset.noteViewMode || "split";
    const isZen = currentStageView === "editor" && currentViewMode === "editor";
    document.body.classList.toggle("zen-mode", isZen);
  }

  function switchStageView(stage) {
    currentStageView = stage === "editor" ? "editor" : "gallery";
    try {
      localStorage.setItem(NOTES_STATE_KEYS.stageView, currentStageView);
    } catch {
      return;
    }
    galleryView.hidden = currentStageView !== "gallery";
    editorView.hidden = currentStageView !== "editor";
    hideFloatingToolbar();
    syncZenModeClass();

    if (currentStageView === "gallery") {
      renderGallery();
      updateSelectionVisuals();
    } else {
      const folder = currentFolderId && findItemById(getCombinedTree(), currentFolderId);
      backToGalleryLabel.textContent = `返回「${getFolderDisplayTitle(folder)}」`;
      updateEditorCoverDisplay();
      updateEditorStats();
    }

    if (window.pretextBridge && window.pretextBridge.isReady()) {
      requestAnimationFrame(() =>
        window.pretextBridge.recalculateAll(window.innerWidth)
      );
    }
  }

  function updatePreviewToggleState(isPreviewCollapsed) {
    const label = isPreviewCollapsed ? "打开分屏预览" : "切换纯写作模式";
    previewToggleBtn.classList.toggle("is-collapsed", isPreviewCollapsed);
    previewToggleBtn.title = label;
    previewToggleBtn.setAttribute("aria-label", label);
    previewToggleBtn.setAttribute("aria-pressed", String(isPreviewCollapsed));
  }

  function togglePreviewPanel() {
    const currentMode = document.body.dataset.noteViewMode || "split";
    if (currentStageView === "gallery") {
      if (activeNoteId) switchStageView("editor");
      return;
    }
    setViewMode(currentMode === "editor" ? "split" : "editor");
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

    updatePreviewToggleState(normalizedMode === "editor");

    hideFloatingToolbar();
    syncZenModeClass();

    if (normalizedMode === "editor" && currentStageView === "editor") {
      noteContentInput.focus();
    }

    requestAnimationFrame(() => {
      if (window.pretextBridge?.isReady()) {
        window.pretextBridge.recalculateAll(window.innerWidth);
      }
    });
  }

  // --- Zen Mode Preferences ---
  const ZEN_WIDTHS = [
    { cls: "zen-width-narrow", label: "窄版心" },
    { cls: "zen-width-medium", label: "适中版心" },
    { cls: "zen-width-wide", label: "宽版心" },
  ];

  let zenSerif = localStorage.getItem("notesZenSerif") === "true";
  let zenSolid = localStorage.getItem("notesZenSolid") === "true";
  let zenHideCover = localStorage.getItem("notesZenHideCover") === "true";
  let zenWidthIdx = Number(localStorage.getItem("notesZenWidthIdx") || 1);
  if (!Number.isInteger(zenWidthIdx) || zenWidthIdx < 0 || zenWidthIdx > 2) {
    zenWidthIdx = 1;
  }

  function applyZenPreferences() {
    document.body.classList.toggle("zen-font-serif", zenSerif);
    zenFontLabel.textContent = zenSerif ? "现代无衬线" : "书卷衬线";

    document.body.classList.toggle("zen-solid", zenSolid);
    zenPaperLabel.textContent = zenSolid ? "透壁纸磨砂" : "纯纸面";

    document.body.classList.toggle("zen-hide-cover", zenHideCover);
    zenCoverToggleLabel.textContent = zenHideCover ? "显示头图" : "隐藏头图";

    ZEN_WIDTHS.forEach((w, idx) => {
      document.body.classList.toggle(w.cls, idx === zenWidthIdx);
    });
    zenWidthLabel.textContent = ZEN_WIDTHS[zenWidthIdx].label;
  }

  applyZenPreferences();

  zenFontBtn.addEventListener("click", () => {
    zenSerif = !zenSerif;
    localStorage.setItem("notesZenSerif", String(zenSerif));
    applyZenPreferences();
  });

  zenPaperBtn.addEventListener("click", () => {
    zenSolid = !zenSolid;
    localStorage.setItem("notesZenSolid", String(zenSolid));
    applyZenPreferences();
  });

  zenWidthBtn.addEventListener("click", () => {
    zenWidthIdx = (zenWidthIdx + 1) % ZEN_WIDTHS.length;
    localStorage.setItem("notesZenWidthIdx", String(zenWidthIdx));
    applyZenPreferences();
  });

  zenCoverToggleBtn.addEventListener("click", () => {
    zenHideCover = !zenHideCover;
    localStorage.setItem("notesZenHideCover", String(zenHideCover));
    applyZenPreferences();
  });

  // --- Debounce & Utility Functions ---
  const debounce = (func, delay) => {
    let timeout;
    return (...args) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => func.apply(this, args), delay);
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

  function escapeHtml(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  // --- Confirmation Modal Logic ---
  function showConfirmationModal(title, message) {
    return new Promise((resolve) => {
      modalTitle.textContent = title;
      modalMessage.innerHTML = message;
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
  function applyTheme(theme) {
    const currentTheme = theme || "dark";
    const highlightThemeStyle = document.getElementById("highlight-theme-style");
    document.body.classList.toggle("light-theme", currentTheme === "light");
    if (highlightThemeStyle) {
      highlightThemeStyle.href =
        currentTheme === "light"
          ? "../vendor/atom-one-light.min.css"
          : "../vendor/atom-one-dark.min.css";
    }
  }

  // --- Markdown & Preview Rendering ---
  async function renderMarkdown(markdown) {
    const markdownWithoutCover = stripCoverComment(markdown);
    const source = markdownWithoutCover.replace(/!\[(.*?)\]\(file:\/\/([^)]+)\)/g,
      (_match, alt, url) => `![${alt}](file://${url.replace(/\\/g, "/")})`);
    try {
      const isCurrent = previewSurface.mount(source);
      previewSurface.renderDiagrams(isCurrent);
      previewContentDiv.querySelectorAll('pre code').forEach(previewSurface.highlightCode);
      addCopyButtonsToCodeBlocks();
      makeImagesClickable();
      await previewSurface.renderMath(isCurrent);
      if (!isCurrent()) return;
    } catch (error) {
      console.error('[Notes] Preview render failed', error);
      return;
    }
    if (
      window.pretextBridge &&
      window.pretextBridge.isReady() &&
      activeNoteId
    ) {
      const previewWidth = previewContentDiv.offsetWidth || 500;
      window.pretextBridge.estimateHeight(
        "note-" + activeNoteId,
        markdownWithoutCover,
        "note",
        previewWidth
      );
    }
  }

  function addCopyButtonsToCodeBlocks() {
        previewContentDiv.querySelectorAll("pre > code").forEach((block) => {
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
      if (!block.classList.contains('language-html') && !/^\s*(?:<!doctype\s+html\b|<html[\s>])/i.test(block.textContent)) return;
      const play = document.createElement('button');
      play.type = 'button';
      play.className = 'note-html-play';
      play.title = '播放 HTML';
      play.setAttribute('aria-label', play.title);
      play.textContent = '▶';
      preElement.append(play);
      play.addEventListener('click', () => {
        const panel = document.createElement('div');
        panel.className = 'note-html-panel';
        const frame = document.createElement('iframe');
        frame.title = 'HTML 播放预览';
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.srcdoc = block.textContent;
        const back = document.createElement('button');
        back.type = 'button';
        back.textContent = '‹ 返回代码';
        back.addEventListener('click', () => {
          panel.replaceWith(preElement);
          play.focus();
        });
        panel.append(back, frame);
        preElement.replaceWith(panel);
        back.focus({ preventScroll: true });
      });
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
    }
  }

  function makeImagesClickable() {
    previewContentDiv.querySelectorAll("img").forEach((img) => {
      const imageUrl = (img.getAttribute("src") || img.src || "").trim();
      if (!imageUrl) return;
      img.style.cursor = "zoom-in";
      img.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const currentUrl = (img.getAttribute("src") || img.src || "").trim();
        if (!currentUrl) return;
        const imageTitle = img.getAttribute("alt") || "图片预览";
        openNoteImageInViewer(currentUrl, imageTitle);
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
      if (currentFolderId && !findItemById(getCombinedTree(), currentFolderId)) {
        if (!pendingRestoreFolderId) {
          currentFolderId = null;
          saveCurrentFolderState();
        }
      }
      refreshDirectoryData();
      if (savingNote) {
        reconcileAfterSave = true;
        return;
      }
      const item = activeNoteId && findItemById(getCombinedTree(), activeNoteId);
      if (!editorBase || editorBase.id !== activeNoteId) {
        if (item && currentStageView === "editor") selectNote(item.id, item.path);
        else if (!item && !pendingRestoreNoteId) clearNoteEditor();
        return;
      }
      const sameRevision =
        item &&
        item.revision === editorBase.revision &&
        item.title === editorBase.title &&
        item.content === editorBase.content;
      if (sameRevision && !diskConflict) return;
      if (diskConflict || editorIsDirty()) showDiskConflict(item || null);
      else if (item) selectNote(item.id, item.path, true);
      else clearNoteEditor();
    } catch (error) {
      console.error("加载笔记树时发生异常:", error);
    }
  }

  function editorIsDirty() {
    return (
      editorBase &&
      (editorBase.title !== noteTitleInput.value ||
        editorBase.content !== noteContentInput.value)
    );
  }

  function showDiskConflict(note) {
    cancelAutoSave();
    diskConflict = true;
    diskConflictMessage.textContent =
      note === undefined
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

  function stripMarkdownForExcerpt(content) {
    return stripCoverComment(content)
      .replace(/^\s*标签[：:].*$/gm, "")
      .replace(/```[\s\S]*?```/g, "[代码块]")
      .replace(/!\[[^\]]*\]\([^)]+\)/g, "[图片]")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/^>\s+/gm, "")
      .replace(/[*_`~]/g, "")
      .replace(/\n{2,}/g, " ")
      .replace(/\n/g, " ")
      .trim();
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
    const matchesTag = !noteTagFilter.value || tags.includes(noteTagFilter.value);
    return matchesQuery && matchesTag;
  }

  function sortItems(items, sortMode) {
    if (sortMode === "custom") return [...items];
    return [...items].sort((a, b) => {
      if (sortMode === "title") {
        return (a.name || a.title || "").localeCompare(
          b.name || b.title || "",
          "zh-CN"
        );
      }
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
        if (item.type === "note") {
          getTagsForNote(item).forEach((tag) => tags.add(tag));
        }
        if (item.type === "folder") collect(item.children || []);
      });
    collect(getCombinedTree());
    return [...tags].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }

  function refreshTagFilterOptions() {
    const selectedTag = pendingRestoreTagFilter || noteTagFilter.value;
    const tags = getAvailableTags();
    noteTagFilter.replaceChildren(new Option("全部标签", ""));
    tags.forEach((tag) => noteTagFilter.add(new Option(`#${tag}`, tag)));
    if (tags.includes(selectedTag)) {
      noteTagFilter.value = selectedTag;
      pendingRestoreTagFilter = "";
    } else {
      noteTagFilter.value = "";
    }

    sidebarTagList.innerHTML = "";
    const makeChip = (label, val) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `tag-chip ${noteTagFilter.value === val ? "active" : ""}`;
      btn.textContent = label;
      btn.addEventListener("click", () => {
        pendingRestoreTagFilter = "";
        noteTagFilter.value = noteTagFilter.value === val ? "" : val;
        localStorage.setItem(NOTES_STATE_KEYS.tagFilter, noteTagFilter.value);
        refreshTagFilterOptions();
        switchStageView("gallery");
      });
      return btn;
    };
    sidebarTagList.appendChild(makeChip("全部", ""));
    tags.forEach((tag) => sidebarTagList.appendChild(makeChip(`#${tag}`, tag)));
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

  function findFolderChain(tree, targetId, trail = []) {
    for (const item of tree) {
      if (item.type === "folder") {
        const nextTrail = [...trail, item];
        if (item.id === targetId) return nextTrail;
        if (item.children) {
          const found = findFolderChain(item.children, targetId, nextTrail);
          if (found) return found;
        }
      }
    }
    return null;
  }

  function isCloudItem(id) {
    if (!networkNoteTree || networkNoteTree.length === 0) return false;
    return findItemById(networkNoteTree, id) !== null;
  }

  function countDirectNotesInFolder(folderItem) {
    if (!folderItem || !Array.isArray(folderItem.children)) return 0;
    return folderItem.children.filter((c) => c.type === "note").length;
  }

  // --- Left Sidebar Rendering (Folders Only) ---
  function renderTree() {
    noteList.innerHTML = "";
    const rootDirectNotesCount = localNoteTree.filter((i) => i.type === "note").length;
    rootCountBadge.textContent = String(rootDirectNotesCount);
    rootReturnBtn.classList.toggle("active", currentFolderId === null);

    const scope = noteScopeFilter.value;
    const groups = [
      { key: "local", title: "本地文件夹", tree: localNoteTree },
      { key: "network", title: "网络与记忆", tree: networkNoteTree },
    ].filter((group) => scope === "all" || scope === group.key);

    const fragment = document.createDocumentFragment();
    groups.forEach((group) => {
      const foldersOnly = group.tree.filter((item) => item.type === "folder");
      const section = document.createElement("li");
      section.className = "note-source-group";
      section.dataset.source = group.key;

      const heading = document.createElement("div");
      heading.className = "note-source-heading";
      heading.textContent = group.title;
      section.appendChild(heading);

      if (foldersOnly.length > 0) {
        const groupList = document.createElement("ul");
        groupList.className = "note-source-content";
        foldersOnly.forEach((folder) =>
          groupList.appendChild(createFolderTreeElement(folder))
        );
        section.appendChild(groupList);
      } else {
        const empty = document.createElement("p");
        empty.className = "note-source-empty";
        empty.textContent = "暂无文件夹";
        section.appendChild(empty);
      }

      fragment.appendChild(section);
    });
    noteList.appendChild(fragment);
  }

  function createFolderTreeElement(item) {
    const li = document.createElement("li");
    li.dataset.id = item.id;
    li.dataset.path = item.path;
    li.dataset.type = "folder";
    li.className = "folder-item";
    li.setAttribute("draggable", true);

    const childFolders = (item.children || []).filter((c) => c.type === "folder");
    const hasSubfolders = childFolders.length > 0;
    const isCollapsed = !expandedFolders.has(item.id);

    const folderHeader = document.createElement("div");
    folderHeader.className = "folder-header-row";
    let displayName = item.name || item.title;
    let icon = FOLDER_ICON;

    if (isCloudItem(item.id) && displayName.includes("dailynote")) {
      displayName = "VCP核心记忆库";
      icon = CLOUD_FOLDER_ICON;
      folderHeader.classList.add("dailynote-folder");
    }

    const toggleHtml = hasSubfolders
      ? TOGGLE_ICON
      : `<span style="width:14px;flex-shrink:0;"></span>`;
    const directCount = countDirectNotesInFolder(item);

    folderHeader.innerHTML = `${toggleHtml} ${icon} <span class="item-name">${escapeHtml(
      displayName
    )}</span> <span class="count-pill">${directCount}</span>`;

    const toggleEl = folderHeader.querySelector(".folder-toggle");
    if (toggleEl) {
      toggleEl.classList.toggle("collapsed", isCollapsed);
    }

    if (selectedItems.has(item.id)) folderHeader.classList.add("selected");
    if (currentFolderId === item.id) folderHeader.classList.add("active");

    li.appendChild(folderHeader);

    if (hasSubfolders) {
      const childrenUl = document.createElement("ul");
      childrenUl.className = "folder-content";
      childrenUl.classList.toggle("collapsed", isCollapsed);
      if (!isCollapsed) {
        childFolders.forEach((child) =>
          childrenUl.appendChild(createFolderTreeElement(child))
        );
      }
      li.appendChild(childrenUl);
    }

    return li;
  }

  function toggleFolder(folderId) {
    if (expandedFolders.has(folderId)) {
      expandedFolders.delete(folderId);
    } else {
      expandedFolders.add(folderId);
    }
    saveExpandedFolders();
    renderTree();
  }

  function updateSelectionVisuals() {
    noteList.querySelectorAll(".selected, .active").forEach((el) => {
      el.classList.remove("selected", "active");
    });
    noteCardGrid.querySelectorAll(".note-card.selected").forEach((el) => {
      el.classList.remove("selected");
    });

    rootReturnBtn.classList.toggle("active", currentFolderId === null);

    selectedItems.forEach((id) => {
      const folderLi = noteList.querySelector(`li[data-id="${CSS.escape(id)}"]`);
      const header = folderLi?.querySelector(":scope > .folder-header-row");
      if (header) header.classList.add("selected");

      const card = noteCardGrid.querySelector(`.note-card[data-id="${CSS.escape(id)}"]`);
      if (card) card.classList.add("selected");
    });

    if (currentFolderId) {
      const activeLi = noteList.querySelector(
        `li[data-id="${CSS.escape(currentFolderId)}"]`
      );
      const header = activeLi?.querySelector(":scope > .folder-header-row");
      if (header) header.classList.add("active");
    }
  }

  // --- Right Card Gallery Rendering (Current Directory Only) ---
  function getCurrentDirectoryItems() {
    const scope = noteScopeFilter.value;
    if (!currentFolderId) {
      let items = [];
      if (scope !== "network") items = items.concat(localNoteTree);
      if (scope !== "local") items = items.concat(networkNoteTree);
      return items;
    }
    const folder = findItemById(getCombinedTree(), currentFolderId);
    return folder && Array.isArray(folder.children) ? folder.children : [];
  }

  function getFolderDisplayTitle(folder) {
    if (!folder) return "根目录";
    const rawName = folder.name || folder.title || "未命名目录";
    if (isCloudItem(folder.id) && rawName.includes("dailynote")) {
      return "VCP核心记忆库";
    }
    return rawName;
  }

  function refreshDirectoryData() {
    galleryRenderKey = null;
    refreshTagFilterOptions();
    renderTree();
    if (currentStageView === "gallery") {
      renderGallery();
    } else {
      const folder = currentFolderId && findItemById(getCombinedTree(), currentFolderId);
      backToGalleryLabel.textContent = `返回「${getFolderDisplayTitle(folder)}」`;
    }
  }

  function renderGallery() {
    if (currentStageView !== "gallery") return;
    const query = searchInput.value.trim().toLowerCase();
    const sortMode = noteSortSelect.value;
    const key = JSON.stringify([currentFolderId, noteScopeFilter.value, noteTagFilter.value, sortMode, query]);
    if (key === galleryRenderKey) return;

    // Breadcrumb
    galleryBreadcrumb.innerHTML = "";
    const rootCrumb = document.createElement("button");
    rootCrumb.type = "button";
    rootCrumb.className = "breadcrumb-link";
    rootCrumb.textContent = "根目录";
    rootCrumb.addEventListener("click", () => navigateToFolder(null));
    galleryBreadcrumb.appendChild(rootCrumb);

    const activeFolder = currentFolderId
      ? findItemById(getCombinedTree(), currentFolderId)
      : null;

    if (activeFolder) {
      const chain = findFolderChain(getCombinedTree(), currentFolderId) || [activeFolder];
      chain.forEach((f) => {
        const sep = document.createElement("span");
        sep.textContent = "/";
        galleryBreadcrumb.appendChild(sep);

        const crumbBtn = document.createElement("button");
        crumbBtn.type = "button";
        crumbBtn.className = "breadcrumb-link";
        crumbBtn.textContent = getFolderDisplayTitle(f);
        crumbBtn.addEventListener("click", () => navigateToFolder(f.id));
        galleryBreadcrumb.appendChild(crumbBtn);
      });
    }

    const dirTitle = activeFolder ? getFolderDisplayTitle(activeFolder) : "根目录";
    galleryTitle.textContent = dirTitle;
    backToGalleryLabel.textContent = `返回「${dirTitle}」`;

    const currentItems = getCurrentDirectoryItems();
    const directSubfolders = currentItems.filter((item) => item.type === "folder");
    const directNotes = sortItems(
      currentItems.filter((item) => matchesNoteFilters(item, query)),
      sortMode
    );

    galleryMeta.textContent = `当前目录 ${directNotes.length} 篇笔记${
      noteTagFilter.value ? ` · #${noteTagFilter.value}` : ""
    }`;

    // Subfolder pills
    subfolderStrip.innerHTML = "";
    if (directSubfolders.length > 0) {
      subfolderStrip.style.display = "flex";
      directSubfolders.forEach((sub) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "subfolder-pill-card";
        btn.dataset.folderId = sub.id;
        btn.dataset.path = sub.path;
        const icon =
          isCloudItem(sub.id) && (sub.name || "").includes("dailynote")
            ? CLOUD_FOLDER_ICON
            : FOLDER_ICON;
        btn.innerHTML = `${icon}<span>${escapeHtml(
          getFolderDisplayTitle(sub)
        )}</span><span class="count-pill">${countDirectNotesInFolder(sub)}</span>`;
        btn.addEventListener("click", () => {
          if (currentFolderId && !expandedFolders.has(currentFolderId)) {
            expandedFolders.add(currentFolderId);
            renderTree();
          }
          navigateToFolder(sub.id);
        });

        // Allow dropping cards onto subfolder pills
        btn.addEventListener("dragover", (e) => {
          if (!dragState.sourceIds) return;
          e.preventDefault();
          btn.classList.add("drag-over-folder");
        });
        btn.addEventListener("dragleave", () => {
          btn.classList.remove("drag-over-folder");
        });
        btn.addEventListener("drop", async (e) => {
          e.preventDefault();
          e.stopPropagation();
          btn.classList.remove("drag-over-folder");
          if (dragState.sourceIds && dragState.sourceIds.length > 0) {
            await executeMoveItems(dragState.sourceIds, {
              targetId: sub.id,
              position: "inside",
              destPath: sub.path,
            });
          }
        });

        subfolderStrip.appendChild(btn);
      });
    } else {
      subfolderStrip.style.display = "none";
    }

    // Cards
    noteCardGrid.innerHTML = "";
    if (directNotes.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.innerHTML = `
        <div>${
          query || noteTagFilter.value
            ? "当前目录下没有符合筛选条件的笔记"
            : "当前目录还没有笔记"
        }</div>
        <button type="button" class="icon-btn accent" id="emptyCreateNoteBtn">在此目录新建笔记</button>
      `;
      noteCardGrid.appendChild(empty);
      empty
        .querySelector("#emptyCreateNoteBtn")
        .addEventListener("click", () => createNewItem("note", ".md"));
      galleryRenderKey = key;
      return;
    }

    const fragment = document.createDocumentFragment();
    directNotes.forEach((note) => {
      const card = document.createElement("article");
      const coverValue = parseCoverFromContent(note.content);
      const coverVisual = resolveCoverVisual(coverValue);
      card.className = `note-card ${coverVisual ? "" : "text-only"}`;
      if (selectedItems.has(note.id)) card.classList.add("selected");
      card.dataset.id = note.id;
      card.dataset.path = note.path;
      card.dataset.type = "note";
      card.setAttribute("draggable", true);

      let coverHtml = "";
      if (coverVisual) {
        const mediaHtml =
          coverVisual.type === "image"
            ? `<img class="note-card-cover" src="${escapeHtml(
                coverVisual.src
              )}" alt="${escapeHtml(note.title)}" loading="lazy" />`
            : `<div class="note-card-cover-preset" style="background:${coverVisual.css};"></div>`;
        coverHtml = `
          <div class="note-card-cover-wrap">
            ${mediaHtml}
            <button type="button" class="card-quick-cover-btn" title="更换头图">更换头图</button>
          </div>
        `;
      }

      const tags = getTagsForNote(note);
      const excerpt = stripMarkdownForExcerpt(note.content) || "空白笔记，点击开始书写…";
      const timeLabel = new Date(note.timestamp).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });

      card.innerHTML = `
        ${coverHtml}
        <div class="note-card-body">
          <h2 class="note-card-title">${escapeHtml(note.title)}</h2>
          <p class="note-card-excerpt">${escapeHtml(excerpt)}</p>
          <div class="note-card-footer">
            <div class="card-tags">
              ${tags
                .slice(0, 3)
                .map((t) => `<span class="card-tag">#${escapeHtml(t)}</span>`)
                .join("")}
            </div>
            <span class="card-time">${timeLabel}</span>
          </div>
        </div>
      `;

      card.addEventListener("click", (e) => {
        if (e.target.closest(".card-quick-cover-btn")) {
          e.stopPropagation();
          openCoverModalForNote(note.id);
          return;
        }
        if (e.ctrlKey || e.metaKey || e.shiftKey) {
          handleCardSelectionClick(e, note);
          return;
        }
        selectedItems.clear();
        selectedItems.add(note.id);
        activeItemId = note.id;
        selectNote(note.id, note.path);
        switchStageView("editor");
      });

      card.addEventListener("contextmenu", (e) => handleItemContextMenu(e, note));
      card.addEventListener("dragstart", (e) => startItemDrag(e, note.id, card));
      card.addEventListener("dragend", handleListDragEnd);

      fragment.appendChild(card);
    });

    noteCardGrid.appendChild(fragment);
    galleryRenderKey = key;
  }

  function handleCardSelectionClick(event, note) {
    event.stopPropagation();
    const id = note.id;
    if (event.shiftKey && activeItemId) {
      const allIds = Array.from(noteCardGrid.querySelectorAll(".note-card")).map(
        (el) => el.dataset.id
      );
      const startIndex = allIds.indexOf(activeItemId);
      const endIndex = allIds.indexOf(id);
      if (startIndex !== -1 && endIndex !== -1) {
        const [start, end] = [
          Math.min(startIndex, endIndex),
          Math.max(startIndex, endIndex),
        ];
        if (!event.ctrlKey && !event.metaKey) selectedItems.clear();
        for (let i = start; i <= end; i++) selectedItems.add(allIds[i]);
      }
    } else if (event.ctrlKey || event.metaKey) {
      if (selectedItems.has(id)) selectedItems.delete(id);
      else selectedItems.add(id);
    }
    activeItemId = id;
    updateSelectionVisuals();
  }

  function navigateToFolder(folderId) {
    pendingRestoreFolderId = null;
    currentFolderId = folderId || null;
    saveCurrentFolderState();
    activeItemId = folderId || null;
    selectedItems.clear();
    if (folderId) selectedItems.add(folderId);
    switchStageView("gallery");
  }

  // --- Editor & Cover Display ---
  function updateEditorCoverDisplay() {
    if (!activeNoteId) {
      editorCoverBox.hidden = true;
      addCoverSubtleBtn.style.display = "none";
      coverSyntaxBadge.textContent = "无头图";
      return;
    }
    const coverValue = parseCoverFromContent(noteContentInput.value);
    const coverVisual = resolveCoverVisual(coverValue);
    if (coverVisual) {
      editorCoverBox.hidden = false;
      addCoverSubtleBtn.style.display = "none";
      editorCoverMedia.innerHTML =
        coverVisual.type === "image"
          ? `<img src="${escapeHtml(coverVisual.src)}" alt="笔记头图" />`
          : `<div class="editor-cover-preset" style="background:${coverVisual.css};"></div>`;
      coverSyntaxBadge.textContent = `cover: ${coverVisual.raw}`;
    } else {
      editorCoverBox.hidden = true;
      addCoverSubtleBtn.style.display = "inline-flex";
      coverSyntaxBadge.textContent = "无头图";
    }
  }

  function updateEditorStats() {
    const plain = stripMarkdownForExcerpt(noteContentInput.value);
    const charCount = plain.replace(/\s+/g, "").length;
    const minutes = Math.max(1, Math.ceil(charCount / 360));
    editorFooterStats.textContent = `${charCount} 字 · 预计阅读 ${minutes} 分钟`;
  }

  async function selectNote(id, notePath, forceReload = false) {
    pendingRestoreNoteId = null;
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
      noteTitleInput.disabled = false;
      noteContentInput.disabled = false;
      updateEditorCoverDisplay();
      updateEditorStats();

      setTimeout(() => {
        if (activeNoteId === id) {
          renderMarkdown(noteContentInput.value);
        }
      }, 0);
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
    previewSurface.clear();
    noteTitleInput.disabled = true;
    noteContentInput.disabled = true;
    updateEditorCoverDisplay();
    updateEditorStats();
  }

  // --- Cover Modal (Scheme A) ---
  async function openCoverModalForNote(noteId) {
    coverModalTargetNoteId = noteId || activeNoteId;
    if (!coverModalTargetNoteId) return;

    coverPickerGrid.innerHTML = "";
    COVER_PRESETS.forEach((preset) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cover-option";
      btn.style.background = preset.css;
      btn.innerHTML = `<span class="cover-option-label">${escapeHtml(preset.label)}</span>`;
      btn.addEventListener("click", async () => {
        await applyCoverValueToNote(coverModalTargetNoteId, preset.syntax);
        closeCoverModal();
      });
      coverPickerGrid.appendChild(btn);
    });

    coverModalBackdrop.style.display = "flex";
  }

  function closeCoverModal() {
    coverModalBackdrop.style.display = "none";
    coverModalTargetNoteId = null;
  }

  async function applyCoverValueToNote(noteId, coverValue) {
    const note = findItemById(getCombinedTree(), noteId);
    if (!note) return;

    if (noteId === activeNoteId && currentStageView === "editor") {
      noteContentInput.value = setCoverInContent(noteContentInput.value, coverValue);
      updateEditorCoverDisplay();
      renderMarkdown(noteContentInput.value);
      await saveCurrentNote(false);
      return;
    }

    const updatedContent = setCoverInContent(note.content, coverValue);
    const ext = await window.electronPath.extname(note.path);
    const result = await api.writeTxtNote({
      ...note,
      content: updatedContent,
      username: currentUsername,
      timestamp: Date.now(),
      oldFilePath: note.path,
      ext,
      expectedRevision: note.revision,
    });
    if (result?.success) {
      await loadNoteTree();
    } else if (result?.error) {
      await showErrorModal("设置头图失败", result.error);
    }
  }

  async function uploadImageAsCover(file, targetNoteId) {
    if (!file || !file.type.startsWith("image/")) {
      await showErrorModal("无法设为头图", "请选择 PNG、JPG、GIF 或 WebP 等图片文件。");
      return;
    }
    const noteId = targetNoteId || activeNoteId;
    if (!noteId) return;

    const reader = new FileReader();
    reader.onload = async (ev) => {
      const result = await api.savePastedImageToFile(
        {
          data: String(ev.target.result).split(",")[1],
          extension: file.type.split("/")[1] || "png",
        },
        noteId
      );
      if (!result?.success || !result.attachment) {
        await showErrorModal("保存头图失败", result?.error || "图片未能保存。");
        return;
      }
      await applyCoverValueToNote(noteId, result.attachment.internalPath);
      closeCoverModal();
    };
    reader.readAsDataURL(file);
  }

  // --- New Item & Templates ---
  const NOTE_TEMPLATES = {
    learning: {
      title: "学习笔记",
      content:
        "<!-- cover: preset://mist-slate -->\n# 学习主题\n\n标签：#学习\n\n## 学习目标\n\n## 核心知识\n\n## 示例与练习\n\n## 总结\n",
    },
    meeting: {
      title: "会议记录",
      content:
        "# 会议主题\n\n标签：#会议\n\n- 时间：\n- 参与人：\n\n## 议题\n\n## 讨论要点\n\n## 待办事项\n- [ ] \n",
    },
    project: {
      title: "项目计划",
      content:
        "<!-- cover: preset://warm-sand -->\n# 项目名称\n\n标签：#项目\n\n## 目标\n\n## 里程碑\n- [ ] \n\n## 下一步\n",
    },
    troubleshooting: {
      title: "问题排查",
      content:
        "# 问题描述\n\n标签：#排查\n\n## 现象\n\n## 排查过程\n\n## 解决方案\n",
    },
  };

  newMdBtn.addEventListener("click", () => createNewItem("note", ".md"));
  newTxtBtn.addEventListener("click", () => createNewItem("note", ".txt"));
  newFolderBtn.addEventListener("click", () => createNewItem("folder"));

  async function createNewItem(type, ext = ".md", template = null) {
    let parentPath;
    if (currentFolderId) {
      const currentFolder = findItemById(getCombinedTree(), currentFolderId);
      parentPath = currentFolder ? currentFolder.path : await api.getNotesRootDir();
    } else {
      parentPath = await api.getNotesRootDir();
    }

    if (type === "folder") {
      const folderName = "新建文件夹";
      const folderResult = await api.createNoteFolder({
        parentPath,
        folderName,
      });
      if (currentFolderId) expandedFolders.add(currentFolderId);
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
      ext,
    };
    const result = await api.writeTxtNote(newNote);
    if (result.success) {
      activeItemId = result.id;
      activeNoteId = result.id;
      await loadNoteTree();
      await selectNote(result.id, result.filePath);
      switchStageView("editor");
      noteTitleInput.focus();
      noteTitleInput.select();
      return;
    }
    await showErrorModal("新建笔记失败", result?.error || "无法创建笔记，请重试。");
  }

  async function insertImageFile(file) {
    if (!file || !file.type.startsWith("image/")) {
      await showErrorModal("无法插入图片", "请选择 PNG、JPG、GIF 或 WebP 等图片文件。");
      return;
    }
    if (!activeNoteId) {
      await showInfoModal("请先打开笔记", "请先新建或打开一篇笔记，再插入图片。");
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
      hideFloatingToolbar();
      return;
    }

    const config = actions[action];
    if (!config) return;

    const text = selectedText || config.placeholder;
    const insertion = `${config.prefix}${text}${config.suffix}`;
    const offset = selectedText ? 0 : -(config.suffix.length || 0);
    insertTextAtSelection(insertion, offset);
    hideFloatingToolbar();
  }

  function showNotesHelp() {
    showInfoModal(
      "笔记快速帮助",
      `
        <strong>目录与卡片浏览</strong><br>
        • 左侧栏展示文件夹树，点击顶部「返回根目录」或任意文件夹，右侧只展示该目录的直属笔记卡片。<br>
        • 卡片可直接拖拽到左侧文件夹或顶部子目录中进行移动。<br><br>
        <strong>笔记头图（随文件保存）</strong><br>
        • 在编辑器或卡片上点「头图 / 更换头图」，支持上传本地图片、弹窗内 Ctrl+V 粘贴图片或选择主题纹理预设。<br>
        • 语法为笔记顶部的 <code>&lt;!-- cover: ... --&gt;</code>，预览时自动隐藏。<br><br>
        <strong>纯写作模式与快捷键</strong><br>
        • 点击「纯写作」或按 <code>Ctrl+Shift+F</code> 进入专注模式，选中文本会浮现极简格式条；按 <code>Esc</code> 退出。<br>
        • <code>Ctrl+S</code> 保存　<code>Ctrl+F</code> 搜索当前笔记　<code>Ctrl+B</code> 加粗　<code>Ctrl+I</code> 斜体<br>
        • 标签语法：独立行写 <code>标签：#学习 #项目</code>
      `
    );
  }

  // --- Floating Selection Toolbar ---
  function hideFloatingToolbar() {
    floatingToolbar.classList.remove("visible");
  }

  function maybeShowFloatingToolbar(e) {
    if (currentStageView !== "editor") return;
    const start = noteContentInput.selectionStart;
    const end = noteContentInput.selectionEnd;
    if (end - start <= 0) {
      hideFloatingToolbar();
      return;
    }
    const x = Math.min(
      window.innerWidth - 260,
      Math.max(16, (e?.clientX || window.innerWidth / 2) - 110)
    );
    const y = Math.max(54, (e?.clientY || 160) - 46);
    floatingToolbar.style.left = `${x}px`;
    floatingToolbar.style.top = `${y}px`;
    floatingToolbar.classList.add("visible");
  }

  // --- Save & AutoSave ---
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

  async function saveCurrentNote(isAutoSave = false) {
    if (!isAutoSave) cancelAutoSave();
    if (!editorBase || editorBase.id !== activeNoteId) {
      if (!isAutoSave) showButtonFeedback(saveNoteBtn, "保存", "无活动笔记", false);
      return;
    }
    if (diskConflict || (isAutoSave && !autoSaveEnabled)) return;
    if (!editorIsDirty()) return;
    if (savingNote) {
      saveRequested = {
        id: activeNoteId,
        isAutoSave: isAutoSave && saveRequested?.isAutoSave !== false,
      };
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
        ? await api.renameItem({
            oldPath: base.path,
            newName: newTitle,
            newContentBody: newContent,
            ext,
            expectedRevision,
          })
        : await api.writeTxtNote({
            ...base,
            title: newTitle,
            content: newContent,
            username: currentUsername,
            timestamp: Date.now(),
            oldFilePath: base.path,
            ext,
            expectedRevision,
          });
      shouldRefresh = result.success || result.code === "NOTE_CONFLICT";
      if (result.success) {
        const id = result.newId || base.id;
        const saved = {
          ...base,
          id,
          path: result.newPath || result.filePath || base.path,
          title: result.title ?? newTitle,
          content: newContent,
          timestamp: Date.now(),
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
        if ((noteTitleInput.value.trim() || "无标题笔记") === newTitle) {
          noteTitleInput.value = saved.title;
        }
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
      if (editorBase === base) {
        showButtonFeedback(saveNoteBtn, "保存", `保存失败: ${error.message}`, false);
      }
    } finally {
      savingNote = false;
      const requested = saveRequested;
      saveRequested = null;
      const refresh = shouldRefresh || reconcileAfterSave;
      reconcileAfterSave = false;
      if (refresh) await loadNoteTree();
      if (requested && activeNoteId === requested.id) {
        void saveCurrentNote(requested.isAutoSave);
      }
    }
  }

  function removeItemById(tree, id) {
    for (let i = 0; i < tree.length; i++) {
      if (tree[i].id === id) {
        tree.splice(i, 1);
        return true;
      }
      if (tree[i].type === "folder" && tree[i].children) {
        if (removeItemById(tree[i].children, id)) return true;
      }
    }
    return false;
  }

  // --- Editor Search & Context Menu ---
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
    if (!preserveIndex) editorSearchIndex = -1;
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
      parseFloat(getComputedStyle(noteContentInput).lineHeight) || 24;
    const textBeforeMatch = noteContentInput.value.slice(0, matchStart);
    const lineIndex = textBeforeMatch.split("\n").length - 1;
    noteContentInput.scrollTop = Math.max(
      0,
      lineIndex * lineHeight - noteContentInput.clientHeight / 2
    );

    if (focusEditor) noteContentInput.focus();
    noteContentInput.setSelectionRange(matchStart, matchEnd);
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
    if (
      prevIndex >= 0 &&
      prevIndex < editorSearchMatches.length &&
      editorSearchMatches[prevIndex] === selectionStart
    ) {
      targetIndex =
        direction >= 0
          ? (prevIndex + 1) % editorSearchMatches.length
          : (prevIndex - 1 + editorSearchMatches.length) %
            editorSearchMatches.length;
    } else if (direction >= 0) {
      const found = editorSearchMatches.findIndex((m) => m >= selectionStart);
      targetIndex = found === -1 ? 0 : found;
    } else {
      let found = -1;
      for (let i = editorSearchMatches.length - 1; i >= 0; i--) {
        if (editorSearchMatches[i] < selectionStart) {
          found = i;
          break;
        }
      }
      targetIndex = found === -1 ? editorSearchMatches.length - 1 : found;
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

  function showEditorContextMenu(e) {
    e.preventDefault();
    e.stopPropagation();
    customContextMenu.style.display = "none";
    const hasSelection =
      noteContentInput.selectionStart !== noteContentInput.selectionEnd;
    editorContextCut.classList.toggle("disabled", !hasSelection);
    editorContextCopy.classList.toggle("disabled", !hasSelection);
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
  noteContentInput.addEventListener("mouseup", (e) => maybeShowFloatingToolbar(e));
  noteContentInput.addEventListener("keyup", () => {
    if (noteContentInput.selectionStart === noteContentInput.selectionEnd) {
      hideFloatingToolbar();
    }
  });

  editorContextUndo.addEventListener("click", () => {
    runEditorCommand("undo");
    hideEditorContextMenu();
  });
  editorContextCut.addEventListener("click", () => {
    if (!editorContextCut.classList.contains("disabled")) runEditorCommand("cut");
    hideEditorContextMenu();
  });
  editorContextCopy.addEventListener("click", () => {
    if (!editorContextCopy.classList.contains("disabled")) runEditorCommand("copy");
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
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "f") {
        if (currentStageView === "editor") {
          e.preventDefault();
          const currentMode = document.body.dataset.noteViewMode || "split";
          setViewMode(currentMode === "editor" ? "split" : "editor");
        }
      } else if (e.key === "Escape") {
        if (coverModalBackdrop.style.display === "flex") {
          closeCoverModal();
        } else if (
          currentStageView === "editor" &&
          document.body.dataset.noteViewMode === "editor" &&
          editorFindBar.hidden
        ) {
          setViewMode("split");
        }
      }
    },
    true
  );

  // --- Drag & Drop (Sidebar Folders & Right Cards) ---
  function startItemDrag(e, id, dragElement) {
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

    if (dragElement) dragElement.classList.add("dragging");
    dragState.sourceIds.forEach((selectedId) => {
      const el = noteList.querySelector(`li[data-id="${CSS.escape(selectedId)}"]`);
      if (el) el.classList.add("dragging");
    });

    if (api && api.getSelectionListenerStatus) {
      api
        .getSelectionListenerStatus()
        .then((isActive) => {
          wasSelectionListenerActive = isActive;
          if (isActive && api.toggleSelectionListener) {
            api.toggleSelectionListener(false);
          }
        })
        .catch((err) => console.error("Failed to get selection listener status:", err));
    }
  }

  function handleListDragStart(e) {
    const dragElement = e.target.closest('li[draggable="true"]');
    if (!dragElement || !noteList.contains(dragElement)) {
      e.preventDefault();
      return;
    }
    startItemDrag(e, dragElement.dataset.id, dragElement);
  }

  function stopDragAutoScroll() {
    if (dragState.autoScrollFrameId) {
      cancelAnimationFrame(dragState.autoScrollFrameId);
      dragState.autoScrollFrameId = null;
    }
  }

  function cleanupDragOverVisuals() {
    if (dragState.lastDragOverVisualElement) {
      dragState.lastDragOverVisualElement.classList.remove(
        "drag-over-folder",
        "drag-over-target-top",
        "drag-over-target-bottom"
      );
    }
    rootReturnBtn.classList.remove("drag-over-folder");
    dragState.lastDragOverElement = null;
    dragState.lastDragOverVisualElement = null;
    dragState.dropAction = null;
  }

  function isInvalidDropTarget(targetElement) {
    if (!dragState.sourceIds || !targetElement) return true;
    const targetId = targetElement.dataset.id;
    if (dragState.sourceIds.includes(targetId)) return true;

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

  function handleListDragOver(e) {
    e.preventDefault();
    if (!dragState.sourceIds) return;
    e.dataTransfer.dropEffect = "move";

    const row = e.target.closest(".folder-header-row");
    const folderLi = row?.closest("li.folder-item");
    if (!row || !folderLi || isInvalidDropTarget(folderLi)) {
      cleanupDragOverVisuals();
      return;
    }

    if (dragState.lastDragOverVisualElement && dragState.lastDragOverVisualElement !== row) {
      dragState.lastDragOverVisualElement.classList.remove(
        "drag-over-folder",
        "drag-over-target-top",
        "drag-over-target-bottom"
      );
    }

    dragState.lastDragOverElement = folderLi;
    dragState.lastDragOverVisualElement = row;
    dragState.dropAction = "inside";
    row.classList.add("drag-over-folder");
  }

  function handleListDragLeave(e) {
    if (!noteList.contains(e.relatedTarget)) {
      cleanupDragOverVisuals();
      stopDragAutoScroll();
    }
  }

  async function executeMoveItems(sourceIds, target) {
    const sourcePaths = sourceIds
      .map((id) => findItemById(getCombinedTree(), id)?.path)
      .filter(Boolean);
    if (sourcePaths.length !== sourceIds.length) {
      handleListDragEnd();
      return;
    }

    try {
      const result = await api["notes:move-items"]({ sourcePaths, target });
      if (!result || !result.success) {
        await showErrorModal("移动失败", result?.error || "发生未知错误。");
      } else if (result.renamedItems && result.renamedItems.length > 0) {
        const getFileName = (path) => path.split(/[\\/]/).pop();
        const message = result.renamedItems
          .map(
            (item) =>
              `"${getFileName(item.oldPath)}" 已重命名为 "${getFileName(item.newPath)}"`
          )
          .join("<br>");
        await showInfoModal("文件已自动重命名", message);
      }
    } catch (error) {
      console.error("executeMoveItems failed:", error);
      await showErrorModal("移动失败", error.message);
    } finally {
      await loadNoteTree();
      handleListDragEnd();
    }
  }

  async function handleListDrop(e) {
    e.preventDefault();
    e.stopPropagation();

    const dropTargetElement = dragState.lastDragOverElement;
    const dropAction = dragState.dropAction;
    const sourceIds = Array.isArray(dragState.sourceIds)
      ? [...dragState.sourceIds]
      : null;

    cleanupDragOverVisuals();

    if (!dropTargetElement || !dropAction || !sourceIds || sourceIds.length === 0) {
      handleListDragEnd();
      return;
    }

    const targetItem = findItemById(getCombinedTree(), dropTargetElement.dataset.id);
    if (!targetItem) {
      handleListDragEnd();
      return;
    }

    await executeMoveItems(sourceIds, {
      targetId: targetItem.id,
      position: "inside",
      destPath: targetItem.path,
    });
  }

  function handleListDragEnd() {
    if (dragState.rafId) cancelAnimationFrame(dragState.rafId);
    stopDragAutoScroll();
    document
      .querySelectorAll(".dragging")
      .forEach((el) => el.classList.remove("dragging"));
    cleanupDragOverVisuals();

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

    if (api && api.toggleSelectionListener) {
      if (wasSelectionListenerActive) api.toggleSelectionListener(true);
      wasSelectionListenerActive = false;
    }
  }

  // Root button also accepts drops to move items back to root
  rootReturnBtn.addEventListener("dragover", (e) => {
    if (!dragState.sourceIds) return;
    e.preventDefault();
    rootReturnBtn.classList.add("drag-over-folder");
  });
  rootReturnBtn.addEventListener("dragleave", () => {
    rootReturnBtn.classList.remove("drag-over-folder");
  });
  rootReturnBtn.addEventListener("drop", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    rootReturnBtn.classList.remove("drag-over-folder");
    if (!dragState.sourceIds || dragState.sourceIds.length === 0) return;
    const rootDir = NOTES_DIR_CACHE || (await api.getNotesRootDir());
    await executeMoveItems([...dragState.sourceIds], {
      targetId: "root",
      position: "inside",
      destPath: rootDir,
    });
  });

  // --- Context Menu ---
  function handleItemContextMenu(e, item) {
    e.preventDefault();
    e.stopPropagation();

    if (!selectedItems.has(item.id)) {
      selectedItems.clear();
      selectedItems.add(item.id);
      activeItemId = item.id;
      updateSelectionVisuals();
    }

    customContextMenu.style.left = `${e.clientX}px`;
    customContextMenu.style.top = `${e.clientY}px`;
    customContextMenu.style.display = "block";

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
      renameBtn.onclick = () => {
        customContextMenu.style.display = "none";
        if (item.type === "folder") startInlineRename(item.id);
        else {
          selectNote(item.id, item.path);
          switchStageView("editor");
          noteTitleInput.focus();
          noteTitleInput.select();
        }
      };
      deleteBtn.onclick = () => {
        customContextMenu.style.display = "none";
        handleDirectDelete(true);
      };
    }

    copyNoteBtn.onclick = async () => {
      const result = await api.copyNoteContent(item.path);
      if (result.success) {
        const originalText = copyNoteBtn.textContent;
        copyNoteBtn.textContent = "已复制!";
        setTimeout(() => {
          copyNoteBtn.textContent = originalText;
          customContextMenu.style.display = "none";
        }, 900);
      }
    };
  }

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
        !e.target.closest("#noteList [data-id], .note-card[data-id]") &&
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

    const isProtected =
      isCloudItem(item.id) && (item.name || item.title).includes("dailynote");
    if (isProtected) {
      showErrorModal("操作禁止", "VCP核心记忆库是受保护的，不能被重命名。");
      return;
    }

    const itemElement = noteList.querySelector(`[data-id="${CSS.escape(itemId)}"]`);
    const container = itemElement?.querySelector(".folder-header-row");
    const nameSpan = container?.querySelector(".item-name");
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
        const extension = await window.electronPath.extname(item.path);
        await api.renameItem({
          oldPath: item.path,
          newName,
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

    input.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("blur", handleBlur);
    input.addEventListener("keydown", handleKeydown);
  }

  async function handleDirectDelete(isFromContextMenu = true) {
    if (!isFromContextMenu && currentStageView === "editor" && activeNoteId) {
      selectedItems.clear();
      selectedItems.add(activeNoteId);
    }

    if (selectedItems.size === 0) {
      if (!isFromContextMenu) {
        showButtonFeedback(deleteNoteBtn, "删除", "未选择项目", false);
      }
      return;
    }

    const itemsToDelete = Array.from(selectedItems)
      .map((id) => findItemById(getCombinedTree(), id))
      .filter(Boolean);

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

    let title = "确认删除笔记";
    let message = `你确定要删除选中的 ${itemsToDelete.length} 个笔记吗？`;
    if (containsFolder) {
      title = "确认删除文件夹";
      message = containsCloudFolder
        ? `你确定要删除选中的 ${itemsToDelete.length} 个项目吗？<br>其中包含云文件夹，<b>删除后将无法从回收站恢复！</b>`
        : `你确定要删除选中的 ${itemsToDelete.length} 个项目吗？<br><b>此操作无法撤销。</b>`;
    }

    const confirmed = await showConfirmationModal(title, message);
    if (!confirmed) return;

    const deletedActiveNote = itemsToDelete.some((i) => i.id === activeNoteId);
    for (const item of itemsToDelete) {
      const result = await api.deleteItem(item.path);
      if (result.success) {
        removeItemById(localNoteTree, item.id);
        if (networkNoteTree && networkNoteTree.length > 0) {
          networkNoteTree.forEach((tree) => removeItemById(tree.children, item.id));
        }
        if (item.id === currentFolderId) currentFolderId = null;
      } else {
        console.error(`Failed to delete item ${item.path}:`, result.error);
      }
    }

    selectedItems.clear();
    activeItemId = null;
    if (deletedActiveNote) clearNoteEditor();
    refreshDirectoryData();
    if (deletedActiveNote && currentStageView === "editor") switchStageView("gallery");
  }

  // --- Resizer Logic ---
  function initResizer() {
    let x = 0;
    let sidebarWidth = 0;

    const savedSidebarWidth = parseFloat(
      localStorage.getItem(NOTES_STATE_KEYS.sidebarWidth)
    );
    if (
      Number.isFinite(savedSidebarWidth) &&
      savedSidebarWidth >= 160 &&
      savedSidebarWidth <= 600
    ) {
      sidebar.style.width = `${savedSidebarWidth}px`;
    }

    const mouseMoveHandler = (e) => {
      const dx = e.clientX - x;
      sidebar.style.width = `${sidebarWidth + dx}px`;
      if (window.pretextBridge && window.pretextBridge.isReady()) {
        window.pretextBridge.recalculateAll(window.innerWidth);
      }
    };

    const mouseUpHandler = () => {
      document.removeEventListener("mousemove", mouseMoveHandler);
      document.removeEventListener("mouseup", mouseUpHandler);
      const currentWidth = Math.round(sidebar.getBoundingClientRect().width);
      if (currentWidth >= 160 && currentWidth <= 600) {
        localStorage.setItem(
          NOTES_STATE_KEYS.sidebarWidth,
          String(currentWidth)
        );
      }
    };

    resizer.addEventListener("mousedown", (e) => {
      x = e.clientX;
      sidebarWidth = sidebar.getBoundingClientRect().width;
      document.addEventListener("mousemove", mouseMoveHandler);
      document.addEventListener("mouseup", mouseUpHandler);
    });
  }

  function initEditorPreviewResizer() {
    if (!noteBody || !editorContainer || !previewContainer || !editorPreviewResizer)
      return;

    const minPercent = 25;
    const maxPercent = 75;
    const storageKey = "notesEditorPreviewSplitPercent";
    const clampPercent = (value) => Math.min(maxPercent, Math.max(minPercent, value));

    const applySplit = (percent) => {
      const safePercent = clampPercent(Number(percent) || 50);
      editorContainer.style.flex = `0 0 calc(${safePercent}% - 1px)`;
      previewContainer.style.flex = `0 0 calc(${100 - safePercent}% - 1px)`;
      editorPreviewResizer.setAttribute("aria-valuenow", String(Math.round(safePercent)));
      requestAnimationFrame(() => {
        if (window.pretextBridge?.isReady()) {
          window.pretextBridge.recalculateAll(window.innerWidth);
        }
      });
    };

    const savedPercent = parseFloat(localStorage.getItem(storageKey));
    applySplit(Number.isFinite(savedPercent) ? savedPercent : 50);

    const mouseMoveHandler = (e) => {
      const rect = noteBody.getBoundingClientRect();
      if (rect.width <= 0) return;
      applySplit(clampPercent(((e.clientX - rect.left) / rect.width) * 100));
    };

    const mouseUpHandler = (e) => {
      noteBody.classList.remove("is-resizing");
      document.removeEventListener("mousemove", mouseMoveHandler);
      document.removeEventListener("mouseup", mouseUpHandler);
      const rect = noteBody.getBoundingClientRect();
      if (rect.width > 0) {
        const percent = clampPercent(((e.clientX - rect.left) / rect.width) * 100);
        localStorage.setItem(storageKey, String(Math.round(percent * 10) / 10));
        applySplit(percent);
      }
    };

    editorPreviewResizer.addEventListener("mousedown", (e) => {
      if (document.body.dataset.noteViewMode !== "split") return;
      e.preventDefault();
      noteBody.classList.add("is-resizing");
      document.addEventListener("mousemove", mouseMoveHandler);
      document.addEventListener("mouseup", mouseUpHandler);
    });
  }

  // --- Wire UI Event Listeners ---
  rootReturnBtn.addEventListener("click", () => navigateToFolder(null));
  backToGalleryBtn.addEventListener("click", () => switchStageView("gallery"));
  deleteNoteBtn.addEventListener("click", () => handleDirectDelete(false));
  saveNoteBtn.addEventListener("click", () => saveCurrentNote(false));
  helpBtn.addEventListener("click", showNotesHelp);

  noteScopeFilter.addEventListener("change", () => {
    localStorage.setItem(NOTES_STATE_KEYS.scopeFilter, noteScopeFilter.value);
    renderTree();
    renderGallery();
  });
  noteSortSelect.addEventListener("change", () => {
    localStorage.setItem(NOTES_STATE_KEYS.sortMode, noteSortSelect.value);
    renderGallery();
  });
  galleryLayoutButtons.forEach((button) => {
    button.addEventListener("click", () =>
      setGalleryLayout(button.dataset.galleryLayout)
    );
  });
  noteTemplateSelect.addEventListener("change", async () => {
    const template = NOTE_TEMPLATES[noteTemplateSelect.value];
    noteTemplateSelect.value = "";
    if (template) await createNewItem("note", ".md", template);
  });

  viewModeButtons.forEach((button) => {
    button.addEventListener("click", () => setViewMode(button.dataset.viewMode));
  });

  markdownToolbarButtons.forEach((button) => {
    button.addEventListener("mousedown", (e) => e.preventDefault());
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

  // Cover controls
  openCoverModalBtn.addEventListener("click", () => openCoverModalForNote(activeNoteId));
  changeCoverInlineBtn.addEventListener("click", () => openCoverModalForNote(activeNoteId));
  addCoverSubtleBtn.addEventListener("click", () => openCoverModalForNote(activeNoteId));
  removeCoverInlineBtn.addEventListener("click", () =>
    applyCoverValueToNote(activeNoteId, null)
  );
  closeCoverModalBtn.addEventListener("click", closeCoverModal);
  coverModalBackdrop.addEventListener("click", (e) => {
    if (e.target === coverModalBackdrop) closeCoverModal();
  });
  clearCoverModalBtn.addEventListener("click", async () => {
    if (coverModalTargetNoteId) {
      await applyCoverValueToNote(coverModalTargetNoteId, null);
    }
    closeCoverModal();
  });
  uploadCoverBtn.addEventListener("click", () => coverFileInput.click());
  coverFileInput.addEventListener("change", async () => {
    const [file] = coverFileInput.files;
    coverFileInput.value = "";
    if (file) await uploadImageAsCover(file, coverModalTargetNoteId);
  });

  // Support pasting an image directly when the Cover Modal is open
  document.addEventListener("paste", async (event) => {
    if (coverModalBackdrop.style.display === "flex" && coverModalTargetNoteId) {
      const items = (event.clipboardData || window.clipboardData).items;
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          event.preventDefault();
          await uploadImageAsCover(item.getAsFile(), coverModalTargetNoteId);
          return;
        }
      }
    }
  });

  noteTitleInput.addEventListener("input", scheduleAutoSave);
  noteContentInput.addEventListener("input", () => {
    updateEditorCoverDisplay();
    updateEditorStats();
    debouncedRender();
    scheduleAutoSave();
  });

  document.addEventListener("mousedown", (e) => {
    if (!floatingToolbar.contains(e.target) && e.target !== noteContentInput) {
      hideFloatingToolbar();
    }
  });

  // Sidebar Folder Click & Drag Delegation
  noteList.addEventListener("click", (e) => {
    const itemElement = e.target.closest("[data-id]");
    if (!itemElement) {
      navigateToFolder(null);
      return;
    }
    if (e.target.closest(".folder-toggle")) {
      e.stopPropagation();
      toggleFolder(itemElement.dataset.id);
      return;
    }
    e.stopPropagation();
    navigateToFolder(itemElement.dataset.id);
  });

  noteList.addEventListener("contextmenu", (e) => {
    const itemElement = e.target.closest("[data-id]");
    if (!itemElement) return;
    const item = findItemById(getCombinedTree(), itemElement.dataset.id);
    if (item) handleItemContextMenu(e, item);
  });

  noteList.addEventListener("dragstart", handleListDragStart);
  noteList.addEventListener("dragover", handleListDragOver);
  noteList.addEventListener("dragleave", handleListDragLeave);
  noteList.addEventListener("drop", handleListDrop);
  noteList.addEventListener("dragend", handleListDragEnd);

  // Paste Image inside Editor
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

  function initZenScrollbars() {
    const scrollers = [editorContainer.querySelector(".editor-scroll-surface"), noteContentInput];
    const isZen = () => document.body.classList.contains("zen-mode");

    for (const scroller of scrollers) {
      let hideTimer;
      scroller.addEventListener("scroll", () => {
        if (!isZen()) return;
        scroller.classList.add("zen-scroll-active");
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => scroller.classList.remove("zen-scroll-active"), 650);
      }, { passive: true });
    }

    const clearPointer = () => {
      for (const scroller of scrollers) scroller.classList.remove("zen-scroll-near");
    };
    editorContainer.addEventListener("pointermove", event => {
      if (!isZen() || event.pointerType === "touch") return;
      for (const scroller of scrollers) {
        const { right, top, bottom } = scroller.getBoundingClientRect();
        const near = Math.abs(event.clientX - right) <= 20 &&
          event.clientY >= top && event.clientY < bottom;
        scroller.classList.toggle("zen-scroll-near", near);
      }
    }, { passive: true });
    editorContainer.addEventListener("pointerleave", clearPointer);
    editorContainer.addEventListener("pointercancel", clearPointer);
  }

  // --- Initialization ---
  async function initializeApp() {
    if (api) {
      api.onThemeUpdated(applyTheme);
      try {
        const initialTheme = await api.getCurrentTheme();
        applyTheme(initialTheme);
      } catch (e) {
        console.error("Failed to get initial theme", e);
        applyTheme("dark");
      }
    } else {
      applyTheme("dark");
    }

    initResizer();
    initEditorPreviewResizer();
    initZenScrollbars();
    restoreFilterControls();
    searchInput.addEventListener(
      "input",
      debounce(() => {
        localStorage.setItem(NOTES_STATE_KEYS.searchQuery, searchInput.value);
        renderGallery();
      }, 220)
    );

    const debouncedSaveScroll = debounce(saveScrollState, 150);
    [sidebarScrollEl, galleryScrollEl, editorScrollEl, noteContentInput, previewContentDiv]
      .filter(Boolean)
      .forEach((el) =>
        el.addEventListener("scroll", debouncedSaveScroll, { passive: true })
      );

    window.addEventListener("beforeunload", () => {
      saveScrollState();
      localStorage.setItem(NOTES_STATE_KEYS.searchQuery, searchInput.value);
      if (autoSaveEnabled && !diskConflict && editorIsDirty()) {
        void saveCurrentNote(true);
      }
    });

    window.addEventListener("resize", () => {
      if (window.pretextBridge && window.pretextBridge.isReady()) {
        window.pretextBridge.recalculateAll(window.innerWidth);
      }
    });

    setViewMode(localStorage.getItem("notesViewMode") || "split");
    switchStageView("gallery");

    previewToggleBtn.addEventListener("click", togglePreviewPanel);
    minimizeNotesBtn.addEventListener("click", () => api?.minimizeWindow?.());
    maximizeNotesBtn.addEventListener("click", () => api?.maximizeWindow?.());
    closeNotesBtn.addEventListener("click", async () => {
      saveScrollState();
      localStorage.setItem(NOTES_STATE_KEYS.searchQuery, searchInput.value);
      if (autoSaveEnabled && !diskConflict && editorIsDirty()) {
        await saveCurrentNote(true);
      }
      if (api?.closeWindow) api.closeWindow();
      else window.close();
    });

    try {
      const settings = await api.loadSettings();
      currentUsername = settings?.userName || "defaultUser";
      NOTES_DIR_CACHE = await api.getNotesRootDir();
    } catch (error) {
      console.error("加载用户设置或根目录失败:", error);
    }

    api.onLocalNotesChanged?.(() => {
      void loadNoteTree();
    });
    await loadNoteTree();

    const cachedNetworkNotes = await api.getCachedNetworkNotes();
    networkNoteTree = Array.isArray(cachedNetworkNotes)
      ? cachedNetworkNotes
      : cachedNetworkNotes
      ? [cachedNetworkNotes]
      : [];

    refreshDirectoryData();
    await restoreLastNotesSession({ finalizeMissing: false });

    api.scanNetworkNotes();
    api.onNetworkNotesScanned(async (freshNetworkTree) => {
      networkNoteTree = Array.isArray(freshNetworkTree)
        ? freshNetworkTree
        : freshNetworkTree
        ? [freshNetworkTree]
        : [];
      refreshDirectoryData();
      await restoreLastNotesSession({ finalizeMissing: true });
    });

    api.onSharedNoteData(async (data) => {
      pendingRestoreNoteId = null;
      pendingRestoreFolderId = null;
      pendingRestoreStage = null;
      const now = new Date();
      const generatedTitleSuffix = `.${String(now.getMilliseconds()).padStart(3, "0")}`;
      const generatedTitle = `分享笔记 ${now.getFullYear()}-${String(
        now.getMonth() + 1
      ).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(
        now.getHours()
      ).padStart(2, "0")}.${String(now.getMinutes()).padStart(2, "0")}.${String(
        now.getSeconds()
      ).padStart(2, "0")}`;

      const finalContent = data.title
        ? `# ${data.title}\n\n${data.content || ""}`
        : data.content || "";

      const newNoteData = {
        title: `${generatedTitle}${generatedTitleSuffix}`,
        content: finalContent,
        username: currentUsername,
        timestamp: Date.now(),
        directoryPath: await api.getNotesRootDir(),
      };

      const result = await api.writeTxtNote(newNoteData);
      if (result.success) {
        await loadNoteTree();
        activeItemId = result.id;
        activeNoteId = result.id;
        await selectNote(result.id, result.filePath);
        switchStageView("editor");
      } else {
        console.error("Failed to create new note from shared content:", result.error);
      }
    });

    if (api?.windowReady) {
      api.windowReady("notes");
    }
  }

  initializeApp();
});