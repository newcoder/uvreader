// QiaomuBookReader assembly. The host supplies the Plugin base class and the
// reader helpers, so the module runs outside Obsidian; pure helpers are
// imported directly.
import { ENGINE_EXTENSIONS } from "./reader-engine.js";
import { IMAGE_BOOK_EXTENSIONS } from "./image-book.js";
import { buildNavigationEpub, buildNavigationEpubFromTitles } from "./epub-export.js";
import { STARTER_BOOKS } from "./starter-book-data.js";
import { normalizeBookSources } from "./book-sources.js";
import { collectMissingHighlights } from "./highlight-recovery.js";
import { sortHighlightsByPosition } from "./highlight-order.js";
import { searchablePdfName } from "./pdf-scan.js";
import { aiProviderFor, migrateRetiredAiProvider, normalizeAiBase, resolveDeepseekSearchKey } from "./ai-providers.js";
import { aiAttachmentFileName } from "./ai-attachments.js";
import { normalizeAiCapabilities } from "./ai-capability.js";
import { createReadingStore, readingSourceChanged } from "./reading-store.js";
import { cloneJson, createSerialTaskQueue, isPlainRecord, mergeReadingProgress, readJsonRecordStore, writeVerifiedJsonRecord } from "./storage.js";
import { createStarterLibraryInstaller } from "./starter-library.js";
import { disposeReaderFonts } from "./reader-fonts.js";
import { createAiDraftStore, loadAiDrafts, normalizeDrafts } from "./ai-drafts.js";
import { migrateCoverCache } from "./book-cover.js";
import { migrateReaderTheme } from "./reader-themes.js";
import { normalizeLocationMarks } from "./reading-workflow.js";
import { normalizeUiLanguage } from "./i18n-languages.js";
import { watchQuietUi } from "./quiet-ui.js";
import { bookTagsOf, existingVaultBookPath, freeBookPath, isInsideVaultPath, isIntermediateAssetPath, mergeBookTags, pickLibraryFolder, vaultBookPaths, vaultOnlyRecord } from "./library-data.js";
import { spaceVaultRelative } from "./space-paths.js";

export function createPlugin({
  MarkdownView, Notice, Plugin, TFile, AI_CHAT_VIEW_TYPE, AiChatView, AiExplainModal, BOOK_EXTENSIONS, BookQuickOpen, DEFAULT, LIB_VIEW_TYPE, LibraryView, MAX_BOOK_COMMANDS, OnboardingModal, ReaderModal, ReaderView, SettingsTab, VIEW_TYPE, WhatsNewModal, aiSetupState, applyDeviceProfile, bookNoteFiles, bookNoteLinkFor, bookNoteTemplatePath, bookNotesFolderPath, captureDeviceProfile, isMarkedReadingNote, isUnsafeReadingNote, normalizeAiChatHistory, notesFolderPath, openPluginAiSettings, processTemplateManually, qiaomuReaderPath, qiaomuReaderSetLanguage, qiaomuReaderTranslate, readerAiPanelContext, readerDefaultAiContext, readerHud, readerSupportsAiContext, readerTodayKey, resolveBookNote, sanitizeNoteTitle, stripGeneratedReadingNoteTitle, syncHighlightsToReadingNote, whatsNewSince, writeBookProperty, writeWhatsNewNote,
}) {
  return class QiaomuBookReader extends Plugin {
  constructor() {
    super(...arguments);
    this.translate = qiaomuReaderTranslate;
    this.settings = { ...DEFAULT };
    this.progress = {};
    this.thumbCache = {};
    this.highlights = {};
    this.pins = {};
    this._readingStoreCache = null;
    this._readingStores = new Map();
    this._spaceLoaded = new Set();
    this._aiChatsAdopted = false;
    this._marksAdopted = false;
    this.progressBackups = {};
    this._progressQueue = createSerialTaskQueue();
    this._localDataQueue = createSerialTaskQueue();
    this._corruptStoreNotices = new Set();
    this._blockedStores = new Set();
    this._unreadableStores = new Map();
  }
  async onload() { // state first (loadAll), then every Obsidian integration, registered in the original order
    await this.loadAll(); await this._attachAiDraftStore();
    this._unloading = false;
    this._watchCompanionAndNotes();
    this._registerReaderViews();
    this._registerReaderExtensions();
    this._addRibbonEntry();
    this._registerCommandsAndSettings();
    this._quietUiDocuments = new Map();
    this._watchQuietUiDocument(document);
    this.app.workspace.iterateAllLeaves(leaf => {
      const doc = leaf.view?.containerEl?.ownerDocument;
      if (doc) this._watchQuietUiDocument(doc);
    });
    this.registerEvent(this.app.workspace.on("window-open", (_workspace, win) => this._watchQuietUiDocument(win.document)));
    this.registerEvent(this.app.workspace.on("window-close", (_workspace, win) => {
      this._quietUiDocuments.get(win.document)?.();
      this._quietUiDocuments.delete(win.document);
    }));
    this.register(() => {
      for (const stop of this._quietUiDocuments.values()) stop();
      this._quietUiDocuments.clear();
    });
    this._registerPdfFileMenu();
    this.app.workspace.onLayoutReady(() => {
      this._watchBookFiles();
    });
    this._scheduleFirstRunFlow();
  }
  _watchCompanionAndNotes() {
    const remember = (leaf) => {
      if (leaf?.view instanceof MarkdownView && leaf.view.file?.extension === "md") this._lastNoteLeaf = leaf;
    };
    remember(this.app.workspace.activeLeaf);
    this.registerEvent(this.app.workspace.on("active-leaf-change", remember));
    this.registerEvent(this.app.workspace.on("layout-change", () => {
      if (this._unloading || this._openingCompanion || !this._companionWasVisible) return;
      const leaf = this.app.workspace.getLeavesOfType(AI_CHAT_VIEW_TYPE)[0];
      if (leaf && this.app.workspace.rightSplit?.collapsed) {
        this._companionWasVisible = false;
        void this._rememberCompanion(false);
      }
    }));
  }
  async _rememberCompanion(visible) {
    this.settings.aiCompanionVisible = visible;
    await this._saveLocalData();
  }
  async _showCompanionForBook(view) {
    if (this._unloading || this._openingCompanion || view._closed || !view.bookHtml || view._openingBook
      || this.app.isMobile || view.containerEl.ownerDocument.defaultView.innerWidth < 1000
      || this.settings.aiCompanionVisible === false || this.app.workspace.activeLeaf !== view.leaf) return;
    // A fillable PDF is a task view. Wait for the AcroForm probe before opening
    // the companion, then leave it closed when there is a form to fill.
    if (view.file?.extension === "pdf" && view._pdfFormReady && !view._pdfFormKnown) {
      await view._pdfFormReady.catch(() => false);
    }
    if (view._pdfHasForm) return;
    if (this._companionWasVisible && !this.app.workspace.rightSplit?.collapsed) return;
    this._openingCompanion = true;
    try { await this.openAiChat(readerAiPanelContext(view), { automatic: true }); }
    catch (error) { console.warn("UV Reader: companion could not open", error); }
    finally { this._openingCompanion = false; }
  }
  _watchQuietUiDocument(doc) {
    if (doc?.body && this._quietUiDocuments && !this._quietUiDocuments.has(doc)) {
      const stop = watchQuietUi(doc);
      const cleanup = () => {
        if (this._quietUiDocuments.get(doc) !== cleanup) return;
        this._quietUiDocuments.delete(doc);
        doc.defaultView?.removeEventListener("unload", cleanup);
        stop();
      };
      this._quietUiDocuments.set(doc, cleanup);
      doc.defaultView?.addEventListener("unload", cleanup, { once: true });
    }
  }
  async _attachAiDraftStore() {
    const onDraftStoreFailure = () => new Notice(qiaomuReaderTranslate("drafts-could-not-be-saved-they-remain-in-memory-check-plugin-fol"));
    const legacyPath = `${this.manifest.dir}/ai-drafts.json`;
    if (this.settings.storageLayout === "books") {
      const adapter = this.app.vault.adapter;
      const store = this._readingStore();
      const loaded = this._loadedDrafts || {};
      this.aiDraftStore = await createAiDraftStore({
        load: async () => {
          const drafts = { ...loaded };
          // Drafts that only exist in the old global file are adopted once;
          // note paths never become book folders.
          const legacy = await readJsonRecordStore(adapter, legacyPath, "AI drafts");
          if (legacy.status === "ok") {
            for (const [key, record] of Object.entries(normalizeDrafts(legacy.value))) {
              if (!record?.text || drafts[key] || this.app.vault.getAbstractFileByPath(key)?.extension === "md") continue;
              drafts[key] = record;
              try { await store.saveBook(key, "drafts", record, this._bookMeta(key)); }
              catch { /* retry on the next start */ }
            }
          }
          return drafts;
        },
        save: async (changed) => {
          for (const [key, record] of Object.entries(changed)) {
            if (record?.text) await store.saveBook(key, "drafts", record, this._bookMeta(key));
            else await store.clearBook(key, "drafts");
          }
        },
      }, onDraftStoreFailure, window);
    } else {
      this.aiDraftStore = await loadAiDrafts(this.app.vault.adapter, legacyPath, onDraftStoreFailure);
    }
    this.register(() => { void this.aiDraftStore.flush(); });
  }
  _registerReaderViews() {
    const viewTypes = [
      [VIEW_TYPE, ReaderView],
      [LIB_VIEW_TYPE, LibraryView],
      [AI_CHAT_VIEW_TYPE, AiChatView],
    ];
    for (const [viewType, ViewClass] of viewTypes) {
      this.registerView(viewType, (leaf) => new ViewClass(leaf, this));
    }
  }
  _registerReaderExtensions() {
    this.registerExtensions(["epub"], VIEW_TYPE);
    // The rendering engine formats: each gets its own guarded registration so
    // a conflict with another plugin over one extension never takes the rest
    // of the reader down.
    for (const ext of ENGINE_EXTENSIONS) {
      if (ext === "epub") continue;
      try { this.registerExtensions([ext], VIEW_TYPE); }
      catch (e) { console.warn(`UV Reader: could not register .${ext}`, e); }
    }
    // PDFs open in the reader too, falling back to the right-click menu when
    // another plugin has claimed the extension.
    try { this.registerExtensions(["pdf"], VIEW_TYPE); }
    catch (e) { console.warn("UV Reader: could not register .pdf; use the file menu to open it in UV Reader", e); }
    // Images are single-page reading documents. On hosts where the native
    // image viewer wins the extension, the library and file menu still open
    // them through the reader.
    for (const ext of IMAGE_BOOK_EXTENSIONS) {
      try { this.registerExtensions([ext], VIEW_TYPE); }
      catch (e) { console.warn(`UV Reader: could not register .${ext}; use the file menu to open it in UV Reader`, e); }
    }
  }
  _addRibbonEntry() {
    const libraryLabel = `UV Reader — ${qiaomuReaderTranslate("library")}`;
    this.addRibbonIcon("book-open", libraryLabel, () => this.openLibrary()).addClass("qiaomu-reader-ribbon");
  }
  _registerCommandsAndSettings() {
    const primaryCommands = [
      {
        id: "open-library", name: qiaomuReaderTranslate("open-library"),
        callback: () => this.openLibrary(),
      },
      {
        id: "open-library-window", name: qiaomuReaderTranslate("open-the-library-in-a-separate-window"),
        callback: () => this.openLibrary(true),
      },
      {
        id: "open-pdf-reader", name: qiaomuReaderTranslate("open-a-pdf-in-the-reader"),
        checkCallback: (probe) => {
          const active = this.app.workspace.getActiveFile();
          if (!active || active.extension !== "pdf") return false;
          if (!probe) this.openFile(active);
          return true;
        },
      },
      {
        id: "search-in-book", name: qiaomuReaderTranslate("search-the-book"),
        checkCallback: (probe) => {
          const reader = this.app.workspace.getActiveViewOfType(ReaderView);
          const target = (reader && reader.bookHtml) ? reader : (this._openReaderModal || null);
          if (!target || !target.bookHtml) return false;
          if (!probe) {
            const toggle = target.togglePanel || target._togglePanel;
            toggle.call(target, "find");
            if (target._findInput) readerHud.autoFocus(target._findInput, 80);
          }
          return true;
        },
      },
      {
        id: "open-ai-chat", name: qiaomuReaderTranslate("open-ai-reading-sidebar"),
        checkCallback: (probe) => {
          const reader = this.app.workspace.getActiveViewOfType(ReaderView);
          const target = reader?.bookHtml ? reader : (this._openReaderModal?.bookHtml ? this._openReaderModal : null);
          if (target && !readerSupportsAiContext(target)) return false;
          if (!probe) void this.openAiChat(target ? readerDefaultAiContext(target) : null);
          return true;
        },
      },
      {
        id: "export-highlights", name: qiaomuReaderTranslate("export-highlights-to-notes"),
        checkCallback: (probe) => {
          const reader = this.app.workspace.getActiveViewOfType(ReaderView);
          if (!reader || !reader.file) return false;
          if (!probe) reader.exportHighlights();
          return true;
        },
      },
    ];
    for (const command of primaryCommands) this.addCommand(command);
    this.settingsTab = new SettingsTab(this.app, this);
    this.addSettingTab(this.settingsTab);
    const laterCommands = [
      {
        id: "show-onboarding", name: qiaomuReaderTranslate("show-welcome-onboarding"),
        callback: () => { new OnboardingModal(this.app, this).open(); },
      },
      {
        id: "continue-reading", name: qiaomuReaderTranslate("continue-reading-last-book"),
        checkCallback: (probe) => {
          const recent = this.lastReadBookFile();
          if (!recent) return false;
          if (!probe) this.openFile(recent);
          return true;
        },
      },
      {
        id: "open-book-picker", name: qiaomuReaderTranslate("open-a-book"),
        callback: () => { new BookQuickOpen(this.app, this).open(); },
      },
    ];
    for (const command of laterCommands) this.addCommand(command);
  }
  _registerPdfFileMenu() {
    const onFileMenu = (menu, file) => {
      if (!(file instanceof TFile)) return;
      if (file.extension !== "pdf" && !IMAGE_BOOK_EXTENSIONS.includes(file.extension)) return;
      menu.addItem((item) => item.setTitle(qiaomuReaderTranslate("open-in-book-reader")).setIcon("book-open").onClick(() => this.openFile(file)));
    };
    this.registerEvent(this.app.workspace.on("file-menu", onFileMenu));
  }
  _watchBookFiles() {
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      let changed = false;
      for (const [book, target] of Object.entries(this.settings.bookNoteLinks || {})) {
        if (typeof target === "string" && (target === oldPath || target.startsWith(`${oldPath}/`))) {
          this.settings.bookNoteLinks[book] = file.path + target.slice(oldPath.length);
          changed = true;
        }
      }
      if (changed) void this._saveLocalData();
    }));
    this.registerBookCommands(); const scheduleRefresh = () => {
      window.clearTimeout(this._bookCmdTimer); this._bookCmdTimer = window.setTimeout(() => this.registerBookCommands(), 1500);
    };
    for (const eventName of ["create", "delete", "rename"]) {
      this.registerEvent(this.app.vault.on(eventName, (file) => {
        if (file && BOOK_EXTENSIONS.has(file.extension || "")) scheduleRefresh();
      }));
    }
  }
  _scheduleFirstRunFlow() {
    if (this.settings.onboarded) {
      this._scheduleWhatsNewCheck();
      return;
    }
    const onReady = async () => {
      if (this._onbShown || this.settings.onboarded) return;
      // fresh install: nothing to catch up on
      this._onbShown = true; this.settings.onboarded = true; this.settings.lastSeenVersion = this.manifest.version;
      await this.saveAll(); const welcome = new OnboardingModal(this.app, this);
      welcome.open();
    };
    this.app.workspace.onLayoutReady(onReady);
  }
  _scheduleWhatsNewCheck() {
    const onReady = async () => {
      if (this._wnShown) { return; }
      const previous = this.settings.lastSeenVersion || "";
      const current = this.manifest.version;
      const news = whatsNewSince(previous, current);
      if (news.length === 0) {
        if (previous !== current) { this.settings.lastSeenVersion = current; await this._saveLocalData(); }
        return;
      }
      this._wnShown = true; this.settings.lastSeenVersion = current;
      await this.saveAll(); const noteFile = this.settings.whatsNewNote === false ? null : await writeWhatsNewNote(this.app, this, news);
      const update = new WhatsNewModal(this.app, this, news, noteFile);
      update.open();
    };
    this.app.workspace.onLayoutReady(onReady);
  }
  onunload() {
    this._unloading = true;
    this._aiQuoteJumpController?.abort();
    disposeReaderFonts(this);
    window.clearTimeout(this._bookCmdTimer);
    for (const timer of Object.values(this._fmTimers || {})) window.clearTimeout(timer);
    this._fmTimers = {};
    this.flushReadingTime();
    const pending = [
      this._progressQueue?.drain?.(),
      this._localDataQueue?.drain?.(),
      this._hlChain,
      this._thumbSaveChain,
    ].filter(Boolean);
    void Promise.allSettled(pending);
  }
  async openFile(file) {
    if (!file?.path) return null;
    await this.loadSpaceBookReading(file.path);
    if (this.app.isMobile) {
      const modal = new ReaderModal(this.app, this, file);
      modal.open();
      return modal;
    }
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    const leaf = leaves.find((item) => item.view.file?.path === file.path) || leaves[0] || this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: VIEW_TYPE, state: { path: file.path }, active: true });
    await this.app.workspace.revealLeaf(leaf);
    void this._showCompanionForBook(leaf.view);
    return leaf.view;
  }
  // Leaving the reader (home page, library, settings) closes the companion
  // sidebar: it belongs to the book, not to the app chrome. The saved "show the
  // companion while reading" preference stays untouched.
  closeReadingCompanion() {
    const leaves = this.app.workspace.getLeavesOfType(AI_CHAT_VIEW_TYPE);
    if (!leaves.length) return;
    this._companionWasVisible = false;
    this._closingCompanionForRoute = true;
    for (const leaf of leaves) leaf.detach();
    this._closingCompanionForRoute = false;
  }
  // Whether the companion sidebar is on screen; the toolbar's AI button uses
  // this to toggle and to show its pressed state. Mobile opens the companion
  // as a modal, so the button never claims "open" there.
  aiCompanionOpen() {
    if (this.app.isMobile) return false;
    const leaf = this.app.workspace.getLeavesOfType(AI_CHAT_VIEW_TYPE)[0];
    if (!leaf) return false;
    const split = this.app.workspace.rightSplit;
    return !split || split.collapsed !== true;
  }
  async openAiChat(context = null, options = {}) {
    let target = null;
    if (!context) {
      const view = this.app.workspace.getActiveViewOfType(ReaderView);
      target = view?.bookHtml ? view : (this._openReaderModal?.bookHtml ? this._openReaderModal : null);
      if (target) context = readerAiPanelContext(target);
    }
    if (this.app.isMobile) {
      const state = aiSetupState(this);
      if (!(state.ready && state.enabled)) {
        openPluginAiSettings(this.app, this, () => void this.openAiChat(context));
        return;
      }
      if (context && context.text) {
        new AiExplainModal(this.app, this, context).open();
      } else if (context?.unavailable) {
        new Notice(qiaomuReaderTranslate("this-pdf-has-no-usable-text-layer-you-can-still-read-the-origina"));
      } else {
        new Notice(qiaomuReaderTranslate("open-a-book-first-or-select-a-passage-in-the-book"));
      }
      return;
    }
    let leaf = this.app.workspace.getLeavesOfType(AI_CHAT_VIEW_TYPE)[0];
    if (!leaf) leaf = this.app.workspace.getRightLeaf(false) || this.app.workspace.getRightLeaf(true);
    if (!leaf) {
      new Notice(qiaomuReaderTranslate("could-not-open-the-ai-reading-sidebar"));
      return;
    }
    if (!leaf.view || leaf.view.getViewType() !== AI_CHAT_VIEW_TYPE) {
      await leaf.setViewState({ type: AI_CHAT_VIEW_TYPE, active: !options.automatic });
    }
    if (context && leaf.view instanceof AiChatView) {
      leaf.view.setContext(context, { focusInput: !options.automatic, silent: true });
    }
    await this.app.workspace.revealLeaf(leaf);
    this._companionWasVisible = true;
    await this._rememberCompanion(true);
    // 伴读是随书自动打开的;如果用户在这期间已经切到书坊/设置等主视图,
    // 不要再把 active leaf 抢回阅读器,否则刚打开的目标页会藏在后台。
    if (options.automatic && context?.readerView?.leaf
      && this.app.workspace.activeLeaf === context.readerView.leaf) {
      this.app.workspace.setActiveLeaf(context.readerView.leaf, { focus: false });
    }
  }

  // Prefill a reader-facing AI request without sending it. Capability discovery
  // uses this for actions that belong to the existing AI tools (for example the
  // PDF navigation builder) instead of forcing the reader to know the prompt.
  async primeAiPrompt(text = "") {
    const prompt = String(text || "").trim();
    if (!prompt) return false;
    await this.openAiChat();
    const view = this.app.workspace.getLeavesOfType(AI_CHAT_VIEW_TYPE)[0]?.view;
    if (!view?.inputEl) {
      new Notice(qiaomuReaderTranslate("set-up-ai-assistance"));
      return false;
    }
    if (String(view.inputEl.value || "").trim()) {
      new Notice("请先发送或清空当前输入，再使用这个能力。");
      view.inputEl.focus?.();
      return false;
    }
    view.inputEl.value = prompt;
    view.inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    view.inputEl.focus?.();
    return true;
  }
  async askAiPrompt(text = "") {
    const prompt = String(text || "").trim();
    if (!prompt) return false;
    await this.openAiChat();
    const view = this.app.workspace.getLeavesOfType(AI_CHAT_VIEW_TYPE)[0]?.view;
    if (!view?.inputEl) {
      new Notice(qiaomuReaderTranslate("set-up-ai-assistance"));
      return false;
    }
    if (view.busy) return false;
    return view._send?.(prompt);
  }
  async openLibrary(inNewWindow = false) {
    // The library is where the reading session ends for the desktop reader's
    // back button; the companion sidebar closes with it.
    this.closeReadingCompanion();
    const existing = this.app.workspace.getLeavesOfType(LIB_VIEW_TYPE);
    if (existing.length && !inNewWindow) {
      this.app.workspace.revealLeaf(existing[0]);
      try { await existing[0].view.refresh?.(); } catch (error) {
        console.warn("UV Reader: library refresh failed", error);
      }
      return;
    }
    const leaf = inNewWindow && !this.app.isMobile && this.app.workspace.openPopoutLeaf
      ? this.app.workspace.openPopoutLeaf()
      : this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: LIB_VIEW_TYPE, active: true });
    this.app.workspace.revealLeaf(leaf);
  }
  _dataFolder() {
    const dedicated = qiaomuReaderPath(this.settings.dataFolder);
    if (dedicated) return dedicated;
    return qiaomuReaderPath(this.settings.booksFolder);
  }
  // Reading traces live in per-book folders under this root. The default keeps
  // everything inside the plugin data folder so the vault (and its backups)
  // still carry the whole reading history.
  _readingRoot() {
    const custom = qiaomuReaderPath(this.settings.readingRoot);
    if (custom) return custom;
    const data = this._dataFolder();
    return data ? `${data}/reading` : "reading";
  }
  _spaceRootForPath(bookPath) {
    const normalized = String(bookPath || "").replace(/\\/g, "/");
    const match = /^((?:.*\/)?Spaces\/[^/]+)\//i.exec(normalized);
    return match ? match[1] : "";
  }
  _readingRootFor(bookPath) {
    const space = this._spaceRootForPath(bookPath);
    return space ? `${space}/reading` : this._readingRoot();
  }
  _spaceNotesFolderForBook(bookPath) {
    const space = this._spaceRootForPath(bookPath);
    return space ? `${space}/notes` : "";
  }
  _readingStoreFor(bookPath = "") {
    const root = this._readingRootFor(bookPath);
    if (!this._readingStores) this._readingStores = new Map();
    let store = this._readingStores.get(root);
    if (!store) {
      store = createReadingStore({ adapter: this.app.vault.adapter, root });
      this._readingStores.set(root, store);
    }
    return store;
  }
  _readingStore() {
    const root = this._readingRoot();
    if (!this._readingStoreCache || this._readingStoreCache.root !== root) {
      this._readingStoreCache = createReadingStore({ adapter: this.app.vault.adapter, root });
    }
    return this._readingStoreCache;
  }
  // Opening a book also creates its reading folder, so the traces directory is
  // there from the first page on instead of waiting for the first save.
  async ensureReadingFolder(bookPath) {
    if (this.settings.storageLayout !== "books" || !bookPath) return;
    try {
      const store = this._readingStoreFor(bookPath);
      const meta = this._bookMeta(bookPath);
      const stored = await store.readBookMeta(bookPath);
      if (readingSourceChanged(stored, meta)) {
        await this._resetReplacedBook(bookPath);
        await this.saveAll();
      }
      await store.ensureBook(bookPath, meta);
    } catch (error) {
      console.error("UV Reader: could not create the reading folder", error);
    }
  }
  // The path was reused by a different file. Tags and the note link still
  // identify the book the user sees, but progress, highlights, pinned pinyin,
  // bookmarks, drafts and conversations all point into the old text; keeping
  // them would paint notes onto unrelated characters.
  async _resetReplacedBook(bookPath) {
    for (const store of [this.progress, this.progressBackups, this.highlights, this.highlightsBackups, this.pins]) {
      if (store) delete store[bookPath];
    }
    const settings = this.settings;
    if (settings.coverFits) delete settings.coverFits[bookPath];
    if (Array.isArray(settings.locationMarks)) {
      settings.locationMarks = settings.locationMarks.filter((mark) => mark?.bookPath !== bookPath);
    }
    if (Array.isArray(settings.aiChatHistory)) {
      settings.aiChatHistory = settings.aiChatHistory.filter((chat) => chat?.bookPath !== bookPath);
    }
    if (this._marksByBook && typeof this._marksByBook.delete === "function") this._marksByBook.delete(bookPath);
    try { await this.clearPins?.(bookPath); } catch { /* best effort */ }
    try {
      this.aiDraftStore?.set?.(bookPath, "");
      await this.aiDraftStore?.flush?.();
    } catch { /* best effort */ }
    try { await this._readingStoreFor(bookPath).deleteBook(bookPath); } catch (error) {
      console.error("UV Reader: could not clear replaced book traces", error);
    }
  }
  // Where an attachment's bytes go: into the book's folder when the per-book
  // layout is active, next to the plugin data otherwise.
  async resolveAttachmentPath(bookPath, attachment) {
    if (this.settings.storageLayout !== "books" || !bookPath) return "";
    try {
      return await this._readingStoreFor(bookPath).attachmentPath(bookPath, aiAttachmentFileName(attachment));
    } catch (error) {
      console.error("UV Reader: could not resolve the attachment folder", error);
      return "";
    }
  }
  // ── scanned-PDF text layer (local OCR sidecar) ────────────────────────────
  // Generate a searchable copy of a scanned PDF through the desktop OCR bridge.
  // The copy lives in the book's own folder and is recorded in book.json so the
  // next open uses it while highlights stay keyed to the original file.
  ocrBridge() {
    return typeof window !== "undefined" ? window.qbrDesktop?.ocr || null : null;
  }
  ocrEnabled() {
    return this.settings.ocrScannedPdf !== false && Boolean(this.ocrBridge());
  }
  // The sidecar needs a configured source: a packaged exe or the pdf_tool
  // folder (run through Python). Without it a scan opens as before and the
  // reader only points at the settings instead of failing a job.
  ocrConfigured() {
    return Boolean(String(this.settings.ocrSidecarExe || "").trim() || String(this.settings.ocrSidecarDir || "").trim());
  }
  // One gentle hint per session when a scan needs OCR but nothing is set up.
  ocrNotConfiguredHint() {
    if (this._ocrHintShown) return false;
    this._ocrHintShown = true;
    return true;
  }
  // Raw IPC rejections are noise in the UI; keep the sidecar's own message.
  ocrErrorText(error) {
    return String(error?.message || error || "")
      .replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, "")
      .trim();
  }
  ocrSidecarSettings() {
    return {
      ocrSidecarDir: this.settings.ocrSidecarDir || "",
      ocrSidecarExe: this.settings.ocrSidecarExe || "",
      ocrPython: this.settings.ocrPython || "python",
    };
  }
  ocrProbe() {
    const bridge = this.ocrBridge();
    if (!bridge) return Promise.resolve({ ok: false, detail: qiaomuReaderTranslate("ocr-needs-desktop") });
    return bridge.probe(this.ocrSidecarSettings());
  }
  _vaultAbsolute(rel) {
    const root = String(globalThis.window?.qbrDesktop?.paths?.vaultRoot || "").replace(/[\\/]+$/, "");
    const clean = String(rel || "").replace(/\\/g, "/").replace(/^\/+/, "");
    return root ? `${root}/${clean}` : clean;
  }
  _bookAbsolute(bookPath) {
    const raw = String(bookPath || "");
    if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith("/") || raw.startsWith("\\\\")) return raw;
    return this._vaultAbsolute(raw);
  }
  async searchableCopyPath(bookPath) {
    if (this.settings.storageLayout !== "books" || !bookPath) return "";
    try {
      const meta = await this._readingStoreFor(bookPath).readBookMeta(bookPath);
      return String(meta?.derived?.searchable || "");
    } catch {
      return "";
    }
  }
  // The vault file the reader should read pages from: the generated searchable
  // copy when book.json records one, otherwise the original.
  async pdfSourceFile(bookPath) {
    const rel = await this.searchableCopyPath(bookPath);
    if (!rel) return null;
    try { return this.app.vault.getAbstractFileByPath(rel) || null; }
    catch { return null; }
  }
  async buildSearchableCopy(bookPath, { jobId, onProgress } = {}) {
    const bridge = this.ocrBridge();
    if (!bridge) throw new Error(qiaomuReaderTranslate("ocr-needs-desktop"));
    const { folder } = await this._readingStoreFor(bookPath).ensureBook(bookPath, this._bookMeta(bookPath));
    const rel = `${this._readingRootFor(bookPath)}/${folder}/derived/${searchablePdfName(bookPath)}`;
    let settle = () => {};
    const finished = new Promise((resolve) => { settle = resolve; });
    await bridge.start({
      settings: this.ocrSidecarSettings(),
      request: { jobId, source: this._bookAbsolute(bookPath), out: this._vaultAbsolute(rel) },
    }, (event) => {
      if (event?.kind === "progress") onProgress?.(event);
      else if (event?.kind === "done") settle(event);
    });
    const result = await finished;
    if (result?.ok) {
      await this._readingStoreFor(bookPath).updateBookMeta(bookPath, {
        derived: { searchable: rel, at: Date.now(), pages: Number(result.stats?.pages) || 0 },
        preferred: { pdf: rel },
      });
    }
    return { ...result, rel };
  }
  cancelOcrJob(jobId) {
    try { return Boolean(this.ocrBridge()?.cancel?.(jobId)); }
    catch { return false; }
  }
  // Hybrid mode: a layout/text source (MinerU layout.json, vision results or a
  // blocks JSON) replaces the recognised text while positions stay local. The
  // file lives in the book's derived folder (text-source.json / layout.json) or
  // wherever book.json records one; without it the session stays plain OCR.
  async ocrTextSourceFor(bookPath) {
    if (this.settings.ocrHybrid !== true || !bookPath) return "";
    const fileExists = async (rel) => {
      if (!rel) return false;
      const file = this.app.vault.getAbstractFileByPath(rel);
      if (!file) return false;
      try {
        const stat = await this.app.vault.adapter.stat(rel);
        return Boolean(stat) && (stat.type ? stat.type === "file" : stat.isFile?.() !== false);
      } catch {
        return false;
      }
    };
    try {
      const meta = await this._readingStoreFor(bookPath).readBookMeta(bookPath);
      const recorded = String(meta?.derived?.textSource || "");
      // The vault index can still hold a path whose file was removed by an
      // interrupted cleanup; ask the adapter rather than trusting the cache.
      if (recorded && await fileExists(recorded)) return this._vaultAbsolute(recorded);
      const { folder } = await this._readingStoreFor(bookPath).ensureBook(bookPath, this._bookMeta(bookPath));
      // Manual drop-ins first, then whatever a previous MinerU run produced
      // (the sidecar writes <out>/mineru/layout.json under derived/mineru/).
      const dir = `${this._readingRootFor(bookPath)}/${folder}/derived`;
      for (const name of ["text-source.json", "layout.json", "mineru/layout.json", "mineru/mineru/layout.json"]) {
        const rel = `${dir}/${name}`;
        if (await fileExists(rel)) return this._vaultAbsolute(rel);
      }
    } catch (error) {
      console.warn("UV Reader: could not resolve the OCR text source", error);
    }
    return "";
  }
  // ── generated table of contents ───────────────────────────────────────────
  // Lives beside the other derived data (derived/toc.json) so the original
  // PDF never changes; the stamp ties it to the file it was built from.
  async _generatedTocPath(bookPath) {
    const { folder } = await this._readingStoreFor(bookPath).ensureBook(bookPath, this._bookMeta(bookPath));
    return `${this._readingRootFor(bookPath)}/${folder}/derived/toc.json`;
  }
  async loadGeneratedToc(bookPath, stamp = "") {
    try {
      const rel = await this._generatedTocPath(bookPath);
      const adapter = this.app.vault.adapter;
      if (!rel || !adapter?.read || !(await adapter.exists(rel))) return null;
      const payload = JSON.parse(await adapter.read(rel));
      const data = payload?.data || payload;
      const entries = Array.isArray(data?.entries) ? data.entries.filter((item) => item?.title) : [];
      if (!entries.length) return null;
      if (stamp && data?.stamp && data.stamp !== stamp) return null;
      return { stamp: String(data?.stamp || ""), entries };
    } catch (error) {
      console.warn("UV Reader: could not read the generated table of contents", error);
      return null;
    }
  }
  async saveGeneratedToc(bookPath, { stamp = "", entries = [] } = {}) {
    try {
      const rel = await this._generatedTocPath(bookPath);
      const adapter = this.app.vault.adapter;
      if (!rel || !adapter?.write || !entries.length) return false;
      const dir = rel.split("/").slice(0, -1).join("/");
      if (adapter.mkdir && dir && !(await adapter.exists(dir))) await adapter.mkdir(dir).catch(() => {});
      await adapter.write(rel, JSON.stringify({ schemaVersion: 1, data: { stamp, entries } }, null, 2));
      return true;
    } catch (error) {
      console.warn("UV Reader: could not save the generated table of contents", error);
      return false;
    }
  }
  async clearGeneratedToc(bookPath) {
    try {
      const rel = await this._generatedTocPath(bookPath);
      const adapter = this.app.vault.adapter;
      if (rel && adapter?.remove && (await adapter.exists(rel))) await adapter.remove(rel);
    } catch { /* undo is best-effort */ }
  }
  calibreBridge() {
    return typeof window !== "undefined" ? window.qbrDesktop?.calibre || null : null;
  }
  async exportNavigationCopy(bookPath, entries = []) {
    const file = this.app.vault.getAbstractFileByPath(String(bookPath || ""));
    const extension = String(file?.extension || "").toLowerCase();
    if (extension === "epub") return this.exportEpubWithToc(bookPath, entries);
    if (extension === "azw3") return this.exportAzw3WithToc(bookPath, entries);
    throw new Error("只有 EPUB 或 AZW3 可以导出带导航的副本");
  }
  // Another reader can only see a TOC embedded in the EPUB. Keep the original
  // file untouched and write a new copy beside it.
  async exportEpubWithToc(bookPath, entries = []) {
    const file = this.app.vault.getAbstractFileByPath(String(bookPath || ""));
    if (!file || String(file.extension || "").toLowerCase() !== "epub") {
      throw new Error("只有 EPUB 可以导出带导航的副本");
    }
    const usable = (Array.isArray(entries) ? entries : [])
      .filter((entry) => entry && (entry.label || entry.title) && (entry.sectionId || entry.href));
    if (!usable.length) throw new Error("先生成并应用目录，再导出副本");
    const source = await this.app.vault.readBinary(file);
    const bytes = await buildNavigationEpub(source, usable);
    const dir = String(file.path || "").split("/").slice(0, -1).join("/");
    const target = qiaomuReaderPath(freeBookPath(
      dir,
      `${file.basename || "book"}（带导航）.epub`,
      (candidate) => Boolean(this.app.vault.getAbstractFileByPath(candidate)),
    ));
    await this.app.vault.createBinary(target, bytes);
    return { path: target, name: target.split("/").pop() || target, bytes: bytes.length };
  }
  // AZW3 is a KF8 container, not an EPUB ZIP. Calibre makes a clean EPUB
  // intermediate; the generated titles are located in that copy and the
  // portable nav/NCX is written before converting it back to AZW3.
  async exportAzw3WithToc(bookPath, entries = []) {
    const file = this.app.vault.getAbstractFileByPath(String(bookPath || ""));
    if (!file || String(file.extension || "").toLowerCase() !== "azw3") {
      throw new Error("只有 AZW3 可以导出带导航的 AZW3 副本");
    }
    const usable = (Array.isArray(entries) ? entries : [])
      .filter((entry) => entry && (entry.label || entry.title));
    if (!usable.length) throw new Error("先生成并应用 AZW3 目录，再导出副本");
    const bridge = this.calibreBridge();
    if (!bridge?.convert) throw new Error("导出 AZW3 需要桌面版和 Calibre");
    const dataRoot = String(window.qbrDesktop?.paths?.dataRoot || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!dataRoot) throw new Error("找不到临时目录；请在桌面应用中使用此功能");
    const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const tempDir = `${dataRoot}/toc-export/${stamp}`;
    const sourceEpub = `${tempDir}/source.epub`;
    const navEpub = `${tempDir}/navigation.epub`;
    const targetAzw3 = `${tempDir}/navigation.azw3`;
    const cleanup = async () => {
      try { await this.app.vault.adapter.remove(tempDir); } catch { /* temp only */ }
    };
    try {
      const converted = await bridge.convert({
        source: this._bookAbsolute(file.path),
        out: sourceEpub,
        settings: this.settings,
      });
      if (!converted?.ok) throw new Error(String(converted?.error || "AZW3 转 EPUB 失败"));
      const sourceBytes = await this.app.vault.adapter.readBinary(sourceEpub);
      const navBytes = await buildNavigationEpubFromTitles(sourceBytes, usable);
      await this.app.vault.adapter.writeBinary(navEpub, navBytes);
      const final = await bridge.convert({
        source: navEpub,
        out: targetAzw3,
        settings: this.settings,
      });
      if (!final?.ok) throw new Error(String(final?.error || "EPUB 转 AZW3 失败"));
      const bytes = await this.app.vault.adapter.readBinary(targetAzw3);
      const dir = String(file.path || "").split("/").slice(0, -1).join("/");
      const target = qiaomuReaderPath(freeBookPath(
        dir,
        `${file.basename || "book"}（带导航）.azw3`,
        (candidate) => Boolean(this.app.vault.getAbstractFileByPath(candidate)),
      ));
      await this.app.vault.createBinary(target, bytes);
      return { path: target, name: target.split("/").pop() || target, bytes: bytes.byteLength };
    } finally {
      await cleanup();
    }
  }
  // ── OCR text layer completion marker ──────────────────────────────────────
  // derived/ocr-done.json (same mtime:size stamp): once the layer is fully
  // generated the reader skips the queue, and its progress bar, on later opens.
  async _ocrDonePath(bookPath) {
    const { folder } = await this._readingStoreFor(bookPath).ensureBook(bookPath, this._bookMeta(bookPath));
    return `${this._readingRootFor(bookPath)}/${folder}/derived/ocr-done.json`;
  }
  async ocrTextLayerComplete(bookPath, stamp = "") {
    try {
      const rel = await this._ocrDonePath(bookPath);
      const adapter = this.app.vault.adapter;
      if (!rel || !adapter?.read || !(await adapter.exists(rel))) return false;
      const payload = JSON.parse(await adapter.read(rel));
      const data = payload?.data || payload;
      if (!data?.done) return false;
      if (stamp && data.stamp && data.stamp !== stamp) return false;
      return true;
    } catch { return false; }
  }
  async markOcrTextLayerComplete(bookPath, stamp = "") {
    try {
      const rel = await this._ocrDonePath(bookPath);
      const adapter = this.app.vault.adapter;
      if (!rel || !adapter?.write) return false;
      const dir = rel.split("/").slice(0, -1).join("/");
      if (adapter.mkdir && dir && !(await adapter.exists(dir))) await adapter.mkdir(dir).catch(() => {});
      await adapter.write(rel, JSON.stringify({ schemaVersion: 1, data: { done: true, stamp } }, null, 2));
      return true;
    } catch { return false; }
  }
  // ── web search (DeepSeek Search) ─────────────────────────────────────────
  webSearchBridge() {
    return typeof window !== "undefined" ? window.qbrDesktop?.webSearch || null : null;
  }
  deepseekSearchConfig() {
    const s = this.settings || {};
    const readSecret = (id) => this.app.secretStorage?.getSecret?.(id) || "";
    return {
      enabled: s.aiWebSearchEnabled !== false,
      key: resolveDeepseekSearchKey(s, readSecret),
      base: String(s.aiWebSearchBase || "").trim() || "https://api.deepseek.com",
    };
  }
  webSearchAvailable() {
    const config = this.deepseekSearchConfig();
    return config.enabled && Boolean(config.key) && Boolean(this.webSearchBridge()?.search);
  }
  async searchWeb(query, options = {}) {
    const bridge = this.webSearchBridge();
    const config = this.deepseekSearchConfig();
    if (!config.enabled) throw new Error("联网搜索已在设置中关闭");
    if (!config.key) throw new Error("还没有配置 DeepSeek Search Key");
    if (!bridge?.search) throw new Error("当前环境不支持联网搜索");
    const report = await bridge.search({
      key: config.key,
      base: config.base,
      query: String(query || "").trim(),
      count: options.count,
      oriQuestion: options.oriQuestion || "",
      needContent: options.needContent === true,
    });
    return report;
  }
  async fetchWeb(url) {
    const bridge = this.webSearchBridge();
    const config = this.deepseekSearchConfig();
    if (!config.enabled) throw new Error("联网搜索已在设置中关闭");
    if (!config.key) throw new Error("还没有配置 DeepSeek Search Key");
    if (!bridge?.fetchUrl) throw new Error("当前环境不支持网页抓取");
    return bridge.fetchUrl({ key: config.key, base: config.base, url: String(url || "").trim() });
  }
  // ── online book search and downloads ──────────────────────────────────────
  booksBridge() {
    return typeof window !== "undefined" ? window.qbrDesktop?.books || null : null;
  }
  async searchOnlineBooks(query, handlers = {}) {
    const bridge = this.booksBridge();
    if (!bridge?.search) throw new Error(qiaomuReaderTranslate("search-online-needs-desktop"));
    return bridge.search({ sources: this.settings.downloadSources || [], query }, handlers.onSource);
  }
  async downloadBook(jobId, result, handlers = {}) {
    const bridge = this.booksBridge();
    if (!bridge?.download) throw new Error(qiaomuReaderTranslate("search-online-needs-desktop"));
    let settle = () => {};
    const finished = new Promise((resolve) => { settle = resolve; });
    await bridge.download({ jobId, result }, (event) => {
      if (event?.kind === "progress") handlers.onProgress?.(event);
      else if (event?.kind === "done") settle(event);
    });
    const outcome = await finished;
    return outcome;
  }
  cancelBookDownload(jobId) {
    try { return Boolean(this.booksBridge()?.cancel?.(jobId)); }
    catch { return false; }
  }
  // Opens the source's page in the shared book session so the reader can sign
  // in; resolves when that window closes (ok even if the bridge is missing).
  async openBookLogin(url) {
    try {
      const bridge = this.booksBridge();
      if (!bridge?.login) return { ok: false, error: qiaomuReaderTranslate("search-online-needs-desktop") };
      return await bridge.login(String(url || ""));
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  }
  async bookSessionReady(url) {
    try { return Boolean(await this.booksBridge()?.session?.(String(url || ""))); }
    catch { return false; }
  }
  // Reading traces (and MinerU's raw output) live inside the vault so they sync,
  // but they are not library books; every book listing filters them out.
  isLibraryBook(file) {
    const path = String(file?.path || "");
    if (!path) return false;
    const normalized = path.replace(/\\/g, "/");
    const image = IMAGE_BOOK_EXTENSIONS.includes(String(file?.extension || "").toLowerCase());
    if (isIntermediateAssetPath(normalized, { image })) return false;
    const hidden = [this._readingRoot(), this._dataFolder?.(), this.manifest?.dir]
      .filter(Boolean)
      .map((root) => String(root).replace(/\\/g, "/").replace(/\/+$/, ""));
    return !hidden.some((root) => normalized === root || normalized.startsWith(`${root}/`));
  }
  // After a successful MinerU run only the layout JSON is kept; the uploaded
  // copy, equations and figure crops are byproducts nobody reads.
  async pruneOcrDerived(bookPath) {
    try {
      const { folder } = await this._readingStoreFor(bookPath).ensureBook(bookPath, this._bookMeta(bookPath));
      const base = `${this._readingRootFor(bookPath)}/${folder}/derived/mineru`;
      const adapter = this.app.vault.adapter;
      // A directory is kept when it (or a descendant) holds the layout JSON;
      // everything else goes. The uploaded copy and figure crops are not read.
      // The desktop adapter returns Node fs.Stats (isDirectory()), while the
      // Obsidian adapter returns entries with a string type; accept both.
      const isFolder = (stat) => stat?.type === "folder"
        || (typeof stat?.isDirectory === "function" && stat.isDirectory());
      const walk = async (dir) => {
        const names = await adapter.list(dir);
        if (!Array.isArray(names)) throw new Error(`could not list ${dir}`);
        let kept = 0;
        for (const name of names) {
          const full = `${dir}/${name}`;
          const stat = await adapter.stat(full);
          if (!stat) continue;
          if (isFolder(stat)) { kept += await walk(full); continue; }
          if (/layout\.json$/i.test(name)) { kept += 1; continue; }
          await adapter.remove(full).catch(() => {});
        }
        if (!kept) await adapter.remove(dir).catch(() => {});
        return kept;
      };
      // Do not prune when the output directory does not exist (or cannot be
      // inspected): a transient list error must never delete the text source.
      const stat = await adapter.stat(base).catch(() => null);
      if (!stat) return;
      await walk(base);
    } catch (error) {
      console.warn("UV Reader: could not prune the MinerU output", error);
    }
  }
  // Phase 1 of hybrid mode: MinerU layout analysis (token from MINERU_API_KEY
  // in the desktop environment). The result is recorded in book.json so later
  // opens skip this step.
  async buildOcrTextSource(bookPath, { jobId, onProgress, timeout } = {}) {
    const bridge = this.ocrBridge();
    if (!bridge?.textSource) throw new Error(qiaomuReaderTranslate("ocr-needs-desktop"));
    const { folder } = await this._readingStoreFor(bookPath).ensureBook(bookPath, this._bookMeta(bookPath));
    const outRel = `${this._readingRootFor(bookPath)}/${folder}/derived/mineru`;
    let settle = () => {};
    const finished = new Promise((resolve) => { settle = resolve; });
    await bridge.textSource({
      settings: this.ocrSidecarSettings(),
      request: { jobId, source: this._bookAbsolute(bookPath), out: this._vaultAbsolute(outRel), timeout },
    }, (event) => {
      if (event?.kind === "progress") onProgress?.(event);
      else if (event?.kind === "done") settle(event);
    });
    const result = await finished;
    if (result?.ok && result.layout) {
      const root = String(globalThis.window?.qbrDesktop?.paths?.vaultRoot || "").replace(/\\/g, "/").replace(/\/+$/, "");
      const normalized = String(result.layout).replace(/\\/g, "/");
      const rel = root && normalized.toLowerCase().startsWith(`${root.toLowerCase()}/`)
        ? normalized.slice(root.length + 1)
        : normalized;
      await this._readingStoreFor(bookPath).updateBookMeta(bookPath, {
        derived: { textSource: rel, textSourceAt: Date.now() },
      });
      // Finish cleanup before reporting the job, so a session opening right
      // after the build cannot race a directory removal.
      await this.pruneOcrDerived(bookPath);
    }
    return result;
  }
  // Per-page text layers while a scan is open: one warm sidecar process, pages
  // fetched in the order the reader prefers (current page first).
  async openOcrSession(bookPath) {
    const bridge = this.ocrBridge();
    if (!bridge?.session) throw new Error(qiaomuReaderTranslate("ocr-needs-desktop"));
    let textSource = "";
    try { textSource = await this.ocrTextSourceFor(bookPath); }
    catch { textSource = ""; }
    return bridge.session({
      action: "open",
      settings: this.ocrSidecarSettings(),
      source: this._bookAbsolute(bookPath),
      textSource,
    });
  }
  fetchOcrPage(sessionId, pageNumber) {
    const bridge = this.ocrBridge();
    if (!bridge?.session) return Promise.reject(new Error(qiaomuReaderTranslate("ocr-needs-desktop")));
    return bridge.session({ action: "page", sessionId, page: pageNumber });
  }
  closeOcrSession(sessionId) {
    if (!sessionId) return false;
    try { return Boolean(this.ocrBridge()?.session?.({ action: "close", sessionId })); }
    catch { return false; }
  }
  // Identity of a book for the per-book folder: vault files know their title
  // and stats, files opened by path fall back to the file name.
  _bookMeta(bookPath) {
    const file = this.app.vault.getAbstractFileByPath(bookPath);
    return {
      title: file?.basename || String(bookPath).split("/").pop() || "",
      format: file?.extension || "",
      sourcePath: bookPath,
      size: file?.stat?.size || 0,
      mtime: file?.stat?.mtime || 0,
    };
  }
  _progressFilePath() {
    const folder = this._dataFolder();
    return qiaomuReaderPath(folder ? `${folder}/reading-progress.json` : "reading-progress.json");
  }
  _progressRecoveryFilePath() {
    return qiaomuReaderPath(`${this.manifest.dir}/reading-progress-recovery.json`);
  }
  _storeRecoveryHint() {
    const folder = this._dataFolder();
    if (folder) return qiaomuReaderPath(`${folder}/_reader-rescue`);
    if (this._lastBookPath && this._lastBookPath.includes("/")) {
      return qiaomuReaderPath(`${this._lastBookPath.slice(0, this._lastBookPath.lastIndexOf("/"))}/_reader-rescue`);
    }
    return "";
  }
  async loadAll() { // persisted data in, normalized settings + migrated state + restored reading state out
    const saved = await this.loadData();
    this._mergeDefaultSettings(saved);
    await this._applyLegacySettingMigrations();
    applyDeviceProfile(this.settings); if (this.settings.pageTurnAnimation == null) this.settings.pageTurnAnimation = true;
    this._applyLanguageDefaults();
    await this._migrateChineseDefaults();
    await this._restoreReadingState(saved);
    await this._repairBookNoteState();
    await this._adoptLegacyProgress(saved);
  }
  _mergeDefaultSettings(saved) {
    this.settings = { ...DEFAULT, ...(saved?.settings ?? {}) };
    this.settings.aiModels = { ...(this.settings.aiModels || {}) };
    this.settings.aiSecrets = { ...(this.settings.aiSecrets || {}) };
    this.settings.aiBases = { ...(this.settings.aiBases || {}) };
    this.settings.aiThinking = { ...(this.settings.aiThinking || {}) };
    this.settings.aiCapabilities = normalizeAiCapabilities(this.settings.aiCapabilities);
    this.settings.aiChatHistory = normalizeAiChatHistory(this.settings.aiChatHistory);
    this.settings.downloadSources = normalizeBookSources(this.settings.downloadSources);
    // Existing installs keep their saved list, which never gains new defaults
    // on its own: surface PDF Drive once (Open Library/archive are dropped by
    // the normaliser above).
    if (!this.settings.downloadSourcesNew?.pdfdrive && !this.settings.downloadSources.some((source) => source.id === "pdfdrive")) {
      this.settings.downloadSources.push({ id: "pdfdrive", name: "PDF Drive", url: "https://pdfdrive.pw", kind: "pdfdrive", enabled: true });
    }
    this.settings.downloadSourcesNew = { ...(this.settings.downloadSourcesNew || {}), pdfdrive: true };
    this.settings.locationMarks = normalizeLocationMarks(this.settings.locationMarks);
    if (this.settings.aiProvider && this.settings.aiModel && !this.settings.aiModels[this.settings.aiProvider]) {
      this.settings.aiModels[this.settings.aiProvider] = this.settings.aiModel;
    }
    this.settings.aiModel = this.settings.aiProvider
      ? this.settings.aiModels[this.settings.aiProvider] || ""
      : "";
  }
  async _applyLegacySettingMigrations() {
    // The old built-in quote template accidentally exposed the Russian word
    // "из" ("from") in every locale. Only rewrite that exact template fragment;
    // a genuinely custom template otherwise remains untouched.
    if (this.settings.quoteTemplate) {
      this.settings.quoteTemplate = this.settings.quoteTemplate.replace(/—\s+из\s+(?=\[\[\{book\}\]\])/giu, "— ");
    }
    let settingsMigrated = false;
    // The CLI/ACP providers were replaced by the pi-ai runtime, which only
    // speaks HTTP providers. Drop their stored paths/effort settings and reset
    // a removed provider so the reader can pick a service again.
    const REMOVED_CLI_PROVIDERS = new Set(["codex-cli", "claude-cli", "grok-cli", "kimi-cli", "zcode-cli"]);
    if (this.settings.aiCliPaths || this.settings.aiAcpPaths || this.settings.aiCliEfforts) {
      delete this.settings.aiCliPaths;
      delete this.settings.aiAcpPaths;
      delete this.settings.aiCliEfforts;
      settingsMigrated = true;
    }
    if (REMOVED_CLI_PROVIDERS.has(this.settings.aiProvider)) {
      this.settings.aiProvider = "";
      this.settings.aiEnabled = false;
      this.settings.aiNeedsVerification = false;
      settingsMigrated = true;
    }
    // v3.3 replaces the old colour names with purpose-built reading themes.
    // Migrate both the shared appearance and any per-device profiles once.
    const migratedTheme = migrateReaderTheme(this.settings.theme);
    if (migratedTheme !== this.settings.theme) settingsMigrated = true;
    this.settings.theme = migratedTheme;
    for (const profile of Object.values(this.settings.deviceProfiles || {})) {
      if (profile && profile.theme) {
        const migratedProfileTheme = migrateReaderTheme(profile.theme);
        if (migratedProfileTheme !== profile.theme) settingsMigrated = true;
        profile.theme = migratedProfileTheme;
      }
    }
    if (this.settings.aiProvider === "local") {
      this.settings.aiProvider = "ollama";
      settingsMigrated = true;
    }
    // Removed provider presets keep working as a custom OpenAI-compatible
    // endpoint. Preserve the endpoint, model and key reference instead of
    // clearing a setup the reader already paid for and verified.
    if (migrateRetiredAiProvider(this.settings)) settingsMigrated = true;
    // Unknown providers must not send a saved key to a different service.
    if (this.settings.aiProvider && !aiProviderFor(this.settings.aiProvider)) {
      this.settings.aiProvider = "";
      this.settings.aiEnabled = false;
      settingsMigrated = true;
    }
    // Move legacy plaintext keys out of data.json on modern Obsidian.
    // The retired service key is preserved as a secret but not selected.
    if (this.settings.aiKey && this.app.secretStorage) {
      const secretId = this.settings.aiProvider
        ? `qiaomu-book-reader-${this.settings.aiProvider}`
        : "qiaomu-book-reader-legacy-key";
      this.app.secretStorage.setSecret(secretId, this.settings.aiKey);
      if (this.settings.aiProvider) this.settings.aiSecret = secretId;
      this.settings.aiKey = "";
      settingsMigrated = true;
    }
    // Versions before 4.2.13 kept one selected secret and endpoint override
    // globally. Associate those values only with the provider that owned them,
    // then remove the global references so they cannot leak across providers.
    const legacyAiProvider = this.settings.aiProvider;
    if (this.settings.aiSecret) {
      if (legacyAiProvider && !this.settings.aiSecrets[legacyAiProvider]) {
        this.settings.aiSecrets[legacyAiProvider] = this.settings.aiSecret;
      }
      this.settings.aiSecret = "";
      settingsMigrated = true;
    }
    if (this.settings.aiBase) {
      if (legacyAiProvider && !this.settings.aiBases[legacyAiProvider]) {
        this.settings.aiBases[legacyAiProvider] = normalizeAiBase(this.settings.aiBase);
      }
      this.settings.aiBase = "";
      settingsMigrated = true;
    }
    // Retired settings from the Obsidian-companion era. Keeping them in the
    // saved object only makes future migrations and backups noisier.
    for (const key of [
      "figuresShownByDefault", "quoteBacklinkLabel", "syncMode", "libTheme",
      "languagePicked", "aiQuickPrompts", "quoteBacklinks", "vAlign", "maxLineCh",
      "cfiBacklinksMigrated", "iconBacklinksMigrated",
    ]) {
      if (key in this.settings) {
        delete this.settings[key];
        settingsMigrated = true;
      }
    }
    if (settingsMigrated) await this._saveLocalData();
  }
  _applyLanguageDefaults() {
    // UV Reader is Chinese-first. Existing explicit language choices
    // stay untouched; every fresh install and every legacy install that never
    // chose a language starts in Simplified Chinese, regardless of OS locale.
    if (!this.settings.language) this.settings.language = "zh";
    // Publish the chosen UI language so qiaomuReaderTranslate() (module-level i18n helper) can read it.
    this.settings.language = normalizeUiLanguage(this.settings.language);
    qiaomuReaderSetLanguage(this.settings.language);
  }
  async _migrateChineseDefaults() {
    // Older builds persisted Russian translation/AI targets even when the user
    // never touched those controls. Move only those untouched legacy defaults
    // to Chinese; any deliberate non-Russian choice remains intact.
    if (this.settings.chineseDefaultsMigrated) return;
    if (this.settings.translateTo === "ru") this.settings.translateTo = "zh-CN";
    if (this.settings.aiInto === "english-2") this.settings.aiInto = "中文";
    this.settings.chineseDefaultsMigrated = true; await this._saveLocalData();
  }
  async _restoreReadingState(saved) {
    await this._loadThumbCache(saved);
    this.progressBackups = saved?.progressBackups ?? {};
    this.highlightsBackups = saved?.highlightsBackups ?? {};
    this._lastBookPath = saved?.lastBookPath || "";
    if (this.settings.storageLayout === "books") {
      await this._loadBooksLayout();
      return;
    }
    this.progress = (await this._loadProgressFromVault()) || {};
    this.highlights = (await this._loadHighlightsFromVault()) || {};
    this.pins = (await this._loadPinsFromVault()) || {};
    await this._migrateToBooksLayout();
    // A fresh migration also adopts the conversations right away; the legacy
    // history file stays a mirror until every write landed.
    if (this.settings.storageLayout === "books") await this._loadBooksLayout();
  }
  // Per-book layout: every book's traces load from its own folder. The index
  // is the authority for which books exist; a missing file simply means the
  // book has no data of that kind yet. Pending writes drain first so a refresh
  // right after a save never reads a stale file.
  async _readBooksLayout(bookPath) {
    const store = bookPath ? this._readingStoreFor(bookPath) : this._readingStore();
    await store.drain();
    if (bookPath && (await store.readIndex()).books[bookPath]) {
      const values = await store.loadBook(bookPath);
      return { bookPaths: [bookPath], values: { [bookPath]: values } };
    }
    let index = await store.readIndex();
    if (!Object.keys(index.books).length) {
      // The index is a cache; if it is gone the book.json files rebuild it.
      index = await store.rebuildIndex(this.app.vault.getFiles().map((file) => ({
        bookPath: file.path,
        title: file.basename,
        format: file.extension,
      })));
    }
    const bookPaths = vaultBookPaths(Object.keys(index.books), String(this.app.vault.adapter?.getBasePath?.() || ""));
    const values = {};
    await Promise.all(bookPaths.map(async (path) => { values[path] = await store.loadBook(path); }));
    return { bookPaths, values };
  }
  // Replaces one kind of one book in memory from disk; a file that lost all of
  // its content clears the entry instead of keeping a phantom.
  _adoptBooksLayout(result, kind) {
    if (!result) return;
    for (const bookPath of result.bookPaths) {
      const value = result.values[bookPath]?.[kind];
      const map = kind === "progress" ? this.progress : kind === "highlights" ? this.highlights : this.pins;
      if (kind === "progress" ? value && Object.keys(value).length : value?.length) map[bookPath] = value;
      else delete map[bookPath];
    }
  }
  async _loadBooksLayout() {
    const result = await this._readBooksLayout();
    this.progress = {};
    this.highlights = {};
    this.pins = {};
    for (const kind of ["progress", "highlights", "pins"]) this._adoptBooksLayout(result, kind);
    await this._restoreAiChats(result);
    await this._migrateAiAttachments();
    const drafts = {};
    const marks = [];
    for (const [bookPath, values] of Object.entries(result?.values || {})) {
      if (values.drafts?.text) drafts[bookPath] = values.drafts;
      for (const mark of values.marks || []) {
        if (mark?.id) marks.push({ ...mark, bookPath: mark.bookPath || bookPath });
      }
    }
    this._loadedDrafts = drafts;
    await this._restoreLocationMarks(marks);
  }

  // Space books keep their reading data inside the space:
  //   Spaces/<name>/reading/<book folder>/
  // Load it lazily; existing global data for the same book is copied once so an
  // upgrade does not lose progress, highlights, drafts, bookmarks or chats.
  async loadSpaceBookReading(bookPath) {
    if (this.settings.storageLayout !== "books" || !this._spaceRootForPath(bookPath)) return false;
    if (this._spaceLoaded.has(bookPath)) return true;
    const store = this._readingStoreFor(bookPath);
    const meta = this._bookMeta(bookPath);
    try {
      const localIndex = await store.readIndex();
      if (!localIndex.books[bookPath]) {
        const global = this._readingStore();
        const globalIndex = await global.readIndex();
        if (globalIndex.books[bookPath]) {
          const old = await global.loadBook(bookPath);
          for (const kind of ["progress", "highlights", "pins", "drafts", "marks"]) {
            const value = old[kind];
            if (!value) continue;
            if (kind === "progress" && !Object.keys(value).length) continue;
            if (Array.isArray(value) && !value.length) continue;
            if (kind === "drafts" && !value.text) continue;
            await store.saveBook(bookPath, kind, value, meta).catch(() => false);
          }
          for (const chat of old.chats || []) {
            await store.saveChat(bookPath, chat, meta).catch(() => false);
          }
        }
      }
    } catch (error) {
      console.error("UV Reader: could not migrate space reading data", error);
    }
    const values = await store.loadBook(bookPath);
    if (values.progress) this.progress[bookPath] = values.progress;
    if (values.highlights) this.highlights[bookPath] = values.highlights;
    if (values.pins) this.pins[bookPath] = values.pins;
    if (values.drafts?.text) this._loadedDrafts[bookPath] = values.drafts;
    if (Array.isArray(values.marks) && values.marks.length) {
      const known = new Set((this.settings.locationMarks || []).map((mark) => mark?.id).filter(Boolean));
      const extra = values.marks
        .filter((mark) => mark?.id && !known.has(mark.id))
        .map((mark) => ({ ...mark, bookPath: mark.bookPath || bookPath }));
      if (extra.length) {
        this.settings.locationMarks = normalizeLocationMarks([...(this.settings.locationMarks || []), ...extra]);
        const byBook = this._marksByBook instanceof Map ? this._marksByBook : new Map();
        byBook.set(bookPath, [...(byBook.get(bookPath) || []), ...extra]);
        this._marksByBook = byBook;
      }
    }
    if (Array.isArray(values.chats) && values.chats.length) {
      if (!Array.isArray(this.settings.aiChatHistory)) this.settings.aiChatHistory = [];
      const known = new Set((this.settings.aiChatHistory || []).map((chat) => chat?.id).filter(Boolean));
      let added = false;
      for (const chat of values.chats) {
        if (!chat?.id || known.has(chat.id)) continue;
        this.settings.aiChatHistory.push({ ...chat, bookPath: chat.bookPath || bookPath });
        known.add(chat.id);
        added = true;
      }
      if (added) {
        this.settings.aiChatHistory.sort((a, b) => (Number(b?.updatedAt) || 0) - (Number(a?.updatedAt) || 0));
      }
    }
    await this._adoptSpaceBookNote(bookPath);
    this._spaceLoaded.add(bookPath);
    return true;
  }
  async _adoptSpaceBookNote(bookPath) {
    const folder = this._spaceNotesFolderForBook(bookPath);
    if (!folder) return null;
    const links = this.settings.bookNoteLinks;
    const current = String(links?.[bookPath] || "");
    if (!current || current.startsWith(`${folder}/`)) return null;
    const note = this.app.vault.getAbstractFileByPath(current);
    if (!(note instanceof TFile)) return null;
    const base = note.basename;
    let target = `${folder}/${base}.md`;
    let index = 2;
    while (this.app.vault.getAbstractFileByPath(target)) target = `${folder}/${base} (${index++}).md`;
    try {
      await this.app.vault.createFolder(folder).catch(() => {});
      const copy = await this.app.vault.create(target, await this.app.vault.read(note));
      if (copy instanceof TFile) {
        this.settings.bookNoteLinks[bookPath] = copy.path;
        await this.saveAll();
        return copy;
      }
    } catch (error) {
      console.error("UV Reader: could not move the book note into its space", error);
    }
    return null;
  }
  async loadSpaceReading(spaceRoot) {
    const root = String(spaceRoot || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!root || this.settings.storageLayout !== "books") return 0;
    const base = String(this.app.vault.adapter?.getBasePath?.() || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const relativeRoot = base && root.toLowerCase().startsWith(`${base.toLowerCase()}/`)
      ? root.slice(base.length + 1)
      : spaceVaultRelative(root, base);
    const prefix = `${relativeRoot.replace(/^\/+/, "")}/books/`.replace(/\\/g, "/").toLowerCase();
    const books = this.app.vault.getFiles().filter((file) => (
      file.path.replace(/\\/g, "/").toLowerCase().startsWith(prefix)
    ));
    let loaded = 0;
    for (const file of books) {
      if (await this.loadSpaceBookReading(file.path)) loaded += 1;
    }
    return loaded;
  }
  // Reading-position bookmarks live in their book's folder like the rest of the
  // traces. Bookmarks that only exist in the plugin data are adopted once.
  async _restoreLocationMarks(stored) {
    const known = new Set(stored.map((mark) => mark?.id).filter(Boolean));
    const legacy = normalizeLocationMarks(this.settings.locationMarks);
    const adopt = legacy.filter((mark) => mark?.id && mark.bookPath && !known.has(mark.id));
    const all = normalizeLocationMarks([...stored, ...adopt]);
    this.settings.locationMarks = all;
    const byBook = new Map();
    for (const mark of all) {
      if (!mark.bookPath) continue;
      const list = byBook.get(mark.bookPath) || [];
      list.push(mark);
      byBook.set(mark.bookPath, list);
    }
    this._marksByBook = byBook;
    if (!adopt.length) { this._marksAdopted = true; return; }
    const written = await Promise.all([...new Set(adopt.map((mark) => mark.bookPath))].map((bookPath) => (
      this._readingStoreFor(bookPath).saveBook(bookPath, "marks", byBook.get(bookPath) || [], this._bookMeta(bookPath))
        .then(() => true).catch(() => false)
    )));
    this._marksAdopted = written.every(Boolean);
    if (!this._marksAdopted) console.error("UV Reader: some bookmarks could not be adopted; the plugin data stays authoritative");
  }
  // Called after the bookmark panel changed the in-memory list. Books that lost
  // their last bookmark get their file removed.
  async saveLocationMarks(items = this.settings.locationMarks) {
    const groups = new Map();
    for (const mark of normalizeLocationMarks(items)) {
      if (!mark.bookPath) continue;
      const list = groups.get(mark.bookPath) || [];
      list.push(mark);
      groups.set(mark.bookPath, list);
    }
    const previous = this._marksByBook || new Map();
    this._marksByBook = groups;
    if (this.settings.storageLayout !== "books" || !this._marksAdopted) return false;
    await Promise.all([...groups].map(([bookPath, list]) => (
      this._readingStoreFor(bookPath).saveBook(bookPath, "marks", list, this._bookMeta(bookPath)).catch(() => false)
    )));
    for (const bookPath of previous.keys()) {
      if (!groups.has(bookPath)) await this._readingStoreFor(bookPath).clearBook(bookPath, "marks").catch(() => false);
    }
    return true;
  }
  // Conversations follow their book's folder. The in-memory history is the
  // working copy: the store's copies come first, conversations that only exist
  // in the legacy history are adopted once, and chats without a book stay in
  // the host's history file.
  async _restoreAiChats(result) {
    const stored = [];
    for (const [bookPath, values] of Object.entries(result?.values || {})) {
      for (const chat of values.chats || []) {
        const [normalized] = normalizeAiChatHistory([{ ...chat, bookPath: chat.bookPath || bookPath }]);
        if (normalized) stored.push(normalized);
      }
    }
    const legacy = Array.isArray(this.settings.aiChatHistory) ? this.settings.aiChatHistory : [];
    const known = new Set(stored.map((chat) => chat?.id).filter(Boolean));
    const adopt = legacy.filter((chat) => chat?.id && chat.bookPath && !known.has(chat.id));
    const bookless = legacy.filter((chat) => chat?.id && !chat.bookPath);
    this.settings.aiChatHistory = [...stored, ...adopt, ...bookless]
      .sort((a, b) => (Number(b?.updatedAt) || 0) - (Number(a?.updatedAt) || 0));
    if (!adopt.length) { this._aiChatsAdopted = true; return; }
    const written = await Promise.all(adopt.map((chat) =>
      this._readingStoreFor(chat.bookPath).saveChat(chat.bookPath, chat, this._bookMeta(chat.bookPath)).then(() => true).catch(() => false)));
    // Only drop the legacy history from the host file once every conversation
    // is safely in its book folder.
    this._aiChatsAdopted = written.every(Boolean);
    if (!this._aiChatsAdopted) console.error("UV Reader: some conversations could not be adopted; the host history stays authoritative");
  }
  // Moves attachment bytes that older conversations still reference from the
  // global ai-files folder into the book's own attachments folder and rewrites
  // the stored path. Runs once per startup and is a no-op afterwards.
  async _migrateAiAttachments() {
    if (this.settings.storageLayout !== "books") return 0;
    const adapter = this.app.vault.adapter;
    const legacyPrefix = `${String(this.settings.dataFolder || "plugin").replace(/[\\/]+$/, "")}/ai-files/`;
    let moved = 0;
    for (const chat of this.settings.aiChatHistory || []) {
      const bookPath = chat?.bookPath || "";
      if (!bookPath || !Array.isArray(chat.turns)) continue;
      let dirty = false;
      for (const turn of chat.turns) {
        for (const attachment of turn?.attachments || []) {
          const file = attachment?.file || "";
          if (!file.startsWith(legacyPrefix)) continue;
          const name = file.slice(legacyPrefix.length);
          if (!name) continue;
          try {
            const target = await this.resolveAttachmentPath(bookPath, attachment);
            if (!target) continue;
            if (await adapter.exists(target)) { attachment.file = target; dirty = true; continue; }
            if (!await adapter.exists(file)) continue;
            const dir = target.substring(0, target.lastIndexOf("/"));
            if (dir && !this.app.vault.getAbstractFileByPath(dir)) {
              await this.app.vault.createFolder(dir).catch(() => {});
            }
            await adapter.rename(file, target);
            attachment.file = target;
            moved += 1;
            dirty = true;
          } catch (error) {
            console.error("UV Reader: could not move an attachment into the book folder", error);
          }
        }
      }
      if (dirty) await this.saveAiChatRecord(chat);
    }
    if (moved) console.info(`UV Reader: moved ${moved} attachment(s) into their book folders`);
    return moved;
  }
  // ── reading projects ───────────────────────────────────────────────────────
  // A project groups the moveable traces (progress, highlights, drafts,
  // conversations, attachments) of related books; identity, pinned pinyin and
  // bookmarks stay in each book's own folder.
  async listReadingProjects() {
    if (this.settings.storageLayout !== "books") return [];
    try { return await this._readingStore().listProjects(); }
    catch (error) {
      console.error("UV Reader: could not read the reading projects", error);
      return [];
    }
  }
  async createReadingProject(name) {
    if (this.settings.storageLayout !== "books") return "";
    return this._readingStore().createProject(name);
  }
  async moveBookToReadingProject(bookPath, project) {
    if (this.settings.storageLayout !== "books" || !bookPath) return false;
    return this._readingStoreFor(bookPath).moveBook(bookPath, project);
  }
  async removeBookFromReadingProject(bookPath) {
    return this.moveBookToReadingProject(bookPath, "");
  }
  async deleteReadingProject(name) {
    if (this.settings.storageLayout !== "books") return { moved: [], failed: [] };
    return this._readingStore().deleteProject(name, { moveBooks: true });
  }
  async readingProjectOf(bookPath) {
    if (this.settings.storageLayout !== "books" || !bookPath) return "";
    try {
      const index = await this._readingStoreFor(bookPath).readIndex();
      return String(index.books[bookPath]?.project || "");
    } catch {
      return "";
    }
  }
  // Called by the conversation panel after it updates the in-memory history.
  async saveAiChatRecord(chat) {
    const bookPath = chat?.bookPath || "";
    if (this.settings.storageLayout !== "books" || !bookPath || !chat?.id) return false;
    try {
      await this._readingStoreFor(bookPath).saveChat(bookPath, chat, this._bookMeta(bookPath));
      return true;
    } catch (error) {
      console.error("UV Reader: could not save the conversation into the book folder", error);
      return false;
    }
  }
  async removeAiChatRecords(records) {
    if (this.settings.storageLayout !== "books") return false;
    await Promise.all((records || []).map((chat) =>
      chat?.id && chat.bookPath ? this._readingStoreFor(chat.bookPath).deleteChat(chat.bookPath, chat.id).catch(() => false) : false));
    return true;
  }
  // One-time move from the three global files into per-book folders. Verified
  // writes run book by book; the layout flag flips only on full success, so a
  // failure (or a downgrade) keeps the legacy files authoritative.
  async _migrateToBooksLayout() {
    const store = this._readingStore();
    const bookPaths = new Set([
      ...Object.keys(this.progress || {}),
      ...Object.keys(this.highlights || {}),
      ...Object.keys(this.pins || {}),
    ]);
    const finish = async (payload = {}) => {
      Object.assign(this.settings, {
        storageLayout: "books",
        storageMigratedAt: Date.now(),
        storageMigrationError: "",
      }, payload);
      await this._archiveLegacyStores();
      await this._saveLocalData();
    };
    if (!bookPaths.size) {
      await finish();
      return { books: 0, files: 0 };
    }
    const titles = {};
    for (const bookPath of bookPaths) titles[bookPath] = this._bookMeta(bookPath);
    try {
      const report = await store.migrate({
        progress: this.progress,
        highlights: this.highlights,
        pins: this.pins,
        notes: this.settings.bookNoteLinks || {},
        titles,
      });
      if (report.errors.length) throw new Error(report.errors[0].message);
      await finish();
      console.info(`UV Reader: reading data moved to per-book folders (${report.books} books, ${report.files} files)`);
      return report;
    } catch (error) {
      this.settings.storageMigrationError = String(error?.message || error).slice(0, 300);
      await this._saveLocalData().catch(() => {});
      console.error("UV Reader: reading data migration failed; keeping the legacy files", error);
      return { books: 0, files: 0, errors: [String(error?.message || error)] };
    }
  }
  // Keep the old global files as read-only backups once the per-book layout is
  // authoritative, so a downgrade or a manual recovery still has the originals.
  async _archiveLegacyStores() {
    const adapter = this.app.vault.adapter;
    for (const path of [this._progressFilePath(), this._highlightsFilePath(), this._pinsFilePath()]) {
      try {
        if (!await adapter.exists(path)) continue;
        const target = path.replace(/\.json$/, ".legacy.json");
        if (!await adapter.exists(target)) await adapter.rename(path, target);
      } catch { /* the legacy file stays where it is */ }
    }
  }
  async _repairBookNoteState() {
    const { promptedRepaired } = this.settings;
    if (!promptedRepaired) {
      const prompted = this.settings.bookNotePrompted || {};
      const noteLinks = this.settings.bookNoteLinks || {};
      for (const key of Object.keys(prompted)) if (!noteLinks[key]) delete prompted[key];
      this.settings.promptedRepaired = true; await this._saveLocalData();
    }
    // Older builds treated every note with a matching `book` property as the
    // canonical reading note. That accidentally captured templates and notes
    // such as `type: person`. Remove only those clearly unsafe links; deliberate
    // links to ordinary notes remain untouched.
    if (!this.settings.readingNoteLinksRepaired) {
      const noteLinks = this.settings.bookNoteLinks || {};
      const prompted = this.settings.bookNotePrompted || {};
      for (const [bookPath, noteName] of Object.entries(noteLinks)) {
        const candidate = resolveBookNote(this.app, noteName);
        if (!candidate || isUnsafeReadingNote(this.app, candidate)) {
          delete noteLinks[bookPath];
          delete prompted[bookPath];
        }
      }
      this.settings.readingNoteLinksRepaired = true; await this._saveLocalData();
    }
    if (!this.settings.manualExcerptSectionsMigrated && this.settings.quotesToBookNote === true) {
      const bookPaths = new Set([
        ...Object.keys(this.settings.bookNoteLinks || {}),
        ...Object.keys(this.highlights || {}),
      ]);
      for (const bookPath of bookPaths) {
        await syncHighlightsToReadingNote(this.app, this, bookPath, this.highlights[bookPath] || [], { migrateManualExcerpts: true });
      }
      this.settings.manualExcerptSectionsMigrated = true; await this._saveLocalData();
    }
    // Remove the duplicate H1 only from old auto-generated reading notes. A
    // custom template is untouched unless its first H1 exactly matches the
    // filename and is followed immediately by a reader-managed section.
    if (!this.settings.readingNoteTitlesMigratedV4) {
      const names = new Set(Object.values(this.settings.bookNoteLinks || {}).filter(Boolean));
      const candidates = new Map(bookNoteFiles(this.app).map((note) => [note.path, note]));
      for (const name of names) {
        const found = resolveBookNote(this.app, name);
        if (found instanceof TFile) candidates.set(found.path, found);
      }
      for (const note of candidates.values()) {
        const before = await this.app.vault.read(note);
        // Metadata cache may still be empty while the plugin is loading. The
        // linked file is eligible when either the cache or its own frontmatter
        // carries the explicit reading-note marker.
        const markedInText = /^---\s*\n[\s\S]*?\n(?:type:\s*(?:reading-note|book-note)|book-reader-note:\s*true)\s*\n[\s\S]*?\n---(?:\n|$)/im.test(before);
        if (!isMarkedReadingNote(this.app, note) && !markedInText) continue;
        const after = stripGeneratedReadingNoteTitle(before, note.basename);
        if (after !== before) await this.app.vault.modify(note, after);
      }
      this.settings.readingNoteTitlesMigratedV4 = true; await this._saveLocalData();
    }
  }
  async _adoptLegacyProgress(saved) {
    const legacyProgress = saved?.progress ?? {};
    if (Object.keys(legacyProgress).length > 0 && Object.keys(this.progress).length === 0) {
      this.progress = legacyProgress;
      await this._saveProgressToVault(); await this._saveLocalData();
    }
  }
  async saveSettings() {
    await this._saveLocalData();
  }
  async saveAll() {
    await this._saveLocalData();
    if (this.settings.storageLayout === "books") {
      await Promise.all(Object.keys(this.progress || {}).map((bookPath) =>
        this._readingStoreFor(bookPath).saveBook(bookPath, "progress", this.progress[bookPath] || {}, this._bookMeta(bookPath))));
      return;
    }
    await this._saveProgressToVault();
  }
  _saveLocalData() {
    captureDeviceProfile(this.settings);
    // In the per-book layout conversations and bookmarks live in their book's
    // folder; only entries without a book still belong to the plugin data.
    // Until every adoption write landed the data file keeps the full list.
    let settings = this.settings;
    if (this.settings.storageLayout === "books") {
      const patch = {};
      if (this._aiChatsAdopted) patch.aiChatHistory = (this.settings.aiChatHistory || []).filter((chat) => !chat?.bookPath);
      if (this._marksAdopted) patch.locationMarks = (this.settings.locationMarks || []).filter((mark) => !mark?.bookPath);
      if (Object.keys(patch).length) settings = { ...this.settings, ...patch };
    }
    const snapshot = cloneJson({
      settings,
      progressBackups: this.progressBackups,
      highlightsBackups: this.highlightsBackups,
      lastBookPath: this._lastBookPath || "",
    });
    return this._localDataQueue.run(() => this.saveData(snapshot)).then(() => true).catch((error) => {
      console.error("UV Reader: could not save plugin data", error);
      const now = Date.now();
      if (!this._lastLocalDataErrorNotice || now - this._lastLocalDataErrorNotice > 15000) {
        this._lastLocalDataErrorNotice = now;
        new Notice(qiaomuReaderTranslate("could-not-save-the-plugin-settings-check-vault-access"), 8000);
      }
      return false;
    });
  }
  _thumbCachePath() { return qiaomuReaderPath(`${this.manifest.dir}/thumb-cache.json`); }
  async _loadThumbCache(d) {
    try {
      const p = this._thumbCachePath();
      if (await this.app.vault.adapter.exists(p)) {
        const j = JSON.parse(await this.app.vault.adapter.read(p));
        this.thumbCache = (j && j.ver === 2 && j.cache) ? migrateCoverCache(j.cache, j.artworkVersion) : {};
        if (j?.artworkVersion !== 1) await this._saveThumbCache();
        return;
      }
    } catch (e) { console.warn("UV Reader: thumb cache load failed", e); }
    this.thumbCache = ((d == null ? void 0 : d.thumbCacheVer) === 2 && (d == null ? void 0 : d.thumbCache)) ? migrateCoverCache(d.thumbCache) : {};
    if (Object.keys(this.thumbCache).length) this._saveThumbCache();
  }
  _saveThumbCache() {
    this._thumbSaveChain = (this._thumbSaveChain || Promise.resolve()).then(
      () => this.app.vault.adapter.write(this._thumbCachePath(), JSON.stringify({ ver: 2, artworkVersion: 1, cache: this.thumbCache }))
    ).catch((e) => console.warn("UV Reader: thumb cache save failed", e));
    return this._thumbSaveChain;
  }
  _todayKey() { return readerTodayKey(); }
  bumpReadingTime(sec) {
    const s = this.settings;
    if (!s.readingLog) s.readingLog = {};
    const k = this._todayKey();
    s.readingLog[k] = (s.readingLog[k] || 0) + sec;
    s.lifetimeSeconds = (s.lifetimeSeconds || 0) + sec;
    const keys = Object.keys(s.readingLog);
    if (keys.length > 100) { keys.sort(); while (keys.length > 90) delete s.readingLog[keys.shift()]; }
    this._readingDirty = true;
  }
  getTodaySeconds() {
    const s = this.settings;
    return (s.readingLog && s.readingLog[this._todayKey()]) || 0;
  }
  getTotalSeconds() {
    const s = this.settings;
    const logSum = s.readingLog ? Object.keys(s.readingLog).reduce((a, k) => a + (s.readingLog[k] || 0), 0) : 0;
    return Math.max(s.lifetimeSeconds || 0, logSum);
  }
  ensureStarterBooks(explicit = false) {
    if (!this._installStarterLibrary) this._installStarterLibrary = createStarterLibraryInstaller({
      vault: this.app.vault, books: STARTER_BOOKS,
      getState: () => this.settings.starterLibrary,
      getFolder: () => qiaomuReaderPath(`${this.settings.booksFolder || "Books"}/${qiaomuReaderTranslate("starter-books-folder")}`),
      saveState: async (state) => {
        const previous = this.settings.starterLibrary;
        this.settings.starterLibrary = state;
        if (await this._saveLocalData() === false) {
          this.settings.starterLibrary = previous;
          throw new Error("Could not save starter library state");
        }
      },
    });
    return this._installStarterLibrary(explicit);
  }
  bookFiles() {
    const folder = qiaomuReaderPath(this.settings.booksFolder || "");
    const prefix = folder ? folder + "/" : "";
    return this.app.vault.getFiles().filter(
      (f) => BOOK_EXTENSIONS.has(f.extension)
        && (prefix === "" || f.path.startsWith(prefix))
        && this.isLibraryBook(f)
    );
  }
  lastReadBookFile() {
    const prog = this.progress || {};
    let bestPath = "", bestAt = -1;
    for (const p of Object.keys(prog)) {
      const at = (prog[p] && (prog[p].lastRead || prog[p].updated)) || 0;
      const ts = typeof at === "number" ? at : Date.parse(at) || 0;
      if (ts > bestAt) { bestAt = ts; bestPath = p; }
    }
    if (!bestPath) bestPath = this.settings.lastBookPath || "";
    if (!bestPath) return null;
    const f = this.app.vault.getAbstractFileByPath(bestPath);
    return f && f.extension ? f : null;
  }
  registerBookCommands() { // one command per book, refreshed whenever the library changes
    for (const stale of this._bookCmdIds || []) {
      try {
        this.app.commands.removeCommand(stale);
      } catch { /* removal is best-effort */ }
    }
    const collected = [];
    // Cap the list: a huge library would otherwise bury every other command.
    const books = this.bookFiles()
      .sort((x, y) => x.basename.localeCompare(y.basename))
      .slice(0, MAX_BOOK_COMMANDS);
    for (const book of books) {
      const bookPath = book.path;
      const command = this.addCommand({
        id: `open-book:${bookPath}`,
        name: qiaomuReaderTranslate("open-book-0", book.basename),
        callback: () => this._openBookCommand(bookPath)
      });
      if (command?.id) collected.push(command.id);
    }
    this._bookCmdIds = collected;
  }
  _openBookCommand(bookPath) {
    const current = this.app.vault.getAbstractFileByPath(bookPath);
    if (current) this.openFile(current);
    else new Notice(qiaomuReaderTranslate("book-not-found-0", bookPath));
  }
  async ensureBookNote(file) {
    if (!file) return null;
    const s = this.settings;
    if (!s.bookNoteLinks) s.bookNoteLinks = {};
    if (s.bookNoteLinks[file.path]) return null;
    const base = this._spaceNotesFolderForBook(file.path) || bookNotesFolderPath(this.app) || notesFolderPath(this.app) || "";
    return this.createBookNote(file, file.basename, base);
  }
  async setBookTags(bookPath, tags) {
    const s = this.settings;
    if (!s.bookTags) s.bookTags = {};
    const list = (tags || []).filter(Boolean);
    if (list.length) s.bookTags[bookPath] = list;
    else delete s.bookTags[bookPath];
    await this.saveAll();
  }
  // A book opened from outside the library (home page, "open with", dropped on
  // the shell) is copied in first so it lives with the rest, then auto-tagged
  // as imported. Returns the vault-relative path, or "" when the copy failed.
  async importBookToLibrary(sourcePath) {
    const raw = String(sourcePath || "");
    if (!raw) return "";
    const adapter = this.app.vault.adapter || {};
    const figuresSidecarFor = (file) => (/\.pdf$/i.test(String(file || ""))
      ? String(file).replace(/\.pdf$/i, ".figures.json")
      : "");
    // Scanned-layout PDFs keep illustration boxes and original-colour overlays
    // in a JSON sidecar next to the PDF. Copy it with the book, or the imported
    // copy loses both clickable figure hotspots and colour restoration.
    const syncFiguresSidecar = async (target) => {
      const sourceSidecar = figuresSidecarFor(raw);
      const targetSidecar = figuresSidecarFor(target);
      if (!sourceSidecar || !targetSidecar || sourceSidecar === targetSidecar) return;
      try {
        if (typeof adapter.exists !== "function" || !(await adapter.exists(sourceSidecar))) return;
        if (typeof adapter.readBinary !== "function" || typeof adapter.writeBinary !== "function") return;
        const data = await adapter.readBinary(sourceSidecar);
        if (!data) return;
        await adapter.writeBinary(targetSidecar, data);
      } catch { /* the PDF still imports; figure sidecars are optional */ }
    };
    // A book already inside the vault needs no copy: recent lists hand over
    // vault-relative paths, and copying one forked a duplicate book with its
    // own tags and reading record.
    const inVault = existingVaultBookPath(raw, (candidate) => (
      // The desktop vault adapter resolves absolute paths against the real
      // filesystem, so without this guard every outside book would look like a
      // vault file and the copy below would be skipped.
      isInsideVaultPath(candidate, String(this.app.vault.adapter?.getBasePath?.() || ""))
        ? this.app.vault.getAbstractFileByPath(candidate)
        : null
    ));
    if (inVault) return inVault;
    // Opening the same outside file again reuses its copy instead of piling up
    // duplicates in the library.
    const sourceKey = raw.replace(/\\/g, "/");
    const known = this.settings.importedBooks || (this.settings.importedBooks = {});
    if (known[sourceKey] && this.app.vault.getAbstractFileByPath(known[sourceKey])) {
      const target = known[sourceKey];
      // The same outside path can be rewritten in place (the ebook builder
      // overwrites its previous output). Reusing the old library copy made the
      // reader show the pre-polish book. Keep the path (annotations/progress
      // stay attached) but refresh the bytes when the source is newer.
      let sourceStat = null;
      let targetStat = null;
      try { sourceStat = await adapter.stat?.(raw) || null; } catch { /* source stat is optional */ }
      try { targetStat = await adapter.stat?.(target) || null; } catch { /* target stat is optional */ }
      const mtimeOf = (stat) => (stat?.mtime instanceof Date
        ? stat.mtime.getTime()
        : Number(stat?.mtime) || 0);
      if (sourceStat && (!targetStat
        || sourceStat.size !== targetStat.size
        || mtimeOf(sourceStat) > mtimeOf(targetStat))) {
        const bytes = await adapter.readBinary(raw);
        await adapter.writeBinary(target, bytes);
      }
      await syncFiguresSidecar(target);
      return target;
    }
    const bytes = await this.app.vault.adapter.readBinary(raw);
    const name = raw.split(/[\\/]/).pop() || "book";
    const dir = pickLibraryFolder(
      this.app.vault.getFiles().filter((file) => this.isLibraryBook(file)),
      this.settings.booksFolder || "",
      BOOK_EXTENSIONS,
    );
    if (dir && !this.app.vault.getAbstractFileByPath(dir)) {
      await this.app.vault.createFolder(dir).catch(() => {});
    }
    const target = qiaomuReaderPath(freeBookPath(dir, name, (candidate) => this.app.vault.getAbstractFileByPath(candidate)));
    await this.app.vault.createBinary(target, bytes);
    await syncFiguresSidecar(target);
    known[sourceKey] = target;
    const tags = mergeBookTags(bookTagsOf(this.settings, target), [qiaomuReaderTranslate("auto-tag-import")]);
    await this.setBookTags(target, tags);
    return target;
  }
  async createBookNote(file, title, folder) { // create (or reuse) the note linked to a book
    try {
      if (!file) { return null; }
      folder = (typeof this._spaceNotesFolderForBook === "function" ? this._spaceNotesFolderForBook(file.path) : "") || folder;
      const settings = this.settings;
      if (!settings.bookNoteLinks) settings.bookNoteLinks = {};
      const dir = qiaomuReaderPath(folder);
      const noteName = sanitizeNoteTitle(title || file.basename);
      const basePath = qiaomuReaderPath(dir ? `${dir}/${noteName}` : noteName);
      let notePath = `${basePath}.md`;
      let note = this.app.vault.getAbstractFileByPath(notePath);
      const usedByAnotherBook = note && Object.entries(settings.bookNoteLinks).some(([book, target]) =>
        book !== file.path && (target === note.path || target === note.basename));
      if (usedByAnotherBook) {
        let suffix = 2;
        do { notePath = `${basePath} (${suffix++}).md`; }
        while (this.app.vault.getAbstractFileByPath(notePath));
        note = null;
      }
      if (note == null || !(note instanceof TFile)) {
        note = await this._materializeBookNote(notePath, dir, noteName);
      }
      if (note == null || !(note instanceof TFile)) {
        new Notice(qiaomuReaderTranslate("could-not-create-the-note"));
        return null;
      }
      settings.bookNoteLinks[file.path] = note.path;
      await this.saveAll(); await writeBookProperty(this.app, note.path, file);
      return note;
    } catch (error) {
      console.error("UV Reader: create book note failed", error);
      new Notice(qiaomuReaderTranslate("could-not-create-the-note"));
      return null;
    }
  }
  async _materializeBookNote(notePath, dir, noteName) {
    if (dir && !this.app.vault.getAbstractFileByPath(dir)) await this.app.vault.createFolder(dir).catch(() => {});
    // Obsidian already shows the filename as the note title. Repeating it
    // as an H1 makes every reading note look as if it has two titles.
    const tplPath = bookNoteTemplatePath(this.app);
    let body = ""; const tplFile = tplPath && this.app.vault.getAbstractFileByPath(tplPath);
    if (tplFile instanceof TFile) body = await this._applyBookNoteTemplate(tplFile, noteName);
    return this.app.vault.create(notePath, body).catch((failure) => {
      console.error("UV Reader: create book note failed", failure);
      return null;
    });
  }
  async _applyBookNoteTemplate(tplFile, noteName) {
    try {
      return `${processTemplateManually(await this.app.vault.read(tplFile), noteName)}\n\n`;
    } catch { return ""; }
  }
  resetTodaySeconds() {
    const s = this.settings;
    if (!s.readingLog) s.readingLog = {};
    s.readingLog[this._todayKey()] = 0;
    this._readingDirty = true;
  }
  getGoalSeconds() { return Math.max(60, (this.settings.dailyGoalMin || 15) * 60); }
  flushReadingTime() {
    if (!this._readingDirty) return;
    this._readingDirty = false;
    this._saveLocalData();
  }
  _recordBackup(path5, prev, now) {
    if (!prev || typeof prev.percent !== "number") return;
    const list = this.progressBackups[path5] || (this.progressBackups[path5] = []);
    const last = list[list.length - 1];
    if (last && last.percent === prev.percent) { last.ts = now; return; }
    list.push({ pct: prev.pct, percent: prev.percent, lastRead: prev.lastRead || now, ts: now,
      ...(typeof prev.block === "number" ? { block: prev.block } : {}),
      ...(prev.cfi ? { cfi: prev.cfi } : {}) });
    if (list.length > 30) list.shift();
  }
  async _loadProgressFromVault() {
    const path5 = this._progressFilePath();
    const value = await this._loadJsonStore(path5, qiaomuReaderTranslate("progress"));
    if (value !== null) {
      // Legacy single-file layout: keep outside records out of the vault maps
      // (see vaultBookPaths) without touching the file on disk.
      return vaultOnlyRecord(value, String(this.app.vault.adapter?.getBasePath?.() || ""));
    }
    // Keep the damaged source blocked and untouched. The local snapshot lets
    // reading resume across a restart while the user resolves sync/history.
    const recovery = await readJsonRecordStore(this.app.vault.adapter, this._progressRecoveryFilePath());
    if (recovery.status === "ok" && recovery.value.sourcePath === path5 && isPlainRecord(recovery.value.progress)) {
      return vaultOnlyRecord(
        mergeReadingProgress(recovery.value.progress, this.progress),
        String(this.app.vault.adapter?.getBasePath?.() || ""),
      );
    }
    return null;
  }
  _saveProgressToVault() {
    const path5 = this._progressFilePath();
    const snapshot = cloneJson(this.progress || {});
    return this._progressQueue.run(async () => {
      // Write and verify an independent snapshot BEFORE touching the synced
      // primary. Even a blocked primary must not leave new positions in RAM only.
      await writeVerifiedJsonRecord(this.app.vault.adapter, this._progressRecoveryFilePath(), {
        sourcePath: path5, progress: snapshot,
      }, { validateExisting: false });
      if (this._blockedStores.has(path5)) return false;
      const folder = path5.substring(0, path5.lastIndexOf("/"));
      if (folder) {
        const folderExists = await this.app.vault.adapter.exists(folder);
        if (!folderExists) await this.app.vault.createFolder(folder).catch(() => {});
      }
      try {
        await writeVerifiedJsonRecord(this.app.vault.adapter, path5, snapshot);
      } catch (error) {
        if (error.code === "QIAOMU_READER_STORE_UNREADABLE") await this._loadJsonStore(path5, qiaomuReaderTranslate("progress"));
        throw error;
      }
      await this._writeRescue(false);
      return true;
    });
  }
  async _loadJsonStore(path5, label) {
    const adapter = this.app.vault.adapter;
    const result = await readJsonRecordStore(adapter, path5, label);
    if (result.status !== "unreadable") {
      this._blockedStores.delete(path5);
      this._unreadableStores.delete(path5);
      this._corruptStoreNotices.delete(path5);
      return result.value;
    }
    console.error(`UV Reader: could not load ${label}`, result.error);
    this._blockedStores.add(path5);
    this._unreadableStores.set(path5, {
      path: path5,
      label,
      backupPath: result.backupPath || "",
      recoveryHint: this._storeRecoveryHint(),
    });
    if (!this._corruptStoreNotices.has(path5)) {
      this._corruptStoreNotices.add(path5);
      const message = result.backupPath
        ? qiaomuReaderTranslate("the-0-file-is-unreadable-the-plugin-stopped-overwriting-it-and-p", label, result.backupPath)
        : qiaomuReaderTranslate("the-0-file-could-not-be-read-the-plugin-stopped-overwriting-it-m", label);
      new Notice(message, 10000);
    }
    return null;
  }
  async retryUnreadableStore(path5) {
    const isProgress = path5 === this._progressFilePath();
    const isHighlights = path5 === this._highlightsFilePath();
    if (!isProgress && !isHighlights) return false;
    const value = await this._loadJsonStore(path5, qiaomuReaderTranslate(isProgress ? "progress" : "highlights"));
    if (value === null) return false;
    if (isProgress) {
      this.progress = mergeReadingProgress(value, this.progress);
      try { return await this._saveProgressToVault(); }
      catch (error) {
        console.error("UV Reader: recovered progress could not be saved", error);
        return false;
      }
    }
    this.highlights = value;
    return true;
  }
  async _writeRescue(force) {
    try {
      const now = Date.now();
      if (!force && this._lastRescueTs && (now - this._lastRescueTs) < 5 * 60 * 1e3) return;
      this._lastRescueTs = now;
      let date;
      try { date = window.moment ? window.moment().format("YYYY-MM-DD") : new Date().toISOString().slice(0, 10); }
      catch { date = new Date().toISOString().slice(0, 10); }
      const bf = this._dataFolder();
      let base;
      if (bf) {
        base = qiaomuReaderPath(`${bf}/_reader-rescue`);
      } else if (this._lastBookPath && this._lastBookPath.includes("/")) {
        const bookDir = this._lastBookPath.slice(0, this._lastBookPath.lastIndexOf("/"));
        base = qiaomuReaderPath(`${bookDir}/_reader-rescue`);
      } else {
        return;
      }
      const dir = qiaomuReaderPath(`${base}/_reader-rescue-${date}`);
      const ad = this.app.vault.adapter;
      if (!await ad.exists(base)) await this.app.vault.createFolder(base).catch(() => {});
      if (!await ad.exists(dir)) await this.app.vault.createFolder(dir).catch(() => {});
      await ad.write(qiaomuReaderPath(`${dir}/reading-progress.json`), JSON.stringify(this.progress, null, 2));
      await ad.write(qiaomuReaderPath(`${dir}/reading-highlights.json`), JSON.stringify(this.highlights, null, 2));
      const dataPath = qiaomuReaderPath(`${this.manifest.dir}/data.json`);
      if (await ad.exists(dataPath)) await ad.write(qiaomuReaderPath(`${dir}/plugin-data.json`), await ad.read(dataPath));
    } catch (e) {
      console.error("UV Reader: rescue backup failed", e);
    }
  }
  saveProgress(bookPath, spread, total, block, cfi) {
    const ratio = total > 1 ? spread / (total - 1) : 0;
    const percent = Math.round(ratio * 100);
    const stamp = Date.now();
    const prev = this.progress[bookPath];
    const backups = this.progressBackups[bookPath];
    const lastBackup = backups && backups[backups.length - 1];
    const dueBackup = !lastBackup || stamp - (lastBackup.ts || 0) >= 180000;
    const jumpedFar = prev && typeof prev.pct === "number" && Math.abs(ratio - prev.pct) >= 0.15;
    if (jumpedFar || dueBackup) this._recordBackup(bookPath, prev, stamp);
    this._lastBookPath = bookPath;
    const record = { pct: ratio, percent, lastRead: stamp };
    if (typeof block === "number" && block >= 0) record.block = block;
    if (cfi) record.cfi = cfi;
    this.progress[bookPath] = record;
    const persisted = this._commitProgressStore();
    this._syncProgressFrontmatter(bookPath);
    return persisted;
  }
  _commitProgressStore(bookPath = this._lastBookPath) {
    // Per-book layout: only this book's file is rewritten, so a write touches
    // one folder instead of the whole library.
    const save = this.settings.storageLayout === "books" && bookPath
      ? this._readingStoreFor(bookPath).saveBook(bookPath, "progress", this.progress[bookPath] || {}, this._bookMeta(bookPath)).then(() => true)
      : this._saveProgressToVault();
    return Promise.all([save, this._saveLocalData()]).then((stores) => {
      if (stores.some((store) => store === false)) throw new Error("reading progress store is locked");
      return true;
    }).catch((error) => {
      console.error("UV Reader: could not save reading progress", error);
      const marked = Date.now();
      if (!this._lastProgressErrorNotice || marked - this._lastProgressErrorNotice > 15000) {
        this._lastProgressErrorNotice = marked;
        new Notice(this._blockedStores.has(this._progressFilePath())
          ? qiaomuReaderTranslate("the-reading-progress-file-is-unreadable-and-writes-are-paused-re")
          : qiaomuReaderTranslate("could-not-save-the-reading-position-check-free-space-sync-status"), 8000);
      }
      return false;
    });
  }
  // Engine formats report a plain 0..1 fraction and a CFI anchor instead of
  // the paginated spread/total pair, but share the same persistence machinery.
  saveEngineProgress(path5, fraction, cfi) {
    const steps = 1000;
    const clamped = Math.min(1, Math.max(0, Number(fraction) || 0));
    return this.saveProgress(path5, Math.round(clamped * (steps - 1)), steps, -1, cfi);
  }
  _syncProgressFrontmatter(bookPath) { // debounce the frontmatter write; it is advisory, not authoritative
    if (!this.settings.progressToFrontmatter) return;
    const linkedNote = bookNoteLinkFor(this, { basename: "", path: bookPath });
    if (!linkedNote) return;
    const bookNote = resolveBookNote(this.app, linkedNote);
    if (!bookNote) return;
    const timers = this._fmTimers || (this._fmTimers = {});
    window.clearTimeout(timers[bookPath]);
    timers[bookPath] = window.setTimeout(async () => {
      const snap = this.progress[bookPath];
      if (!snap) return;
      try {
        await this.app.fileManager.processFrontMatter(bookNote, (fm) => {
          fm["reading-progress"] = Math.round((snap.pct || 0) * 100);
          fm["reading-updated"] = new Date(snap.lastRead || Date.now()).toISOString().slice(0, 10);
        });
      } catch (e) {
        console.warn("UV Reader: could not write progress into the book note", e);
      }
    }, 4000);
  }
  getBackups(path5) {
    const list = this.progressBackups[path5];
    return Array.isArray(list) ? list : [];
  }
  getProgress(path5) {
    let _a;
    return (_a = this.progress[path5]) != null ? _a : null;
  }
  getSpreadForTotal(path5, total) {
    const prog = this.getProgress(path5);
    if (!prog) return 0;
    if (typeof prog.pct === "number") {
      return Math.round(prog.pct * Math.max(0, total - 1));
    }
    return typeof prog.spread === "number" ? prog.spread : 0;
  }
  async refreshProgress(bookPath) {
    if (this.settings.storageLayout === "books") {
      this._adoptBooksLayout(await this._readBooksLayout(bookPath), "progress");
      return;
    }
    const fresh = await this._loadProgressFromVault();
    if (fresh) this.progress = fresh;
  }
  _highlightsFilePath() {
    const folder = this._dataFolder();
    return qiaomuReaderPath(folder ? `${folder}/reading-highlights.json` : "reading-highlights.json");
  }
  async _loadHighlightsFromVault() {
    return this._loadJsonStore(this._highlightsFilePath(), qiaomuReaderTranslate("highlights"));
  }
  async _saveHighlightsToVault() {
    const path5 = this._highlightsFilePath();
    if (this._blockedStores.has(path5)) throw new Error("highlight store is locked after a read failure");
    const folder = path5.substring(0, path5.lastIndexOf("/"));
    if (folder) {
      const folderExists = await this.app.vault.adapter.exists(folder);
      if (!folderExists) await this.app.vault.createFolder(folder).catch(() => {});
    }
    await this.app.vault.adapter.write(path5, JSON.stringify(this.highlights, null, 2));
    await this._writeRescue(true);
    return true;
  }
  async refreshHighlights(bookPath) {
    if (this.settings.storageLayout === "books") {
      this._adoptBooksLayout(await this._readBooksLayout(bookPath), "highlights");
      return;
    }
    const fresh = await this._loadHighlightsFromVault();
    if (fresh) this.highlights = fresh;
  }
  getHighlights(path5) {
    let _a;
    const list = (_a = this.highlights[path5]) != null ? _a : [];
    return sortHighlightsByPosition(list);
  }
  addHighlight(path5, hl) {
    if (!this.highlights[path5]) this.highlights[path5] = [];
    this.highlights[path5].push(hl);
    void this._persistHighlights(path5, (disk) => {
      if (!disk[path5]) disk[path5] = [];
      if (!disk[path5].some((x) => x.id === hl.id)) disk[path5].push(hl);
    }).then((saved) => { if (!saved) this._reportHighlightSaveError(); });
  }
  removeHighlight(path5, id) {
    const list = this.highlights[path5];
    if (list) this.highlights[path5] = list.filter((h) => h.id !== id);
    void this._persistHighlights(path5, (disk) => {
      if (disk[path5]) disk[path5] = disk[path5].filter((h) => h.id !== id);
    }).then((saved) => { if (!saved) this._reportHighlightSaveError(); });
  }
  async setHighlightComment(path5, id, hl, text) {
    const list = this.highlights[path5] || [];
    let target = id ? list.find((x) => x.id === id) : null;
    if (!target && hl && hl.text) target = list.find((x) => x.text === hl.text);
    if (!target) { new Notice(qiaomuReaderTranslate("highlight-a-passage-with-a-colour-first")); return false; }
    const value = String(text || "").trim();
    if (value) target.comment = value; else delete target.comment;
    const saved = await this._persistHighlights(path5, (disk) => {
      const d = (disk[path5] || []).find((x) => x.id === target.id);
      if (d) { if (value) d.comment = value; else delete d.comment; }
    });
    if (!saved) {
      this._reportHighlightSaveError();
      return false;
    }
    new Notice(value ? qiaomuReaderTranslate("comment-saved") : qiaomuReaderTranslate("comment-removed"));
    return true;
  }
  setHighlightColor(path5, id, color) {
    const list = this.highlights[path5];
    if (list) {
      const h = list.find((x) => x.id === id);
      if (h) h.color = color;
    }
    void this._persistHighlights(path5, (disk) => {
      if (disk[path5]) {
        const h = disk[path5].find((x) => x.id === id);
        if (h) h.color = color;
      }
    }).then((saved) => { if (!saved) this._reportHighlightSaveError(); });
  }
  _reportHighlightSaveError() {
    const now = Date.now();
    if (this._lastHighlightErrorNotice && now - this._lastHighlightErrorNotice < 15000) return;
    this._lastHighlightErrorNotice = now;
    new Notice(qiaomuReaderTranslate("could-not-save-the-highlight-it-remains-on-screen-but-may-disapp"), 8000);
  }
  _persistHighlights(bookPath, applyFn) { // serialized: every write waits for the previous one
    this._lastBookPath = bookPath;
    const operation = (this._hlChain || Promise.resolve()).then(() => this._writeHighlightStore(bookPath, applyFn));
    this._hlChain = operation.catch(() => {});
    return operation.catch((e) => {
      console.error("UV Reader: highlight persist failed", e);
      return false;
    });
  }
  async _writeHighlightStore(bookPath, applyFn) {
    if (this.settings.storageLayout === "books") {
      const disk = { [bookPath]: (Array.isArray(this.highlights[bookPath]) ? this.highlights[bookPath] : []).map((item) => ({ ...item })) };
      applyFn(disk);
      this.highlights[bookPath] = disk[bookPath];
      this._backupHighlights(bookPath, disk[bookPath] || []);
      await this._readingStoreFor(bookPath).saveBook(bookPath, "highlights", disk[bookPath] || [], this._bookMeta(bookPath));
      await this._saveLocalData();
      if (this.settings.quotesToBookNote === true) {
        await syncHighlightsToReadingNote(this.app, this, bookPath, disk[bookPath] || []);
      }
      return true;
    }
    const disk = await this._readHighlightStore(this._highlightsFilePath());
    applyFn(disk); this._mergeLocalHighlights(bookPath, disk);
    this.highlights = disk; this._backupHighlights(bookPath, disk[bookPath] || []);
    await this._saveHighlightsToVault(); await this._saveLocalData();
    if (this.settings.quotesToBookNote === true) {
      await syncHighlightsToReadingNote(this.app, this, bookPath, disk[bookPath] || []);
    }
    return true;
  }
  async _readHighlightStore(file) {
    if (!(await this.app.vault.adapter.exists(file))) return {};
    const fresh = await this._loadJsonStore(file, qiaomuReaderTranslate("highlights"));
    if (!fresh) throw new Error("highlight store is unreadable");
    return fresh && typeof fresh === "object" ? fresh : {};
  }
  _mergeLocalHighlights(bookPath, disk) {
    if (!Array.isArray(this.highlights[bookPath])) return;
    const rows = disk[bookPath] || (disk[bookPath] = []);
    const known = new Set(rows.map((h) => h.id));
    for (const h of this.highlights[bookPath]) if (!known.has(h.id)) rows.push(h);
  }
  _backupHighlights(path5, list) {
    if (!this.highlightsBackups) this.highlightsBackups = {};
    const arr = this.highlightsBackups[path5] || (this.highlightsBackups[path5] = []);
    const now = Date.now();
    const sig = list.map((h) => h.id).sort().join(",");
    const last = arr[arr.length - 1];
    if (last && last.sig === sig) { last.ts = now; return; }
    arr.push({ ts: now, count: list.length, sig, items: JSON.parse(JSON.stringify(list)) });
    while (arr.length > 12) arr.shift();
  }
  // Highlights that exist only in the save-point backups (the settings data
  // section offers to merge them back after a bad write).
  collectHighlightRecovery() {
    return collectMissingHighlights(this.highlightsBackups || {}, this.highlights || {});
  }
  async recoverHighlightsFromBackups() {
    const report = this.collectHighlightRecovery();
    if (!report.total) return { books: 0, restored: 0, failed: 0 };
    let restored = 0;
    let failed = 0;
    for (const { bookPath, items } of report.books) {
      const merged = sortHighlightsByPosition([...(this.highlights[bookPath] || []), ...items]);
      try {
        if (this.settings.storageLayout === "books") {
          this.highlights[bookPath] = merged;
          this._backupHighlights(bookPath, merged);
          await this._readingStoreFor(bookPath).saveBook(bookPath, "highlights", merged, this._bookMeta(bookPath));
        } else {
          const disk = await this._readHighlightStore(this._highlightsFilePath());
          disk[bookPath] = merged;
          this.highlights = disk;
          this._backupHighlights(bookPath, merged);
          await this._saveHighlightsToVault();
        }
        if (this.settings.quotesToBookNote === true) {
          await syncHighlightsToReadingNote(this.app, this, bookPath, merged).catch(() => {});
        }
        restored += items.length;
      } catch (error) {
        failed += items.length;
        console.error("UV Reader: could not restore highlights from backups", bookPath, error);
      }
    }
    await this._saveLocalData();
    return { books: report.books.length, restored, failed };
  }
  // Pinyin annotations pinned to a book, keyed by the same book paths as the
  // highlights. Small records ({id, cfi, text, pinyin, gloss}) in their own
  // store so highlight panels, exports and note sync never see them.
  _pinsFilePath() {
    const folder = this._dataFolder();
    return qiaomuReaderPath(folder ? `${folder}/reading-pins.json` : "reading-pins.json");
  }
  async _loadPinsFromVault() {
    return this._loadJsonStore(this._pinsFilePath(), qiaomuReaderTranslate("pins"));
  }
  getPins(path5) {
    const list = this.pins[path5];
    return Array.isArray(list) ? [...list] : [];
  }
  addPin(path5, pin) {
    if (!this.pins[path5]) this.pins[path5] = [];
    this.pins[path5].push(pin);
    void this._persistPins(path5, (disk) => {
      if (!disk[path5]) disk[path5] = [];
      if (!disk[path5].some((x) => x.id === pin.id)) disk[path5].push(pin);
    });
  }
  removePin(path5, id) {
    const list = this.pins[path5];
    if (list) this.pins[path5] = list.filter((pin) => pin.id !== id);
    void this._persistPins(path5, (disk) => {
      if (disk[path5]) disk[path5] = disk[path5].filter((pin) => pin.id !== id);
    });
  }
  // Deleting a book must also delete its pinned pinyin. Clearing the map alone
  // is not enough: the legacy store is a file and the per-book layout keeps a
  // pins.json, either of which would resurface when a new book reuses the path.
  async clearPins(bookPath) {
    if (!bookPath) return false;
    delete this.pins[bookPath];
    if (this.settings.storageLayout === "books") {
      return this._readingStoreFor(bookPath).clearBook(bookPath, "pins");
    }
    return this._persistPins(bookPath, (disk) => { delete disk[bookPath]; });
  }
  _persistPins(bookPath, applyFn) {
    const operation = (this._pinChain || Promise.resolve()).then(() => this._writePinStore(bookPath, applyFn));
    this._pinChain = operation.catch(() => {});
    return operation.catch((error) => {
      console.error("UV Reader: pinyin pin persist failed", error);
      return false;
    });
  }
  async _writePinStore(bookPath, applyFn) {
    if (this.settings.storageLayout === "books") {
      const disk = { [bookPath]: (Array.isArray(this.pins[bookPath]) ? this.pins[bookPath] : []).map((pin) => ({ ...pin })) };
      applyFn(disk);
      this.pins[bookPath] = disk[bookPath];
      await this._readingStoreFor(bookPath).saveBook(bookPath, "pins", disk[bookPath] || [], this._bookMeta(bookPath));
      return true;
    }
    const file = this._pinsFilePath();
    if (this._blockedStores.has(file)) throw new Error("pin store is locked after a read failure");
    const disk = (await this.app.vault.adapter.exists(file))
      ? await this._loadJsonStore(file, qiaomuReaderTranslate("pins"))
      : {};
    if (disk === null) throw new Error("pin store is unreadable");
    applyFn(disk);
    this.pins = disk && typeof disk === "object" ? disk : {};
    const folder = file.substring(0, file.lastIndexOf("/"));
    if (folder && !(await this.app.vault.adapter.exists(folder))) {
      await this.app.vault.createFolder(folder).catch(() => {});
    }
    await this.app.vault.adapter.write(file, JSON.stringify(this.pins, null, 2));
    return true;
  }
};
}
