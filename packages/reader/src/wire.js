import { HL_COLOR_SWATCHES } from "./highlight-colors.js";
/*
 * UV Reader — source.
 *
 * Reads EPUB and PDF inside Obsidian and turns highlights into notes. Third
 * party libraries (pdf.js, epub.js, JSZip) come from npm and are bundled by
 * esbuild at build time — see esbuild.config.mjs for what gets stubbed out.
 */
import { AbstractInputSuggest, Component, FuzzySuggestModal, ItemView, MarkdownView, MarkdownRenderer, Menu, Modal, Notice, Platform, Plugin, PluginSettingTab, Scope, SecretComponent, Setting, TFile, TFolder, normalizePath, requestUrl, setIcon } from "obsidian";
import { ENGINE_EXTENSIONS } from "./reader-engine.js";
import { IMAGE_BOOK_EXTENSIONS } from "./image-book.js";
// One place decides which extensions the reader opens: the rendering engine
// handles everything here except PDF, which keeps its dedicated pdf.js path,
// and standalone images, which get the reader's direct image page.
const BOOK_EXTENSIONS = new Set([...ENGINE_EXTENSIONS, ...IMAGE_BOOK_EXTENSIONS, "pdf"]);
const IMAGE_SOURCE_FORMATS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "tiff", "jp2"]);
// Obsidian's Electron can lag the latest Chromium proposal set. The regular
// pdf.js 6 build calls Map#getOrInsertComputed, which is not available there and
// makes every page render fail. The supported legacy browser build includes the
// required compatibility layer while exposing the same API.
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  effectiveCapability,
  interpretImageProbe,
  interpretToolsProbe,
  makeProbeImage,
  rememberCapability,
} from "./ai-capability.js";
import { createAiTools } from "./ai-tools.js";
import {
  MAX_AI_ATTACHMENTS,
  aiAttachmentPath,
  base64FromBytes,
  blobFromBase64,
  bytesFromBase64,
  hydrateAiAttachments,
  intakeAiFiles,
  normalizeAiAttachments,
  stripAttachmentData,
} from "./ai-attachments.js";
import { jumpToEngineHighlight } from "./highlight-navigation.js";
import { spaceOutputPath } from "./space-paths.js";
import { normalizeLocationMarks } from "./reading-workflow.js";
import { searchableQuery, searchBookBlocks } from "./reader-search.js";
import { DEFAULT_BOOK_SOURCES } from "./book-sources.js";
import { captureReadingAnchor, restoreReadingAnchor, textPoint } from "./reader-experience.js";
import { READER_BLOCK_SELECTOR } from "./pdf-page-mode.js";
import { PDF_ZOOM_DEFAULT, PDF_ZOOM_MAX, PDF_ZOOM_MIN, clampPdfZoom, pdfZoomFromWheel, pdfZoomPercent } from "./pdf-zoom.js";
import { PDF_RASTER_QUALITY, pdfRasterNeedsUpgrade } from "./pdf-raster.js";
import { QIAOMU_READER_EN } from "./i18n-en.js";
import { QIAOMU_READER_ZH_CN } from "./i18n-zh.js";
import { translateUiText } from "./i18n-runtime.js";
import { normalizeUiLanguage, uiLanguageMetadata } from "./i18n-languages.js";
import { READER_THEMES, READER_THEME_CHOICES, migrateReaderTheme } from "./reader-themes.js";
import { importedReaderFonts, listSystemFonts, readerFontStore } from "./reader-fonts.js";
import { syncPageButtons } from "./reader-appearance.js";
import { BUNDLED_FONT_FAMILIES, ensureBundledReaderFont } from "./bundled-fonts.js";
import { throwIfReaderLoadAborted } from "./reader-load.js";
import { docOf, selOf, winOf } from "./reader-dom.js";
import { iconLabel, svgIcon } from "./reader-icons.js";
import { createPageJump } from "./page-jump.js";
import { createPdfZoomUi } from "./pdf-zoom-ui.js";
import { createSelectionActions } from "./selection-actions.js";
import { lookupSelection, lookupWordGloss } from "./pinyin-annotate.js";
import { createPinPopup } from "./pin-popup.js";
import { openShotOverlay, planRegionStitch, visibleRegion } from "./reader-shot.js";
import { createReaderTimer } from "./reader-timer.js";
import { createReaderHud } from "./reader-hud.js";
import { createReaderView } from "./reader-view.js";
import { createPlugin } from "./plugin.js";
import { createSettingsTab } from "./settings-tab.js";
import { createBuildBookSettings } from "./book-settings.js";
import { createBuildFindPanelFor } from "./find-panel.js";
import { createBuildCustomFontInput } from "./custom-font-input.js";
import { createWhatsNew } from "./whats-new.js";
import { createTranslateModal } from "./translate-modal.js";
import { createAiChatHistoryModal } from "./ai-chat-history-modal.js";
import { createReadingProjectsModal } from "./reading-projects-modal.js";
import { createSettingsGroupModal } from "./settings-group-modal.js";
import { createHighlightExportModal } from "./highlight-export-modal.js";
import { createBookSetupModal } from "./book-setup-modal.js";
import { createCreateFolderModal } from "./create-folder-modal.js";
import { createNoteTitleModal } from "./note-title-modal.js";
import { createWhatsNewModal } from "./whats-new-modal.js";
import { createOnboardingModal } from "./onboarding-modal.js";
import { createGoToPageModal } from "./goto-page-modal.js";
import { createInfoModal } from "./info-modal.js";
import { createConfirmModal } from "./confirm-modal.js";
import { createPdfPaginatorClass } from "./pdf-paginator.js";
import { createAiChatView } from "./ai-chat-view.js";
import { createReadSettingsModal } from "./read-settings-modal.js";
import { createSignaturePickerModal } from "./signature-picker-modal.js";
import { createAiExplainModal } from "./ai-explain-modal.js";
import { createLibraryModal } from "./library-modal.js";
import { createTagEditor } from "./tag-editor.js";
import { createReaderModal } from "./reader-modal.js";
import { buildTocItems, chapterForBlock, pageForBlock, pdfSearchPages, readerSearchTexts } from "./toc-build.js";
import { createLibraryData, freeBookPath, groupLibChips, IMPORT_MIME_EXT, mergeBookTags, pickLibraryFolder, removeBookTagEntries, renameBookTagEntries } from "./library-data.js";
import { buildAutoTagMessages, normalizeAutoTagVocabulary, parseAutoTagAnswer } from "./library-auto-tag.js";
import { createPdfDocument } from "./pdf-document.js";
import { pdfFigureCropRect } from "./pdf-figures.js";
import { createAiContext } from "./ai-context.js";
import { saveImageFromSource } from "./image-save.js";
import { docvortexTaskSettings, formulaTaskSettings, taskAiConfig } from "./workshop-settings.js";
import { createReaderChrome } from "./reader-chrome.js";
import { createAiRender } from "./ai-render.js";
import { createPiTransport } from "./ai-pi.js";
import { bookResultRelevant, buildBookFinderMessages, parseBookFinderReply } from "./book-finder.js";
import { applyTocOffset, bestTocPageRange, buildTocExtractionMessages, inferTocOffset, inferTocOffsetFromFooters, mergeTocEntries, parseTocExtractionReply, parseTocText, repairTocTitles, tocCandidates, tocPageRanges, tocTextFromLines, validateTocEntries } from "./pdf-toc.js";
import { buildEpubToc, normalizeTocText } from "./epub-toc.js";
import { createNotePaths } from "./note-paths.js";
import { createBookNotes } from "./book-notes.js";


// Interface language is local to this plugin; dictionaries are bundled offline.
let qiaomuReaderLanguage = "zh";
function qiaomuReaderSetLanguage(v) { qiaomuReaderLanguage = normalizeUiLanguage(v); }
const {
  _readerSettings,
  noteTemplatePath,
  bookNoteTemplatePath,
  notesFolderPath,
  bookNotesFolderPath,
  inboxNotePath,
  resolveNotesFolder,
  bookNoteFiles,
  resolveBookNote,
  BookNotePicker,
  BookQuickOpen,
  TemplatePicker,
  FolderSuggest,
  addFolderPathControl,
  addMarkdownFilePathControl,
  sanitizeNoteTitle,
  suggestNoteTitle,
  bindSettingsTabKeys,
  parseNoteTags,
  allVaultTags,
  processTemplateManually,
  bookNoteLinkFor,
  isUnsafeReadingNote,
  isMarkedReadingNote,
  stripGeneratedReadingNoteTitle,
  writeBookProperty,
  flattenSelectionText,
} = createNotePaths({
  translate: qiaomuReaderTranslate,
  path: qiaomuReaderPath,
  TFile,
  TFolder,
  AbstractInputSuggest,
  FuzzySuggestModal,
  Setting,
  window,
  getCreateFolderModal: () => CreateFolderModal,
});
const {
  aiConfig,
  aiSetupState,
  aiSetupMessage,
  aiQuickPrompts,
  normalizeAiChatHistory,
  normalizeAiTurnContext,
  normalizeAiTurnLocation,
  normalizeToolTurnContent,
  locationLine,
  aiChatTitle,
  newAiSessionKey,
  aiMessages,
  aiTurnsHaveDocumentContext,
  clearAiSource,
  paintAiSource,
  restoreAiSource,
} = createAiContext({ translate: qiaomuReaderTranslate, platform: Platform, win: window, locateHl });
const {
  QUOTE_TEMPLATE_DEFAULT,
  firstFreeNoteName,
  createTemplatedNote,
  createNoteFromSelection,
  createNoteFromAiAnswer,
  _escHtml,
  hlMark,
  splitExportedHighlights,
  openNoteBesideBook,
  openOrCreateBookNoteBeside,
  addBookFileMenu,
  deleteBookFromVault,
  hlCommentMd,
  syncHighlightsToReadingNote,
  exportHighlightsSeparate,
  exportHighlightsToBookNote,
  exportHighlightsMenu,
  bookNoteAction,
  whatsNewSince,
  writeWhatsNewNote,
} = createBookNotes({
  translate: qiaomuReaderTranslate,
  path: qiaomuReaderPath,
  Notice,
  TFile,
  getHlColors: () => HL_COLORS,
  normalizeAiTurnContext,
  readerSettings: _readerSettings,
  getWhatsNew: () => WHATS_NEW,
  noteTemplatePath,
  bookNotesFolderPath,
  notesFolderPath,
  bookNotesFolderForBook: (bookFile) => {
    const match = /^((?:.*\/)?Spaces\/[^/]+)\//i.exec(String(bookFile?.path || "").replace(/\\/g, "/"));
    return match ? `${match[1]}/notes` : "";
  },
  inboxNotePath,
  resolveNotesFolder,
  resolveBookNote,
  bookNoteLinkFor,
  sanitizeNoteTitle,
  suggestNoteTitle,
  isUnsafeReadingNote,
  flattenSelectionText,
  processTemplateManually,
  getNoteTitleModal: () => NoteTitleModal,
  getConfirmModal: () => ConfirmModal,
  getHighlightExportModal: () => HighlightExportModal,
});
const pageJump = createPageJump({
  translate: qiaomuReaderTranslate,
  svgIcon,
  docOf,
  isPdf: readerIsPdf,
  pdfPages: readerPdfPages,
  rememberJump: rememberReaderJump,
});

const pdfZoom = createPdfZoomUi({ translate: qiaomuReaderTranslate, isPdf: readerIsPdf });

const readerHud = createReaderHud({
  translate: qiaomuReaderTranslate,
  notice: (message) => new Notice(message),
  window,
  platform: Platform,
  isPdf: readerIsPdf,
  jumpToHighlight: jumpToEngineHighlight,
  escapeSelector: (value) => CSS.escape(value),
});

// Highlight palette. Labels are lazy thunks: the plugin language is loaded
// after module evaluation, and eager translation here would freeze these four
// names in Russian even when the rest of the interface later switches to
// Chinese or English. Defined before the selection factory below so the bundle
// never captures the hoisted `undefined` placeholder.
const HL_COLORS = HL_COLOR_SWATCHES.map(([id, name, css]) => ({ id, label: () => qiaomuReaderTranslate(name), css }));
const TranslateModal = createTranslateModal({
  Menu,
  Modal,
  Notice,
  setIcon,
  copyToClipboard,
  currentTranslationNote,
  dailyNoteProvider,
  openNoteBesideBook,
  qiaomuReaderTranslate,
  saveTranslationNote,
  translateText,
});
const selectionHud = createSelectionActions({
  translate: qiaomuReaderTranslate,
  Notice, Scope, TranslateModal, setIcon, window,
  isPdf: readerIsPdf,
  hlColorCss,
  hlColors: HL_COLORS,
  positionPopup: readerHud.positionPopup,
  refreshHlPanel: qiaomuReaderRefreshHlPanel,
  autoFocus: readerHud.autoFocus,
  paintAiSource,
  copyToClipboard,
  flowSelectionParts,
  raiseSelectionPopup,
  lookupPinyin: lookupSelection,
  lookupWord: lookupWordGloss,
  translateSelection,
  translationTarget: (view) => translateSelectionTarget(view.plugin.settings),
});

const pinPopup = createPinPopup({
  translate: qiaomuReaderTranslate,
  positionPopup: readerHud.positionPopup,
});

const readerTimer = createReaderTimer({
  translate: qiaomuReaderTranslate,
  notice: (message) => new Notice(message),
  window,
});

async function saveImageToFile(src, options = {}) {
  if (!src) return false;
  try {
    const result = await saveImageFromSource(src, {
      ...options,
      bridge: window.qbrDesktop?.image,
    });
    if (result?.ok) {
      new Notice(qiaomuReaderTranslate("image-saved-to-0", result.path), 7000);
      return true;
    }
    if (!result?.cancelled) new Notice(`保存图片失败：${result?.error || ""}`, 8000);
    return false;
  } catch (error) {
    new Notice(`保存图片失败：${String(error?.message || error)}`, 8000);
    return false;
  }
}

const {
  attachEngineChrome,
  handleReaderWheel,
  wireReaderChrome,
  setReaderTitle,
  panelSection,
  buildReaderExtraSettings,
  buildReaderSettPanelBody,
  buildReaderTopBar,
  buildReaderMoreButton,
  buildReaderPageArea,
  buildReaderBotNav,
  buildReaderPanels,
  attachReaderContentClick,
  attachReaderSwipeNav,
  openImageLightbox,
} = createReaderChrome({
  translate: qiaomuReaderTranslate,
  Menu,
  Scope,
  svgIcon,
  iconLabel,
  docOf,
  selOf,
  window,
  readerIsPdf,
  clampPdfZoom,
  PDF_ZOOM_DEFAULT,
  readerHud,
  selectionHud,
  addReadingMenuActions,
  openReaderPagePicker,
  openFlowPin: openFlowPinPopup,
  syncPageButtons,
  addReaderNavigation,
  setupReaderSelection,
  setupPdfZoomInteractions,
  buildPageButtonsSetting,
  buildBookSettings: (...args) => buildBookSettings(...args),
  buildCustomFontInput: (...args) => buildCustomFontInput(...args),
  createPdfZoomSettings,
  READER_THEME_CHOICES,
  readerThemeLabel,
  selectedReaderTheme,
  setReaderTheme,
  qiaomuReaderReaderFonts,
  qiaomuReaderFontLabel,
  ensureBundledReaderFont,
  attachImageToAi: (view, img) => attachImageToAi(view, img),
  saveImage: saveImageToFile,
});



function qiaomuReaderTranslate(s){
  const lang = qiaomuReaderLanguage || 'zh';
  let out = translateUiText(lang, s, QIAOMU_READER_EN, QIAOMU_READER_ZH_CN);
  if (arguments.length>1){ var a=arguments; out = String(out).replace(/\{(\d+)\}/g, function(m,d){ var v=a[(+d)+1]; return v==null?m:v; }); }
  return out;
}
function qiaomuReaderLocale() {
  return uiLanguageMetadata(qiaomuReaderLanguage).locale;
}

const VIEW_TYPE = "qiaomu-reader";
const AI_CHAT_VIEW_TYPE = "qiaomu-book-reader-ai-chat";
const {
  readerDefaultAiContext,
  readerAiPanelContext,
  readerPageContext,
  readerSupportsAiContext,
  syncReaderAiCapability,
  renderAiHeadMeta,
  renderAiMarkdown,
  aiLogFollowsTail,
  createAiChatLog,
  createAiStreamingMarkdownRenderer,
  renderAiContextQuote,
  renderAiAttachmentList,
  renderAiToolStep,
  renderAiWorkshopPreview,
  openAiAttachMenu,
  bindReaderAiComposer,
  ReaderNameModal,
  renderAiComposerPrompts,
  bindAiSlashPrompts,
  renderMobileAiHeader,
  renderAiUserTurn,
  syncOpenAiSelectionContext,
  syncOpenAiReaderContext,
} = createAiRender({
  translate: qiaomuReaderTranslate,
  Modal,
  Menu,
  MarkdownRenderer,
  Component,
  normalizeAiTurnContext,
  normalizeAiTurnLocation,
  locationLine,
  jumpToAiLocation,
  aiQuickPrompts,
  paintAiSource,
  readerHud,
  readerIsPdf,
  AI_CHAT_VIEW_TYPE,
  getAiChatView: () => AiChatView,
  getConfirmModal: () => ConfirmModal,
  openReadSettings: (app, readerView) => new ReadSettingsModal(app, readerView, "ai").open(),
  openPluginAiSettings,
  // The preview loads the stored bytes so a saved conversation still opens the
  // full image rather than the 160px thumbnail.
  attachmentSrc: async (attachment, owner) => {
    if (!attachment) return "";
    if (attachment.data) return `data:${attachment.mimeType || "image/png"};base64,${attachment.data}`;
    if (!attachment.file || !owner?.plugin) return attachment.thumb || "";
    const data = await readAiAttachmentBytes(owner.plugin, attachment.file);
    return data ? `data:${attachment.mimeType || "image/png"};base64,${data}` : (attachment.thumb || "");
  },
  saveImage: saveImageToFile,
});
// Settings defaults are assembled from concern-grouped fragments below. The
// fragments are spread in the original key order, so the resulting object keeps
// the exact persisted key layout: same keys, same values, same ordering.
const DEFAULT_SHELF = {
  // Interface language IDs are defined in UI_LANGUAGES.
  language: "zh", booksFolder: "", noteTemplate: "", notesFolder: "", bookNotesFolder: "",
  // Optional template used only for the one reading note created for each book.
  // It is deliberately separate from noteTemplate, which belongs to standalone
  // excerpt notes. Reusing that template could turn a reading note into a person,
  // meeting or project note just because the reader used that template elsewhere.
  bookNoteTemplate: "", autoBookNote: true, quotesToBookNote: true,
  dataFolder: "", bookTemplates: {}, exportColors: true,
  // Reading traces live in per-book folders under readingRoot (empty means
  // <dataFolder>/reading). storageLayout flips to "books" after the one-time
  // migration from the three legacy single-file stores.
  readingRoot: "", storageLayout: "legacy", storageMigratedAt: 0, storageMigrationError: "",
};
const DEFAULT_APPEARANCE = {
  theme: "paper", fontSize: 18, fontFamily: "zhuque",
  customFontFamily: "", customFontId: "", importedFonts: [],
  pageButtonsVisibility: "hover", lineHeight: 1.8, columns: "2",
  textAlign: "left",
};
const DEFAULT_TRANSLATION = {
  translateEnabled: false, translateTo: "zh-CN",
};
const DEFAULT_LIBRARY_UI = {
  bookNoteLinks: {}, locationMarks: [], bookNotePrompted: {}, coverFits: {},
  libCategory: "all",
};
const DEFAULT_READER_SESSION = {
  readerAdvOpen: false, readerHistOpen: false,
  askNoteTitle: true, shortNoteTitles: true, defaultHlColor: "yellow",
  selectionShowLabels: false, selectionActions: null,
  // The reading chip: pinyin and gloss for Han selections, an AI translation
  // for other scripts.
  autoPinyinInfo: true, autoTranslateEnglish: true,
  // Docked highlights list width, dragged in the reader.
  hlDockWidth: 300,
  bookTags: {}, navMode: "buttons",
  timerEnabled: true, dailyGoalMin: 15, readingLog: {}, lifetimeSeconds: 0,
  // Content-first "immersive" chrome: controls overlay the page and fully
  // retract after a short idle period. The page itself never changes size.
  immersive: true, mobileTopInset: 0,
  onboarded: false, promptedRepaired: false,
  // One-time repair for older builds that inferred a reading note from any
  // Markdown file carrying a `book` property, including templates/person notes.
  readingNoteLinksRepaired: false,
  // One-time data-safe migration: excerpts manually appended by older versions
  // shared the generated highlights section and could be erased by the next sync.
  manualExcerptSectionsMigrated: false,
  einkMode: false,
  // Reusable image signatures for PDF forms; data URLs stay in local settings.
  pdfSignatures: [],
};
const DEFAULT_AI = {
  aiCompanionVisible: null,
  aiEnabled: false, aiNeedsVerification: false, aiProvider: "",
  // The API key itself lives in Obsidian SecretStorage. data.json keeps only
  // the selected secret ID so vault syncing never copies the key.
  // aiSecret and aiBase remain only as migration bridges for versions before
  // 4.2.13. Active credentials and endpoint overrides are provider-scoped so
  // switching services cannot reuse or erase another service's configuration.
  aiSecret: "", aiKey: "", aiModel: "", aiBase: "",
  aiSecrets: {}, aiBases: {},
  // DeepSeek Search is independent from the chat provider. The key itself
  // lives in SecretStorage; only its secret id is stored here.
  aiWebSearchEnabled: true, aiWebSearchSecret: "", aiWebSearchBase: "",
  // Model and reasoning choices belong to the provider, not to the global AI
  // switch. A reader can move between Codex and Claude without losing either
  // selection. aiModel remains as a migration bridge for pre-3.7 installs.
  aiModels: {},
  // Provider-specific reasoning switches. An absent DeepSeek entry keeps the
  // service default (thinking enabled), while an explicit false survives
  // switching to another provider and back.
  aiThinking: {},
  // What the configured endpoint proved it can do (probe results per
  // provider/base/model) plus the manual override for a wrong probe.
  aiCapabilities: {},
  aiVisionMode: "auto", aiToolsMode: "auto",
  // Let the assistant look pages up, search and list highlights while it
  // answers. Read-only; the tools never write to the book.
  aiToolsEnabled: true,
  aiInto: "中文", aiSystem: "",
  // Local, bounded chat snapshots for the right sidebar. They never leave the
  // vault except when the reader explicitly sends a turn to the chosen model.
  aiChatHistory: [],
  downloadSources: DEFAULT_BOOK_SOURCES,
  ocrScannedPdf: true,
  ocrHybrid: false,
  ocrSidecarDir: "",
  ocrSidecarExe: "",
  ocrPython: "python",
};
const DEFAULT_READING_FLOW = {
  // The first manual append explains where the excerpt went and offers to open
  // the reading note. Later appends use a quiet toast; the reading-note button is
  // always available when the reader does want to open it.
  bookNoteAppendPromptSeen: false,
  readMode: "pages", pageTurnAnimation: true,
  progressToFrontmatter: false, quoteTemplate: "",
  noteOpenMode: "split", fitPage: false,
  notesNextToBook: false, perDevice: false, deviceProfiles: {},
  lastSeenVersion: "", whatsNewNote: false,
};
const DEFAULT = Object.assign(
  {},
  DEFAULT_SHELF, DEFAULT_APPEARANCE, DEFAULT_TRANSLATION, DEFAULT_LIBRARY_UI,
  DEFAULT_READER_SESSION, DEFAULT_AI, DEFAULT_READING_FLOW
);

const TRANSLATION_LANGUAGE_CHOICES = Object.freeze([
  ["zh-CN", "simplified-chinese"],
  ["ru", "russian"],
  ["en", "english"],
  ["de", "german"],
  ["fr", "french"],
  ["es", "spanish"],
]);
const THEMES = READER_THEMES;
function readerThemeLabel(id) {
  return qiaomuReaderTranslate((THEMES[id] && THEMES[id].label) || id);
}
function selectedReaderTheme(settings) {
  return migrateReaderTheme(settings.theme);
}
function setReaderTheme(settings, id) {
  settings.einkMode = false;
  settings.theme = migrateReaderTheme(id);
}
function qiaomuReaderLibTheme(settings) {
  return qiaomuReaderTheme(settings);
}
function qiaomuReaderTheme(settings) {
  const s = settings || {};
  if (s.einkMode === true) return THEMES.eink;
  return THEMES[migrateReaderTheme(s.theme)] || THEMES.paper;
}
const READER_FONTS = Object.freeze({
  custom: {
    id: "custom",
    stack: "Georgia,serif",
    labels: { ru: "custom-font", en: "Custom font", zh: "自定义字体" },
  },
  georgia: {
    id: "georgia",
    stack: "Georgia,'Times New Roman',serif",
    labels: { ru: "Georgia", en: "Georgia", zh: "Georgia" },
  },
  lora: {
    id: "lora",
    stack: "'Lora',Georgia,serif",
    labels: { ru: "Lora", en: "Lora", zh: "Lora" },
  },
  inter: {
    id: "inter",
    stack: "'Inter',system-ui,sans-serif",
    labels: { ru: "Inter", en: "Inter", zh: "Inter" },
  },
  systemSans: {
    id: "systemSans",
    stack: "-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei','Noto Sans CJK SC','Noto Sans SC',sans-serif",
    labels: { ru: "system-sans-serif", en: "System sans", zh: "系统黑体" },
    cjk: true,
  },
  sourceHanSerif: {
    id: "sourceHanSerif",
    stack: `'Source Han Serif CN','Source Han Serif SC','思源宋体 CN','Noto Serif CJK SC','Noto Serif SC','Songti SC','STSong','SimSun',serif`,
    labels: { ru: "Source Han Serif", en: "Source Han Serif", zh: "思源宋体" },
    cjk: true,
  },
  sourceHanSans: {
    id: "sourceHanSans",
    stack: `'Source Han Sans CN','Source Han Sans SC','思源黑体 CN','Noto Sans CJK SC','Noto Sans SC','PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif`,
    labels: { ru: "Source Han Sans", en: "Source Han Sans", zh: "思源黑体" },
    cjk: true,
  },
  songti: {
    id: "songti",
    stack: "'Songti SC','STSong','SimSun','Noto Serif CJK SC','Noto Serif SC',serif",
    labels: { ru: "cjk-serif", en: "CJK serif", zh: "宋体" },
    cjk: true,
  },
  kaiti: {
    id: "kaiti",
    stack: "'Kaiti SC','STKaiti','KaiTi','Noto Serif CJK SC','Songti SC',serif",
    labels: { ru: "kaiti", en: "Kaiti", zh: "楷体" },
    cjk: true,
  },
  lxgw: {
    id: "lxgw",
    stack: `'LXGW WenKai GB Screen','LXGW WenKai Screen','LXGW WenKai','霞鹜文楷','Songti SC','STSong','Noto Serif CJK SC',serif`,
    labels: { ru: "LXGW WenKai", en: "LXGW WenKai", zh: "霞鹜文楷" },
    cjk: true,
  },
  zhenkai: {
    id: "zhenkai",
    stack: `'LXGW ZhenKai GB','霞鹜臻楷 GB','Kaiti SC','STKaiti','KaiTi','Noto Serif CJK SC',serif`,
    labels: { ru: "LXGW ZhenKai GB", en: "LXGW ZhenKai GB", zh: "霞鹜臻楷 GB" },
    cjk: true,
  },
  zhuque: {
    id: "zhuque",
    stack: `'${BUNDLED_FONT_FAMILIES.zhuque}','Zhuque Fangsong (technical preview)','朱雀仿宋（预览测试版）','FangSong','STFangsong','Noto Serif CJK SC','Songti SC',serif`,
    labels: { ru: "Zhuque Fangsong", en: "Zhuque Fangsong", zh: "朱雀仿宋" },
    cjk: true,
  },
});
const FONTS = Object.fromEntries(Object.values(READER_FONTS).map((font) => [font.id, font.stack]));
function qiaomuReaderReaderFonts() { return Object.values(READER_FONTS); }
function qiaomuReaderFontLabel(font) { return font.labels[qiaomuReaderLanguage] || qiaomuReaderTranslate(font.labels.ru); }
async function ensureSelectedReaderFont(doc, plugin, settings = plugin.settings) {
  if (settings.fontFamily !== "custom" || !settings.customFontId) {
    return ensureBundledReaderFont(doc, settings.fontFamily);
  }
  try {
    const font = importedReaderFonts(settings).find((item) => item.id === settings.customFontId);
    if (!font) throw new Error("missing");
    await readerFontStore(plugin).load(doc, font);
    plugin._fontLoadErrors?.delete(font.id);
    return true;
  } catch {
    if (!plugin._fontLoadErrors) plugin._fontLoadErrors = new Set();
    if (!plugin._fontLoadErrors.has(settings.customFontId)) {
      plugin._fontLoadErrors.add(settings.customFontId);
      new Notice(qiaomuReaderTranslate("the-imported-font-is-unavailable-using-a-fallback-check-file-syn"));
    }
    return false;
  }
}
const ReaderFontPicker = class extends FuzzySuggestModal {
  constructor(app, fonts, choose) {
    super(app);
    this.fonts = fonts;
    this.choose = choose;
    this.setPlaceholder(qiaomuReaderTranslate("search-fonts"));
  }
  getItems() { return this.fonts; }
  getItemText(font) { return font.name; }
  renderSuggestion(match, el) {
    const font = match.item;
    el.createDiv({ text: font.name });
    const preview = el.createDiv({ cls: "qiaomu-reader-font-choice-preview", text: qiaomuReaderTranslate("mountains-and-pages-reading-123") });
    preview.style.fontFamily = font.family;
  }
  onChooseItem(font) { void this.choose(font); }
};
async function listReaderFonts(view) {
  const bridge = globalThis.qbrDesktop;
  if (bridge?.fonts?.list) {
    try {
      const fonts = await bridge.fonts.list();
      if (Array.isArray(fonts) && fonts.length) return fonts;
    } catch { /* desktop enumeration unavailable; fall back to the web API */ }
  }
  return listSystemFonts(view);
}
const buildCustomFontInput = createBuildCustomFontInput({
  FONTS,
  ReaderFontPicker,
  qiaomuReaderTranslate,
  listFonts: listReaderFonts,
});
function buildPageButtonsSetting(host, plugin) {
  new Setting(host)
    .setName(qiaomuReaderTranslate("page-turn-buttons"))
    .addDropdown((d) => d
      .addOption("hover", qiaomuReaderTranslate("show-when-pointer-approaches"))
      .addOption("always", qiaomuReaderTranslate("always-show"))
      .setValue(plugin.settings.pageButtonsVisibility || "hover")
      .onChange(async (value) => {
        plugin.settings.pageButtonsVisibility = value;
        const readers = plugin.app.workspace.getLeavesOfType(VIEW_TYPE).map((leaf) => leaf.view);
        if (plugin._openReaderModal) readers.push(plugin._openReaderModal);
        for (const reader of readers) {
          syncPageButtons(reader);
          if (reader.bookHtml && typeof reader.repaginate === "function") await reader.repaginate();
          else if (reader.bookHtml && typeof reader._repaginate === "function") await reader._repaginate();
        }
        await plugin.saveAll();
      }));
}
function hlColorCss(colorId) {
  const swatch = HL_COLORS.find((entry) => entry.id === colorId) || HL_COLORS[0];
  return swatch.css;
}
function qiaomuReaderPath(p) {
  const trimmed = String(p == null ? "" : p).trim();
  if (!trimmed) return "";
  try {
    const normalized = normalizePath(trimmed);
    return normalized === "/" ? "" : normalized;
  } catch {
    return trimmed.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
  }
}
const libraryData = createLibraryData({ translate: qiaomuReaderTranslate, path: qiaomuReaderPath });
const DEVICE_KEYS = ["theme", "fontSize", "fontFamily", "customFontFamily", "customFontId", "pageButtonsVisibility", "lineHeight", "columns", "textAlign", "einkMode"];
function qiaomuReaderDeviceKey() {
  let key = "desktop";
  try {
    if (Platform?.isPhone) key = "phone";
    else if (Platform?.isTablet) key = "tablet";
  } catch {
    // Optional step; a failure here must not interrupt reading.
  }
  return key;
}
function applyDeviceProfile(target) {
  if (!target?.perDevice) return;
  const profile = (target.deviceProfiles || {})[qiaomuReaderDeviceKey()];
  if (!profile) { return; }
  for (const field of DEVICE_KEYS) {
    if (profile[field] === undefined) continue;
    target[field] = profile[field];
  }
}
function captureDeviceProfile(target) {
  if (!target?.perDevice) return;
  target.deviceProfiles = target.deviceProfiles || {};
  const key = qiaomuReaderDeviceKey();
  const profiles = target.deviceProfiles;
  const profile = profiles[key] || (profiles[key] = {});
  for (const field of DEVICE_KEYS) profile[field] = target[field];
}
// hunting and makes the symptom impossible instead: the curtain (qiaomu-reader-booting)
const QIAOMU_READER_SETTLE_MS = 200;
function qiaomuReaderRevealWhenSettled(view) {
  const area = view.areaEl;
  if (!area) return;
  const win = winOf(area);
  win.clearTimeout(view._revealT);
  const width = () => (view.areaEl ? view.areaEl.clientWidth : 0);
  let last = width();
  const check = () => {
    if (!view.areaEl) return;
    const now = width();
    if (now !== last) { last = now; view._revealT = win.setTimeout(check, QIAOMU_READER_SETTLE_MS); return; }
    view.areaEl.removeClass("qiaomu-reader-booting");
    readerHud.hideVeil(view);
  };
  view._revealT = win.setTimeout(check, QIAOMU_READER_SETTLE_MS);
}
const QIAOMU_READER_SEL_HL = "qiaomu-reader-selection";
function qiaomuReaderPaintSelection(view, range) {
  try {
    if (!readerHud.isMobile(view.app)) return;
    if (view.pager && view.pager.scrollMode) return;
    if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight !== "function") return;
    CSS.highlights.set(QIAOMU_READER_SEL_HL, new Highlight(range.cloneRange()));
  } catch { /* decoration: never let it interrupt selecting */ }
}
function qiaomuReaderClearPaintedSelection() {
  try { if (typeof CSS !== "undefined" && CSS.highlights) CSS.highlights.delete(QIAOMU_READER_SEL_HL); }
  catch { /* nothing painted is a fine outcome */ }
}
// Reader layout and UI timing tunables.
const
  SHORT_PAGE_GAP = 0.35,
  FOUND_PAINT_MS = 4000,
  MAX_BOOK_COMMANDS = 60;
// Local calendar day (YYYY-MM-DD) backing every reading-log lookup.
const readerTodayKey = () => {
  const fallbackKey = () => new Date().toISOString().slice(0, 10);
  try { return window.moment ? window.moment().format("YYYY-MM-DD") : fallbackKey(); }
  catch { return fallbackKey(); }
};

function fmtReadTime(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  if (total < 60) {
    return total > 0 ? qiaomuReaderTranslate("less-than-a-minute") : "—";
  }
  const totalMin = Math.floor(total / 60);
  if (totalMin < 60) return qiaomuReaderTranslate("0-min", totalMin);
  const hours = Math.floor(totalMin / 60), spareMin = totalMin % 60;
  if (hours < 24) {
    return spareMin ? qiaomuReaderTranslate("0-h-1-min", hours, spareMin) : qiaomuReaderTranslate("0-h", hours);
  }
  const days = Math.floor(hours / 24), spareHours = hours % 24;
  return spareHours ? qiaomuReaderTranslate("0-d-1-h", days, spareHours) : qiaomuReaderTranslate("0-d", days);
}
function shiftDayKey(dayKey, dayDelta) {
  const anchor = new Date(`${dayKey}T12:00:00Z`);
  if (Number.isNaN(anchor.getTime())) return dayKey;
  anchor.setUTCDate(anchor.getUTCDate() + dayDelta);
  return anchor.toISOString().slice(0, 10);
}
function readingStreak(dayLog, todayKey) {
  if (!dayLog) return 0;
  const readThatDay = (k) => (dayLog[k] || 0) > 0;
  let cursor = readThatDay(todayKey) ? todayKey : shiftDayKey(todayKey, -1);
  if (!readThatDay(cursor)) return 0;
  let streak = 0;
  while (streak < 4000 && readThatDay(cursor)) { streak += 1; cursor = shiftDayKey(cursor, -1); }
  return streak;
}
function readingStats(dayLog, lifetimeSeconds, todayKey) {
  const log = dayLog || {};
  const dayKeys = Object.keys(log);
  let loggedSeconds = 0, daysRead = 0, best = 0, bestDay = "";
  for (const k of dayKeys) {
    const sec = log[k] || 0;
    loggedSeconds += sec;
    if (sec > 0) daysRead += 1;
    if (sec > best) { best = log[k]; bestDay = k; }
  }
  const recent = Array.from({ length: 14 }, (_, idx) => {
    const key = shiftDayKey(todayKey, idx - 13);
    return { key, sec: log[key] || 0 };
  });
  return {
    total: Math.max(lifetimeSeconds || 0, loggedSeconds),
    today: log[todayKey] || 0,
    streak: readingStreak(log, todayKey),
    daysRead,
    best,
    bestDay,
    avgPerDay: daysRead ? Math.round(loggedSeconds / daysRead) : 0,
    recent,
  };
}
// Reading-time tracking. Each open reader runs one interval that accrues
// seconds into the plugin day/lifetime logs, flushing to disk every
// TIMER_FLUSH_TICKS ticks and once when the daily goal is first reached.












// iframe events do not bubble to the host's immersive chrome or tap zones.
// Convert section coordinates before reusing the reader's navigation rules.
async function copyToClipboard(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* optional step; a failure here must not interrupt reading */ }
  try {
    const ta = activeDocument.createElement("textarea");
    ta.value = text;
    ta.addClass("qiaomu-reader-offscreen");
    activeDocument.body.appendChild(ta);
    ta.select();
    const ok = activeDocument.execCommand("copy");
    activeDocument.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

let workerReady = false;
async function setupWorker() {
  if (workerReady)
    return;
  try {
    const code = __PDF_WORKER_CODE__;
    if (!code) throw new Error("embedded pdf.worker is empty");
    pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(
      new Blob([code], { type: "application/javascript" })
    );
    workerReady = true;
    return;
  } catch (e) {
    console.error("UV Reader: could not start the embedded pdf.worker", e);
    new Notice(qiaomuReaderTranslate("could-not-prepare-pdf-reading-please-reinstall-the-plugin"));
  }
  workerReady = true;
}
const { extractPdf } = createPdfDocument({ setupWorker, win: window });

const PdfPaginator = createPdfPaginatorClass({
  FONTS,
  READER_FONTS,
  SHORT_PAGE_GAP,
  currentLanguage: () => qiaomuReaderLanguage,
});
function createPdfPaginator(view) {
  const pager = new PdfPaginator();
  pager.loadFont = (doc, settings) => ensureSelectedReaderFont(doc, view.plugin, settings);
  pager.pdfZoom = clampPdfZoom(view.pdfZoom);
  pager.onSpreadChange = (cur, total) => {
    if (view._openingBook || view._layoutPromise || view._closed) return;
    (view.updateUI || view._updateUI).call(view, cur, total);
    if (view.file) view.plugin.saveProgress(view.file.path, cur, total, pager.currentBlockIndex());
  };
  return pager;
}
function readerPaginationMappingCollapsed(pager) {
  if (!pager || pager.scrollMode || pager.total < 4 || typeof pager._blocks !== "function") return false;
  const blocks = pager._blocks();
  if (!blocks || blocks.length < 8) return false;
  // During a sidebar/workspace transition Chromium can report the final book
  // width while its multicol geometry is still stale. The end marker then says
  // the book has many spreads, but every real text block maps to spread zero:
  // the first screen is blank until any later resize happens to repaginate it.
  const probes = [blocks.length - 1, Math.floor(blocks.length / 2), Math.floor(blocks.length / 4)];
  return probes.every((index) => pager.spreadForBlock(index) === 0);
}
const TRANSLATE_CHUNK_LIMIT = 1600;

// Splits oversized input on sentence ends, falling back to spaces, then to a
// hard cut. Each produced piece is at most `limit` characters long.
function splitTranslateChunks(text, limit) {
  const pieces = [];
  let rest = text;
  while (rest.length > limit) {
    const sentence = rest.lastIndexOf(". ", limit);
    const anchor = sentence >= limit * 0.4 ? sentence : rest.lastIndexOf(" ", limit);
    const width = anchor > 0 ? anchor + 1 : limit;
    pieces.push(rest.slice(0, width));
    rest = rest.slice(width);
  }
  if (rest) pieces.push(rest);
  return pieces;
}

function translateRequestUrl(chunk, target) {
  return "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto"
    + `&tl=${encodeURIComponent(target)}&dt=t&q=${encodeURIComponent(chunk)}`;
}

function translateHttpError(message, reason, status) {
  const err = new Error(message);
  err.qiaomuReaderReason = reason;
  if (status !== undefined) err.qiaomuReaderStatus = status;
  return err;
}

async function requestTranslatedSegment(chunk, target) {
  const res = await requestUrl({ url: translateRequestUrl(chunk, target), method: "GET", throw: false });
  if ([429, 503].includes(res.status)) throw translateHttpError("translate rate-limited", "limit");
  if (res.status < 200 || 300 <= res.status) {
    throw translateHttpError(`translate http ${res.status}`, "http", res.status);
  }
  const payload = res.json;
  if (!Array.isArray(payload) || !Array.isArray(payload[0])) throw new Error("unexpected translate response");
  return payload[0].map((part) => (part && part[0]) || "").join("");
}

async function translateText(text, to = "ru") {
  const raw = text || "";
  const q = raw.replace(/\s+/g, " ").trim();
  if (!q.length) return "";
  let translated = "";
  for (const chunk of splitTranslateChunks(q, TRANSLATE_CHUNK_LIMIT)) {
    translated += await requestTranslatedSegment(chunk, to);
  }
  return translated.trim();
}
function updateEngineLocation(view, detail) {
  if (!detail || view._closed) return;
  view._engineLocation = detail;
  // 目录面板高亮当前章:引擎书用这一节在书里的 id 对齐目录条目(上游没有补丁也拿得到)。
  view._engineSectionId = view.engine?.sectionId?.(detail.index) ?? null;
  const pct = Math.round(Math.max(0, Math.min(1, detail.fraction || 0)) * 100);
  if (view.pbarFill) view.pbarFill.style.width = `${pct}%`;
  view.pctEl?.setText(`${pct}%`);
  view.locEl?.setText(detail.tocItem?.label || qiaomuReaderTranslate("reading-position"));
  if (view.pageInputEl) pageJump.update(view);
  syncReaderAiCapability(view);
  if (!view._openingBook) {
    syncOpenAiReaderContext(view);
    if (detail.cfi && Number.isFinite(detail.fraction)) {
      void view.plugin.saveEngineProgress(view.file.path, detail.fraction, detail.cfi);
    }
  }
}
function settleReader(view, delay = 220) {
  window.clearTimeout(view._contextSettleTimer);
  if (view.engine) {
    updateEngineLocation(view, view.engine.currentLocation());
    return;
  }
  view._contextSettleTimer = window.setTimeout(() => {
    if (view._openingBook || view._closed || view._layoutPromise || !view.pager?.flow?.isConnected || !view.areaEl?.clientWidth) return;
    if (Math.abs(view.areaEl.clientWidth - view.pager.builtWidth) >= 8) return;
    const moving = view.pager.flow.getAnimations?.().some((animation) => animation.playState === "running" || animation.pending);
    if (moving) { settleReader(view, 60); return; }
    view._readingAnchor = captureReadingAnchor(view.pager);
    syncOpenAiReaderContext(view);
    if (!readerIsPdf(view)) {
      const chapter = chapterForBlock(view.tocItems || [], view._readingAnchor?.block || 0);
      view.locEl?.setText(chapter || qiaomuReaderTranslate("reading-position"));
      view.locEl?.setAttribute("title", chapter || qiaomuReaderTranslate("reading-position"));
      view.pctEl?.setText(`${Math.round(view.pager.currentPct * 100)}%`);
    }
  }, delay);
}
function rememberReaderJump(view) {
  if (view.engine) {
    const cfi = view.engine.currentLocation()?.cfi;
    if (cfi) readerHud.showReturn(view, { cfi });
    return;
  }
  if (!readerIsPdf(view) || !view.pager?.flow) return;
  if (!view.pager.scrollMode) view.pager.applyTransform(false);
  const anchor = captureReadingAnchor(view.pager);
  readerHud.showReturn(view, anchor);
}
function addReaderNavigation(view, bot, findBtn, tocBtn, showTools = true) {
  if (showTools === false) return;
  bot.addClass("qiaomu-reader-navigation");
  const toggle = (name) => (view.togglePanel || view._togglePanel).call(view, name);
  const tools = bot.createDiv("qiaomu-reader-navigation-tools");
  view.tocBtn = tocBtn || tools.createEl("button", { cls: "qiaomu-reader-ibtn", attr: { type: "button", "aria-label": qiaomuReaderTranslate("table-of-contents") } });
  view.findBtn = findBtn || tools.createEl("button", { cls: "qiaomu-reader-ibtn", attr: { type: "button", "aria-label": qiaomuReaderTranslate("search-the-book") } });
  if (tocBtn) tools.appendChild(tocBtn);
  else { svgIcon(view.tocBtn, "list"); view.tocBtn.addEventListener("click", () => toggle("toc")); }
  if (findBtn) tools.appendChild(findBtn);
  else {
    svgIcon(view.findBtn, "search");
    view.findBtn.addEventListener("click", () => { toggle("find"); if (view.panelOpen === "find") view._findInput?.focus(); });
  }
  bot.prepend(tools);
}
function syncNavigationPanel(view, name) {
  if (name === "find") view._searchReturnSaved = false;
  view.contentEl?.toggleClass("qiaomu-reader-navigation-open", name === "find" || name === "toc");
  view.findPan?.toggleClass("qiaomu-reader-panel-open", name === "find");
  view.findBtn?.setAttribute("aria-expanded", String(name === "find"));
  view.tocBtn?.setAttribute("aria-expanded", String(name === "toc"));
}
async function jumpToAiQuote(plugin, file, quote) {
  plugin._aiQuoteJumpController?.abort();
  const controller = new AbortController();
  plugin._aiQuoteJumpController = controller;
  const current = () => !controller.signal.aborted;
  try {
    const target = plugin.app.vault.getAbstractFileByPath(file.path);
    if (!(target instanceof TFile)) throw new Error("Missing book");
    const leaf = plugin.app.workspace.getLeavesOfType(VIEW_TYPE).find(l => l.view.file?.path === target.path);
    const modal = plugin._openReaderModal;
    const view = modal?.file?.path === target.path ? modal : leaf?.view || await plugin.openFile(target);
    if (!current()) return;
    // Reveal before waiting: a background window can suspend the renderer's RAF.
    if (leaf && view === leaf.view) await plugin.app.workspace.revealLeaf(leaf);
    const valid = () => current() && !view?._closed && view?.file?.path === target.path;
    const deadline = Date.now() + 15000;
    while (valid() && Date.now() < deadline && (view._openingBook || (!view.engine && !view.pager?.flow))) {
      await new Promise(resolve => window.setTimeout(resolve, 100));
    }
    if (!valid()) return;
    if (view._openingBook || (!view.engine && !view.pager?.flow)) throw new Error("Book not ready");
    const engine = view.engine;
    const hits = [];
    if (engine) {
      // A citation lookup must not clear or cancel the user's book search.
      for await (const hit of engine.search(quote, { paint: false, limit: 2, signal: controller.signal })) {
        if (!valid() || view.engine !== engine) return;
        hits.push(hit);
        if (hits.length === 2) break;
      }
    } else hits.push(...searchBookBlocks(readerSearchTexts(view.pager.flow), quote, 2));
    if (!valid() || view.engine !== engine) return;
    if (hits.length !== 1) {
      if (view.panelOpen !== "find") (view.togglePanel || view._togglePanel).call(view, "find");
      view._findInput.value = quote;
      view._findInput.dispatchEvent(new (view._findInput.ownerDocument.defaultView.Event)("input"));
      view._findInput.focus();
      new Notice(qiaomuReaderTranslate("no-unique-source-location-found-please-check-the-search-results"));
      return;
    }
    if (engine) {
      await jumpToEngineHighlight(view, hits[0]);
      return;
    }
    rememberReaderJump(view);
    const [cur, total] = restoreReadingAnchor(view.pager, { block: hits[0].block, offset: hits[0].offset, pct: view.pager.currentPct });
    (view.updateUI || view._updateUI).call(view, cur, total);
    markFoundIn(view, quote);
    await plugin.saveProgress(target.path, cur, total, view.pager.currentBlockIndex());
  } catch {
    if (current()) new Notice(qiaomuReaderTranslate("cannot-locate-the-source-check-that-the-book-is-still-in-the-vau"));
  } finally {
    if (plugin._aiQuoteJumpController === controller) plugin._aiQuoteJumpController = null;
  }
}

function showLocationMarks(view) {
  const modal = new Modal(view.app);
  modal.onOpen = () => {
    const c = modal.contentEl;
    c.empty(); c.createEl("h3", { text: qiaomuReaderTranslate("location-bookmarks") });
    const marks = normalizeLocationMarks(view.plugin.settings.locationMarks).filter((item) => item.bookPath === view.file?.path
      && (view.engine ? !!item.anchor.cfi : readerIsPdf(view) && !item.anchor.cfi));
    if (!marks.length) c.createDiv({ text: qiaomuReaderTranslate("no-location-bookmarks-yet") });
    const save = async (items) => {
      const previous = view.plugin.settings.locationMarks;
      view.plugin.settings.locationMarks = items;
      try {
        await view.plugin.saveLocationMarks?.(items);
        await view.plugin.saveAll();
        modal.onOpen();
      } catch (error) { view.plugin.settings.locationMarks = previous; throw error; }
    };
    for (const mark of marks) {
      const row = c.createDiv("qiaomu-reader-location-mark");
      row.createEl("button", { cls: "qiaomu-reader-location-mark-open", text: mark.title }).addEventListener("click", () => {
        if (view.file?.path !== mark.bookPath) return;
        if (view.engine) {
          if (!mark.anchor.cfi) return;
          rememberReaderJump(view);
          void jumpToEngineHighlight(view, { cfi: mark.anchor.cfi })
            .then(() => modal.close())
            .catch(() => new Notice(qiaomuReaderTranslate("highlight-not-found")));
          return;
        }
        if (!readerIsPdf(view)) return;
        rememberReaderJump(view);
        const [cur, total] = restoreReadingAnchor(view.pager, mark.anchor);
        (view.updateUI || view._updateUI).call(view, cur, total);
        void view.plugin.saveProgress(view.file.path, cur, total, view.pager.currentBlockIndex());
        modal.close();
      });
      const rename = row.createEl("button", { cls: "qiaomu-reader-ibtn", attr: { "aria-label": qiaomuReaderTranslate("rename-bookmark") } });
      setIcon(rename, "pencil");
      rename.addEventListener("click", () => new ReaderNameModal(view.app, qiaomuReaderTranslate("rename-bookmark"), mark.title, (title) => save(normalizeLocationMarks(view.plugin.settings.locationMarks).map((item) => item.id === mark.id ? { ...item, title } : item))).open());
      const del = row.createEl("button", { cls: "qiaomu-reader-ibtn", attr: { "aria-label": qiaomuReaderTranslate("delete-bookmark") } });
      setIcon(del, "trash");
      del.addEventListener("click", () => new ConfirmModal(view.app, {
        title: qiaomuReaderTranslate("delete-bookmark"), body: mark.title, okText: qiaomuReaderTranslate("delete"), cancelText: qiaomuReaderTranslate("cancel"),
        onYes: async () => { try { await save(normalizeLocationMarks(view.plugin.settings.locationMarks).filter((item) => item.id !== mark.id)); } catch { new Notice(qiaomuReaderTranslate("saving-failed-check-vault-permissions-and-retry")); } },
      }).open());
    }
  };
  modal.open();
}

function addLocationMark(view) {
  if (!view.file || view._openingBook || view._closed) return;
  const file = view.file;
  const location = view.engine?.currentLocation();
  const anchor = view.engine ? (location?.cfi ? { cfi: location.cfi, pct: location.fraction } : null)
    : readerIsPdf(view) && view.pager?.flow ? captureReadingAnchor(view.pager) : null;
  if (!anchor) return;
  const excerpt = view.engine ? view.engine.visibleText().slice(0, 100)
    : view.pager.blockEl(anchor.block)?.textContent.slice(anchor.offset, anchor.offset + 100) || "";
  const label = view.engine ? location.tocItem?.label || qiaomuReaderTranslate("reading-position")
    : qiaomuReaderTranslate("page-0", anchor.pdfPage || 1);
  new ReaderNameModal(view.app, qiaomuReaderTranslate("bookmark-this-location"), label, async (title) => {
    const old = view.plugin.settings.locationMarks;
    view.plugin.settings.locationMarks = normalizeLocationMarks([...normalizeLocationMarks(old), { id: newAiSessionKey(), bookPath: file.path, title, excerpt, anchor }]);
    try { await view.plugin.saveLocationMarks?.(view.plugin.settings.locationMarks); await view.plugin.saveAll(); }
    catch (error) { view.plugin.settings.locationMarks = old; throw error; }
  }).open();
}

function addReadingMenuActions(menu, view) {
  menu.addItem((it) => it.setTitle(qiaomuReaderTranslate("bookmark-this-location")).setIcon("bookmark-plus").onClick(() => addLocationMark(view)));
  menu.addItem((it) => it.setTitle(qiaomuReaderTranslate("location-bookmarks")).setIcon("bookmark").onClick(() => showLocationMarks(view)));
  if ((view.file?.extension || "") === "pdf") {
    menu.addItem((it) => it.setTitle(qiaomuReaderTranslate("generate-text-layer")).setIcon("scan-text")
      .onClick(() => void view.generateTextLayerNow?.()));
  }
  if (view.plugin.settings.timerEnabled) menu.addItem((it) => it.setTitle(qiaomuReaderTranslate(view._running ? "pause-timer" : "start-timer")).setIcon(view._running ? "pause" : "play").onClick(() => readerTimer.toggle(view)));
}
function setReadingFocus(view, enabled) {
  if (view.app.isMobile) return;
  const workspace = view.app.workspace;
  if (enabled && !view._focusRestore) {
    if (!view.engine) {
      if (view.pager?.flow && !view.pager.scrollMode) view.pager.applyTransform(false);
      view._readingAnchor = captureReadingAnchor(view.pager);
    }
    const keepAiVisible = !workspace.rightSplit?.collapsed && workspace.getLeavesOfType(AI_CHAT_VIEW_TYPE).some(
      (leaf) => leaf.getRoot() === workspace.rightSplit && leaf.view.containerEl.isShown()
    );
    view._focusRestore = [workspace.leftSplit, workspace.rightSplit].map((side) => ({ side, collapsed: side?.collapsed }));
    for (const { side } of view._focusRestore) {
      if (side !== workspace.rightSplit || !keepAiVisible) side?.collapse();
    }
  } else if (!enabled && view._focusRestore) {
    const restore = view._focusRestore;
    view._focusRestore = null;
    for (const { side, collapsed } of restore) {
      if (collapsed === false) side?.expand();
      else if (collapsed === true) side?.collapse();
    }
  }
  view.contentEl?.toggleClass("qiaomu-reader-reading-focus", !!view._focusRestore);
  if (view._focusRestore && !view._focusExit) {
    const exit = view.contentEl.createEl("button", { cls: "qiaomu-reader-ibtn qiaomu-reader-focus-exit", attr: { type: "button", "aria-label": qiaomuReaderTranslate("exit-focus-reading") } });
    setIcon(exit, "minimize");
    exit.addEventListener("click", () => setReadingFocus(view, false));
    view._focusExit = exit;
  } else if (!view._focusRestore) {
    view._focusExit?.remove();
    view._focusExit = null;
  }
  view.focusBtn?.setAttribute("aria-pressed", String(!!view._focusRestore));
  view.focusBtn?.setAttribute("aria-label", qiaomuReaderTranslate(view._focusRestore ? "exit-focus-reading" : "focus-reading"));
  if (view.focusBtn) setIcon(view.focusBtn, view._focusRestore ? "minimize" : "maximize");
}
function setupReaderSelection(view) {
  const area = view.areaEl;
  const doc = area.ownerDocument;
  const down = (event) => selectionHud.beginReaderSelection(view, event);
  const up = () => {
    if (!view._selectionDragging) return;
    view._selectionDragging = false;
    view._scheduleSelCheck();
  };
  // The selection popup carries every action; right-click only suppresses the
  // platform menu so no second, duplicated menu appears.
  const context = (event) => event.preventDefault();
  const outside = (event) => {
    if (view._selectionMenuOpen || view.hlPopup?.contains(event.target) || area.contains(event.target)) return;
    view._hideHlPopup();
  };
  area.addEventListener("contextmenu", context);
  doc.addEventListener("pointerdown", outside);
  area.addEventListener("pointerdown", down);
  doc.addEventListener("pointerup", up);
  doc.addEventListener("pointercancel", up);
  view._selectionCleanup = () => {
    view._hideHlPopup();
    view._selectionMenu?.hide();
    window.clearTimeout(view._selectionFeedbackTimer);
    view._selectionFeedback?.remove();
    area.removeEventListener("contextmenu", context);
    doc.removeEventListener("pointerdown", outside);
    area.removeEventListener("pointerdown", down);
    doc.removeEventListener("pointerup", up);
    doc.removeEventListener("pointercancel", up);
  };
}
function readerIsPdf(view) {
  const extension = String(view?.file?.extension || view?.ext || "").toLowerCase();
  return extension === "pdf" || /\.pdf$/i.test(String(view?.file?.path || ""));
}
function readerPdfPages(view) {
  return [...(view.pager?.flow?.querySelectorAll(".qiaomu-reader-pdf-page-break[data-pdf-page-no]") || [])];
}
function pdfVisiblePageLabel(view, first) {
  const count = readerPdfPages(view).length;
  const columns = view.pager?.scrollMode ? 1 : (view.pager?.cols || 1);
  const last = Math.min(count, first + columns - 1);
  return last > first ? `${first}–${last}` : first;
}

function openReaderPagePicker(view) {
  if (!view.file || !view.pager?.total) return;
  const pager = view.pager;
  const pages = readerIsPdf(view) ? readerPdfPages(view) : [];
  new GoToPageModal(view.app, pages.length || pager.total, pages.length ? (pager.currentPdfPageNumber() || 1) - 1 : pager.spread, (n) => {
    rememberReaderJump(view);
    if (pages.length && pager.scrollMode) {
      pager.clip.scrollTop += pages[n - 1].getBoundingClientRect().top - pager.clip.getBoundingClientRect().top;
      pager.spread = Math.min(pager.total - 1, Math.floor(pager.clip.scrollTop / Math.max(1, pager.clip.clientHeight)));
    } else if (pages.length) {
      const x = pages[n - 1].getBoundingClientRect().left - pager.flow.getBoundingClientRect().left;
      pager.jumpTo(Math.floor(Math.round(x / (pager.sw / (pager.cols || 1))) / (pager.cols || 1)));
    } else pager.jumpTo(n - 1);
    (view.updateUI || view._updateUI).call(view, pager.spread, pager.total);
    void view.plugin.saveProgress(view.file.path, pager.spread, pager.total, pager.currentBlockIndex());
  }).open();
}
function showPdfZoomMenu(view, event) {
  const menu = new Menu();
  addPdfZoomMenuItems(menu, view);
  menu.showAtMouseEvent(event);
}
class PdfZoomModal extends Modal {
  constructor(app, view) { super(app); this.view = view; }
  onOpen() {
    this.setTitle(qiaomuReaderTranslate("custom-pdf-zoom"));
    const input = this.contentEl.createEl("input", { type: "number", attr: { min: String(PDF_ZOOM_MIN * 100), max: String(PDF_ZOOM_MAX * 100), step: "5", "aria-label": qiaomuReaderTranslate("zoom-percentage") } });
    input.value = String(Math.round(clampPdfZoom(this.view.pdfZoom) * 100));
    const apply = () => {
      if (!input.checkValidity() || !input.value) { input.reportValidity(); return; }
      pdfZoom.apply(this.view, Number(input.value) / 100);
      this.close();
    };
    this.contentEl.createEl("button", { text: qiaomuReaderTranslate("apply"), cls: "mod-cta" }).addEventListener("click", apply);
    input.addEventListener("keydown", (event) => { if (event.key === "Enter") apply(); });
    readerHud.autoFocus(input);
  }
}
function createPdfZoomControls(parent, view) {
  const group = parent.createDiv("qiaomu-reader-pdf-zoom-control");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", qiaomuReaderTranslate("pdf-zoom"));
  const out = group.createEl("button", {
    cls: "qiaomu-reader-pdf-zoom-step",
    attr: { type: "button", "aria-label": qiaomuReaderTranslate("zoom-pdf-out") },
  });
  svgIcon(out, "zoom-out");
  const label = group.createEl("button", { cls: "qiaomu-reader-pdf-zoom-value", attr: { type: "button" } });
  const input = group.createEl("button", {
    cls: "qiaomu-reader-pdf-zoom-step",
    attr: { type: "button", "aria-label": qiaomuReaderTranslate("zoom-pdf-in") },
  });
  svgIcon(input, "zoom-in");
  out.addEventListener("click", () => pdfZoom.change(view, -1));
  label.addEventListener("click", (event) => showPdfZoomMenu(view, event));
  input.addEventListener("click", () => pdfZoom.change(view, 1));
  view.pdfZoomControlEl = group;
  view.pdfZoomOutEl = out;
  view.pdfZoomLabelEl = label;
  view.pdfZoomInEl = input;
  const pan = group.createEl("button", { cls: "qiaomu-reader-pdf-zoom-step", attr: { type: "button", "aria-label": qiaomuReaderTranslate("pan-pdf"), "aria-pressed": "false" } });
  setIcon(pan, "hand");
  pan.addEventListener("click", () => pdfZoom.setPanMode(view, !view.pdfPanMode));
  view.pdfPanButton = pan;
  pdfZoom.syncControls(view);
  return group;
}
function createPdfZoomSettings(parent, view) {
  const row = parent.createDiv("qiaomu-reader-sz-row qiaomu-reader-pdf-zoom-settings");
  const out = row.createEl("button", {
    cls: "qiaomu-reader-sz-btn",
    attr: { type: "button", "aria-label": qiaomuReaderTranslate("zoom-pdf-out") },
  });
  svgIcon(out, "zoom-out");
  const label = row.createEl("button", {
    cls: "qiaomu-reader-sz-label qiaomu-reader-pdf-zoom-settings-value",
    attr: { type: "button", "aria-label": qiaomuReaderTranslate("fit-page") },
  });
  const input = row.createEl("button", {
    cls: "qiaomu-reader-sz-btn",
    attr: { type: "button", "aria-label": qiaomuReaderTranslate("zoom-pdf-in") },
  });
  svgIcon(input, "zoom-in");
  out.addEventListener("click", () => pdfZoom.change(view, -1));
  label.addEventListener("click", (event) => showPdfZoomMenu(view, event));
  input.addEventListener("click", () => pdfZoom.change(view, 1));
  view.pdfZoomSettingsLabelEl = label;
  pdfZoom.syncControls(view);
  parent.createDiv("qiaomu-reader-pan-hint").setText(qiaomuReaderTranslate("100-fits-the-page-pan-or-scroll-after-zooming-in"));
}
function addPdfZoomMenuItems(menu, view) {
  if (!readerIsPdf(view)) return;
  const zoom = clampPdfZoom(view.pdfZoom);
  menu.addSeparator();
  menu.addItem((item) => item
    .setTitle(qiaomuReaderTranslate("zoom-pdf-out-0", pdfZoomPercent(zoom)))
    .setIcon("zoom-out")
    .setDisabled(zoom <= PDF_ZOOM_MIN + 0.001)
    .onClick(() => pdfZoom.change(view, -1)));
  menu.addItem((item) => item
    .setTitle(qiaomuReaderTranslate("fit-page-100"))
    .setIcon("scan")
    .setDisabled(Math.abs(zoom - PDF_ZOOM_DEFAULT) < 0.001)
    .onClick(() => pdfZoom.apply(view, PDF_ZOOM_DEFAULT, null, "page")));
  menu.addItem((item) => item.setTitle(qiaomuReaderTranslate("custom-pdf-zoom")).setIcon("percent").onClick(() => new PdfZoomModal(view.app, view).open()));
  menu.addItem((item) => item.setTitle(qiaomuReaderTranslate("pan-pdf")).setIcon("hand").setChecked(!!view.pdfPanMode).onClick(() => pdfZoom.setPanMode(view, !view.pdfPanMode)));
  menu.addItem((item) => item
    .setTitle(qiaomuReaderTranslate("zoom-pdf-in-0", pdfZoomPercent(zoom)))
    .setIcon("zoom-in")
    .setDisabled(zoom >= PDF_ZOOM_MAX - 0.001)
    .onClick(() => pdfZoom.change(view, 1)));
}
function setupPdfZoomInteractions(view) {
  const area = view?.areaEl;
  if (!area) return;
  let drag = null;
  area.addEventListener("pointerdown", (event) => {
    if (!readerIsPdf(view) || event.pointerType === "touch" || !(view.pdfPanMode || event.button === 1)) return;
    const page = event.target.closest?.(".qiaomu-reader-pdf-page-break");
    const scroller = view.pager.scrollMode ? view.pager.clip : page;
    if (!scroller) return;
    event.preventDefault();
    event.stopPropagation();
    drag = { scroller, x: event.clientX, y: event.clientY, left: scroller.scrollLeft, top: scroller.scrollTop };
    view._pdfPanning = true;
    area.setPointerCapture(event.pointerId);
  }, true);
  area.addEventListener("pointermove", (event) => {
    if (!drag) return;
    event.preventDefault();
    drag.scroller.scrollLeft = drag.left + drag.x - event.clientX;
    drag.scroller.scrollTop = drag.top + drag.y - event.clientY;
  });
  const endDrag = () => { if (drag) view._pdfPanEndedAt = Date.now(); drag = null; view._pdfPanning = false; };
  area.addEventListener("pointerup", endDrag);
  area.addEventListener("pointercancel", endDrag);
  area.addEventListener("lostpointercapture", endDrag);
  area.addEventListener("click", (event) => {
    if (view.pdfPanMode || Date.now() - (view._pdfPanEndedAt || 0) < 300) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, true);
  area.addEventListener("wheel", (event) => {
    if (!readerIsPdf(view) || (!event.ctrlKey && !event.metaKey)) return;
    event.preventDefault();
    pdfZoom.apply(view, pdfZoomFromWheel(view.pdfZoom, event.deltaY), event);
  }, { passive: false });

  let pinchDistance = 0;
  let pinchZoom = PDF_ZOOM_DEFAULT;
  const distance = (touches) => Math.hypot(
    touches[0].clientX - touches[1].clientX,
    touches[0].clientY - touches[1].clientY,
  );
  area.addEventListener("touchstart", (event) => {
    if (!readerIsPdf(view) || event.touches.length !== 2) return;
    pinchDistance = distance(event.touches);
    pinchZoom = clampPdfZoom(view.pdfZoom);
  }, { passive: true });
  area.addEventListener("touchmove", (event) => {
    if (!readerIsPdf(view) || event.touches.length !== 2 || pinchDistance <= 0) return;
    event.preventDefault();
    pdfZoom.apply(view, pinchZoom * distance(event.touches) / pinchDistance, {
      clientX: (event.touches[0].clientX + event.touches[1].clientX) / 2,
      clientY: (event.touches[0].clientY + event.touches[1].clientY) / 2,
    });
  }, { passive: false });
  area.addEventListener("touchend", (event) => {
    if (event.touches.length < 2) pinchDistance = 0;
  }, { passive: true });
  area.addEventListener("touchcancel", () => { pinchDistance = 0; }, { passive: true });
}
// The desktop shell exposes its pi-ai runtime through the preload bridge; the
// reader only sees the stable aiExplain contract.
const aiRuntimeBridge = typeof window !== "undefined" && window.qbrDesktop ? window.qbrDesktop.ai || null : null;
const { aiExplain, aiExplainStep, aiComplete, aiTranslate, aiProbe } = createPiTransport({
  bridge: aiRuntimeBridge,
  aiConfig,
  aiMessages,
});

// --- AI attachments --------------------------------------------------------
// Images and small text files for the next turn. Only metadata and a
// thumbnail are persisted with the conversation; the bytes live in the data
// folder and are re-read when a saved chat is sent again.
// The bytes go into the book's folder when the per-book layout is active so a
// book carries its own attachments; otherwise they live in the global folder.
async function saveAiAttachment(plugin, attachment, bookPath = "") {
  if (!attachment?.data || attachment.file) return attachment;
  const inBook = bookPath && typeof plugin.resolveAttachmentPath === "function"
    ? await plugin.resolveAttachmentPath(bookPath, attachment).catch(() => "")
    : "";
  const path = inBook || aiAttachmentPath(plugin.settings.dataFolder, attachment);
  try {
    const folder = path.substring(0, path.lastIndexOf("/"));
    if (folder && !plugin.app.vault.getAbstractFileByPath(folder)) {
      await plugin.app.vault.createFolder(folder).catch(() => {});
    }
    await plugin.app.vault.createBinary(path, bytesFromBase64(attachment.data).buffer);
    return { ...attachment, file: path };
  } catch {
    return attachment;
  }
}

// Where the reader is right now: attached to every question so the model (and
// the conversation itself) knows which page "here" means.
function readerAiPosition(view) {
  if (!view?.file || view._closed) return null;
  try { return normalizeAiTurnLocation(aiToolState(view, null).position?.()); }
  catch { return null; }
}

// A location chip in the conversation goes back to that spot in the book.
async function jumpToAiLocation(chat, value) {
  const location = normalizeAiTurnLocation(value);
  const view = readerViewForChat(chat);
  if (!location || !view) return;
  const leaf = view.leaf;
  if (leaf) { try { await chat.plugin.app.workspace.revealLeaf(leaf); } catch { /* stay where we are */ } }
  if (view.engine) {
    if (location.percent) { void view.engine.goToFraction(location.percent); }
    return;
  }
  if (location.page) pageJump.jump(view, location.page);
}

// --- AI tools --------------------------------------------------------------
// The tools read through the reader and the plugin; the tools module sees only
// this state object, which keeps the formatting and schemas testable.
// Real PDF page count: pager.total counts viewport screens in scroll mode
// (scrollHeight / viewportHeight, so a 201-page scan can read as 332), while
// the lazy view keeps one text slot per actual page.
function pdfPageCount(view) {
  const tracked = Number(view?._pdfLazy?._pageText?.length);
  if (Number.isFinite(tracked) && tracked > 0) return tracked;
  return Number(view?.pager?.total) || 0;
}

// "6-7", "6,7" or "6" → page numbers clamped to the document.
function parseTocPageRange(value, total) {
  const pages = [];
  for (const part of String(value || "").split(/[,，、\s]+/).filter(Boolean)) {
    const range = part.match(/^(\d+)\s*[-–—~～]\s*(\d+)$/);
    if (range) {
      const from = Number(range[1]), to = Number(range[2]);
      for (let page = from; page <= to; page += 1) if (page >= 1 && page <= total) pages.push(page);
    } else if (/^\d+$/.test(part)) {
      const page = Number(part);
      if (page >= 1 && page <= total) pages.push(page);
    }
  }
  return [...new Set(pages)].sort((a, b) => a - b);
}

// Printed page ↔ PDF page anchors by matching generated entries to outline
// labels; whichever printed column sits closest to the outline destination is
// taken as the anchor (outlines often point at the answer pages).
function tocAnchors(outline, entries) {
  const key = (value) => String(value || "").replace(/\s+/g, "").replace(/试题\*?\d*/g, "").replace(/解答/g, "").toLowerCase();
  const byKey = new Map();
  for (const item of outline || []) {
    const itemKey = key(item?.label);
    if (itemKey && Number(item?.page) > 0) byKey.set(itemKey, Number(item.page));
  }
  const anchors = [];
  for (const entry of entries || []) {
    const pdf = byKey.get(key(entry?.title));
    if (!pdf) continue;
    const candidates = [entry.page, entry.page2].map((value) => Math.round(Number(value))).filter((value) => value > 0);
    if (!candidates.length) continue;
    const printed = candidates.reduce((best, value) => (Math.abs(pdf - value) < Math.abs(pdf - best) ? value : best));
    anchors.push({ printed, pdf });
  }
  return anchors;
}

// Generated TOCs are stored beside the reading data with the same stamp the
// PDF path uses. Engine entries use a CFI (or href when the printed page
// already links to a chapter) instead of a page number.
function readerFileStamp(file) {
  const stat = file?.stat || {};
  return Number.isFinite(stat.mtime) || Number.isFinite(stat.size) ? `${stat.mtime || 0}:${stat.size || 0}` : "";
}

function mergeEngineTocItems(existing, generated) {
  const out = [];
  const seen = new Set();
  const push = (item) => {
    const label = String(item?.label || item?.title || "").trim();
    if (!label) return;
    const key = normalizeTocText(label);
    if (key && seen.has(key)) return;
    if (key) seen.add(key);
    out.push({
      label,
      level: Math.max(1, Number(item?.level) || 1),
      cfi: String(item?.cfi || ""),
      href: String(item?.href || ""),
      sectionId: item?.sectionId == null ? "" : String(item.sectionId),
      anchorPath: Array.isArray(item?.anchorPath) ? item.anchorPath.map(Number) : null,
      anchorText: String(item?.anchorText || ""),
      anchorId: String(item?.anchorId || ""),
    });
  };
  for (const item of Array.isArray(generated) ? generated : []) push(item);
  for (const item of Array.isArray(existing) ? existing : []) push(item);
  return out;
}

async function scanEpubToc(view) {
  if (!view?.engine?.sectionDocuments) return null;
  const sections = await view.engine.sectionDocuments();
  const report = buildEpubToc(sections, {
    cfiFromRange: (index, range) => view.engine.cfiFromRange(index, range),
  });
  view._epubTocScan = report;
  return report;
}

function aiToolState(view, plugin, options = {}) {
  const pager = view?.pager;
  const engine = view?.engine;
  const format = String(view?.file?.extension || "").toLowerCase();
  const generatedTocFormat = format === "epub" || format === "azw3";
  const total = Number(pager?.total) || 0;
  const tocItems = view?.tocItems || [];
  const chat = options.chat || null;
  const lastUserTurn = (chat?.turns || []).filter((turn) => turn.role === "user").at(-1);
  const webSearchQuestion = typeof lastUserTurn?.content === "string" ? lastUserTurn.content : "";
  const plans = chat ? (chat._workshopPlans ||= new Map()) : new Map();
  const userTurns = () => (chat?.turns || []).filter((turn) => turn.role === "user").length;
  const blockPage = (index) => {
    try { return pageForBlock(pager.flow, index); } catch { return null; }
  };
  const blockTexts = () => {
    try { return [...pager._blocks()].map((el) => String(el.textContent || "")); } catch { return []; }
  };
  // These outcomes are safe to submit from the AI after an explicit in-app
  // confirmation. The catalogue still lists the rest, but opening their panel
  // is the right first step until their parameter sets are validated here.
  const STARTABLE_WORKSHOP = new Set([
    "make-searchable",
    "searchable-copy",
    "exam-answer-page",
    "extract-text",
    "questions-and-answers",
    "convert-word",
    "convert-markdown",
    "convert-pdf",
    "convert-kindle",
    "make-ebook",
    "translate-ebook",
    "bilingual-ebook",
    "bilingual-ebook-side",
    "classical-modern",
    "script-simplified",
    "script-traditional",
  ]);
  const docvortexSettings = () => docvortexTaskSettings(plugin?.settings || {});
  const formulaSettings = () => formulaTaskSettings(plugin?.settings || {});
  const workshopChoice = (key, allowed, fallback) => {
    try {
      const value = String(window.localStorage.getItem(key) || "");
      return allowed.includes(value) ? value : fallback;
    } catch { return fallback; }
  };
  const bookStyleSettings = (translationLayout = "stacked") => {
    let saved = {};
    try { saved = JSON.parse(window.localStorage.getItem("qbr-workshop-book-style") || "{}"); } catch { saved = {}; }
    const styles = {};
    for (const key of ["indent", "spacing"]) {
      if (Number.isFinite(Number(saved[key]))) styles[key] = Number(saved[key]);
    }
    if (["left", "center"].includes(String(saved.headingAlign))) styles.headingAlign = String(saved.headingAlign);
    styles.translationLayout = translationLayout === "side" ? "side" : "stacked";
    const coverMode = ["template", "none", "auto", "image"].includes(String(saved.coverMode)) ? String(saved.coverMode) : "template";
    return {
      styles,
      cover: {
        mode: coverMode,
        imagePath: coverMode === "image" ? String(saved.coverImage || "") : "",
        subtitle: String(saved.subtitle || ""),
        palette: String(saved.coverPalette || "warm"),
        fit: saved.coverFit === "cover" ? "cover" : "contain",
      },
      tocTitle: String(saved.tocTitle || ""),
      tocDepth: ["1", "2", "3"].includes(String(saved.tocDepth)) ? Number(saved.tocDepth) : 3,
    };
  };
  const workshopOutputPath = (sourcePath, extension, category = "exports") => {
    const exists = (candidate) => Boolean(plugin.app?.vault?.getAbstractFileByPath?.(candidate));
    const spacePath = spaceOutputPath(sourcePath, category, extension, { exists });
    if (spacePath) return spacePath;
    const normalized = String(sourcePath || "").replace(/\\/g, "/");
    const slash = normalized.lastIndexOf("/");
    const dir = slash >= 0 ? normalized.slice(0, slash + 1) : "";
    const name = normalized.slice(slash + 1) || "book";
    const base = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name;
    let out = `${dir}${base}.${extension}`;
    for (let index = 1; exists(out); index += 1) out = `${dir}${base} (${index}).${extension}`;
    return out;
  };
  const getWorkshopOptions = () => {
    if (typeof plugin?.workshopCapabilities !== "function") return [];
    return (plugin.workshopCapabilities({ extension: format, readerView: view }) || [])
      .filter((capability) => !capability.hidden)
      .map((capability) => ({
        ...capability,
        startable: STARTABLE_WORKSHOP.has(capability.id),
      }));
  };
  const buildWorkshopPlan = (title) => {
    if (!view?.file?.path) return { ok: false, error: "请先打开一个文档。" };
    const options = getWorkshopOptions();
    const capability = options.find((item) => item.title === title || item.id === title)
      || options.find((item) => item.title.includes(title) || title.includes(item.title));
    if (!capability) return { ok: false, error: "没有找到这个文档能力。" };
    if (!capability.startable) {
      return { ok: false, error: "这个能力需要更多设置，那里可以选择文件和参数。" };
    }
    if (Array.isArray(capability.formats) && !capability.formats.includes(format)) {
      return { ok: false, error: "这个操作目前不适用于当前文档格式。" };
    }
    if (capability.id === "exam-answer-page") {
      if (!Array.isArray(capability.formats) || !capability.formats.includes(format)) {
        return { ok: false, error: "这个操作目前不适用于当前文档格式。" };
      }
      const config = taskAiConfig(aiConfig(plugin));
      if (!config?.id || !config.base || !config.model || (config.needsKey && !config.key)) {
        return { ok: false, error: "制作 AI 答题页需要先配置 AI 模型。" };
      }
      const out = workshopOutputPath(view.file.path, "AI答题页.html", "quizzes");
      return {
        ok: true,
        id: capability.id,
        title: "制作 AI 答题页",
        summary: capability.summary,
        sourceLabel: view.file.basename,
        outputLabel: out.split("/").pop() || "AI答题页",
        kind: "quiz-llm-export",
        detail: view.file.basename,
        payload: {
          // Mirror the workshop's answer-page payload: the narrowed extraction
          // settings (not the whole plugin settings object) keep cached text
          // layers identical between the two entry points.
          settings: formulaSettings(),
          config,
          source: view.file.path,
          out,
        },
      };
    }
    if (capability.id === "make-searchable" || capability.id === "searchable-copy") {
      if (typeof plugin.ocrConfigured === "function" && !plugin.ocrConfigured()) {
        return { ok: false, error: "这个文档要支持全文搜索，还需要先完成一次图片文字识别设置。" };
      }
      if (capability.id === "make-searchable" && view._ocrJob) {
        return { ok: false, error: "这个文档的全文搜索已经在准备中，稍等一下；需要独立副本时可以选择另存一份。" };
      }
      const exportCopy = capability.id === "searchable-copy";
      return {
        ok: true,
        id: capability.id,
        title: exportCopy ? "另存一份可搜索副本" : "让文档支持全文搜索",
        summary: capability.summary,
        sourceLabel: view.file.basename,
        outputLabel: exportCopy ? "原文件旁的可搜索副本" : "当前阅读（不生成新文件）",
        kind: exportCopy ? "ocr-export" : "ocr-cache",
        detail: view.file.basename,
        payload: { settings: plugin.settings, source: view.file.path },
      };
    }
    if (capability.id === "extract-text" || capability.id === "questions-and-answers") {
      const questions = capability.id === "questions-and-answers";
      const kind = questions ? "questions-extract" : format === "pdf" ? "extract-pdf" : "extract-docvortex";
      const mode = workshopChoice("qbr-workshop-extract-mode", ["auto", "mineru", "text", "vision"], "auto");
      const rawAiConfig = questions ? taskAiConfig(aiConfig(plugin)) : null;
      const questionsAiConfig = rawAiConfig?.id && rawAiConfig.base && rawAiConfig.model
        && (!rawAiConfig.needsKey || rawAiConfig.key) ? rawAiConfig : null;
      return {
        ok: true,
        id: capability.id,
        title: questions ? "整理文档里的题目和答案" : "导出可编辑文本",
        summary: capability.summary,
        sourceLabel: view.file.basename,
        outputLabel: questions ? "原文件旁的题库" : "原文件旁的可编辑文本",
        kind,
        detail: view.file.basename,
        payload: {
          settings: formulaSettings(),
          source: view.file.path,
          mode,
          refresh: false,
          ...(questions && questionsAiConfig ? { aiConfig: questionsAiConfig } : {}),
        },
      };
    }
    if (capability.id === "make-ebook") {
      const out = workshopOutputPath(view.file.path, "epub", "exports");
      return {
        ok: true,
        id: capability.id,
        title: "制作电子书",
        summary: capability.summary,
        sourceLabel: view.file.basename,
        outputLabel: out.split("/").pop() || "电子书.epub",
        kind: "book-build",
        detail: view.file.basename,
        payload: {
          settings: formulaSettings(),
          source: view.file.path,
          out,
          title: view.file.basename,
          author: "",
          ...bookStyleSettings("stacked"),
          dropPrintedToc: true,
          refresh: false,
        },
      };
    }
    const bookVariant = {
      "translate-ebook": { mode: "translated" },
      "bilingual-ebook": { mode: "stacked" },
      "bilingual-ebook-side": { mode: "side" },
      "classical-modern": { mode: "stacked", classical: true },
      "script-simplified": { mode: "script", script: "s" },
      "script-traditional": { mode: "script", script: "t" },
    }[capability.id];
    if (bookVariant) {
      const needsAi = bookVariant.mode !== "script";
      const config = needsAi ? taskAiConfig(aiConfig(plugin)) : null;
      if (needsAi && (!config?.id || !config.base || !config.model || (config.needsKey && !config.key))) {
        return { ok: false, error: "翻译、双语对照和文白对照需要先在「设置 → AI 助读」配置模型。" };
      }
      const label = bookVariant.mode === "script"
        ? (bookVariant.script === "s" ? "原文件旁的简体 EPUB" : "原文件旁的繁体 EPUB")
        : bookVariant.mode === "side"
          ? "原文件旁的左右对照 EPUB"
          : bookVariant.classical
            ? "原文件旁的文白对照 EPUB"
            : bookVariant.mode === "translated"
              ? "原文件旁的译文 EPUB"
              : "原文件旁的双语 EPUB";
      return {
        ok: true,
        id: capability.id,
        title: capability.title,
        summary: capability.summary,
        sourceLabel: view.file.basename,
        outputLabel: label,
        kind: "book-build",
        detail: view.file.basename,
        payload: {
          settings: formulaSettings(),
          source: view.file.path,
          title: "",
          author: "",
          ...bookStyleSettings(bookVariant.mode === "side" ? "side" : "stacked"),
          dropPrintedToc: true,
          refresh: false,
          translation: {
            mode: bookVariant.mode,
            direction: "auto",
            classical: bookVariant.classical === true,
            script: bookVariant.script || "t",
            config,
          },
        },
      };
    }
    const conversion = {
      "convert-word": { format: "docx", label: "Word" },
      "convert-markdown": { format: "markdown", label: "Markdown" },
      "convert-pdf": { format: "pdf", label: "PDF" },
    }[capability.id];
    if (conversion) {
      const out = workshopOutputPath(view.file.path, conversion.format === "markdown" ? "md" : conversion.format, "exports");
      if (IMAGE_SOURCE_FORMATS.has(format) && conversion.format === "pdf") {
        return {
          ok: true,
          id: capability.id,
          title: "图片转 PDF",
          summary: capability.summary,
          sourceLabel: view.file.basename,
          outputLabel: out.split("/").pop() || "PDF 文件",
          kind: "images-pdf",
          detail: view.file.basename,
          payload: {
            images: [view.file.path],
            settings: formulaSettings(),
            out,
          },
        };
      }
      const parseMode = format === "pdf"
        ? workshopChoice("qbr-workshop-parse", ["text", "mineru", "mineru-local", "layout"], "local")
        : "local";
      const useFormula = parseMode === "mineru" || parseMode === "mineru-local";
      const useText = parseMode === "text";
      const useLayout = parseMode === "layout" && conversion.format === "pdf";
      const kind = useLayout ? "layout-convert" : useFormula ? "formula-convert" : useText ? "text-convert" : "docvortex-convert";
      const settings = useFormula || useText || useLayout ? formulaSettings() : docvortexSettings();
      return {
        ok: true,
        id: capability.id,
        title: `把文档转成 ${conversion.label}`,
        summary: capability.summary,
        sourceLabel: view.file.basename,
        outputLabel: out.split("/").pop() || `${conversion.label} 文件`,
        kind,
        detail: view.file.basename,
        payload: {
          settings,
          source: view.file.path,
          format: conversion.format,
          out,
          ...(useFormula ? { mineruSource: parseMode === "mineru-local" ? "local" : "" } : {}),
        },
      };
    }
    if (capability.id === "convert-kindle") {
      if (format !== "epub") return { ok: false, error: "这个操作目前需要 EPUB 文件。" };
      const out = workshopOutputPath(view.file.path, "azw3", "exports");
      return {
        ok: true,
        id: capability.id,
        title: "把文档转换成 Kindle 格式",
        summary: capability.summary,
        sourceLabel: view.file.basename,
        outputLabel: out.split("/").pop() || "Kindle 文件",
        kind: "ebook-convert",
        detail: view.file.basename,
        payload: {
          settings: { calibrePath: String(plugin?.settings?.calibrePath || "") },
          source: view.file.path,
          format: "azw3",
          out,
        },
      };
    }
    return { ok: false, error: "这个操作需要更多设置。" };
  };
  const prepareWorkshopTask = (title) => {
    const plan = buildWorkshopPlan(title);
    if (!plan?.ok) return plan;
    // These paths run through pdf_tool, which removes watermarks, headers,
    // footers and page numbers before the model sees the document. A raw text
    // layer full of repeated province names is not a recognition failure.
    if (format === "pdf" && ["quiz-llm-export", "quiz-export", "extract"].includes(plan.kind)) {
      plan.cleanupNote = "水印、页眉页脚和页码会在提取时自动清理；文字层里重复的省份/机构名不影响题目识别。";
    }
    plan.preparedAt = Date.now();
    plan.preparedUserTurns = userTurns();
    plan.sourcePath = view.file.path;
    plan.operation = title;
    plans.set(plan.id, plan);
    if (chat) chat._confirmWorkshopTask = (operation) => startWorkshopTask(operation, { byUser: true });
    return plan;
  };
  const startWorkshopTask = async (title, { byUser = false } = {}) => {
    const plan = plans.get(title)
      || Array.from(plans.values()).find((item) => item.title === title || item.id === title || item.operation === title);
    if (!plan) return { ok: false, error: "请先准备任务，并等读者确认后再开始。" };
    if (Date.now() - plan.preparedAt > 10 * 60_000) {
      plans.delete(plan.id);
      return { ok: false, error: "之前的准备已经过期，请重新准备。" };
    }
    if (!byUser && userTurns() <= plan.preparedUserTurns) {
      return { ok: false, error: "请先让读者确认准备内容，再开始任务。" };
    }
    if (view.file.path !== plan.sourcePath) {
      plans.delete(plan.id);
      return { ok: false, error: "当前打开的书已经变化，请重新准备。" };
    }
    const bridge = typeof window !== "undefined" ? window.qbrDesktop?.workshop : null;
    if (typeof bridge?.start !== "function") return { ok: false, error: "当前环境不能开始文档处理。" };
    try {
      const taskId = await bridge.start({
        kind: plan.kind,
        title: plan.title,
        detail: plan.detail,
        bookPath: plan.sourcePath,
        payload: plan.payload,
        notify: true,
        origin: "assistant",
      });
      if (!taskId) return { ok: false, error: "任务没有进入队列。" };
      plans.delete(plan.id);
      return { ok: true, taskId, title: plan.title };
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  };
  return {
    format,
    pageCount: total,
    // Only a model that was checked for images gets page pictures.
    canSeeImages: options.canSeeImages === true,
    position: () => {
      if (engine) {
        const location = engine.currentLocation?.() || {};
        const section = location.section || {};
        return {
          label: location.tocItem?.label || "",
          page: Number.isFinite(section.current) ? section.current + 1 : undefined,
          percent: Number.isFinite(location.fraction) ? location.fraction : undefined,
        };
      }
      const page = currentBookPage(view);
      return {
        label: chapterForBlock(tocItems, Number.isFinite(pager?.currentBlockIndex?.()) ? pager.currentBlockIndex() : -1) || "",
        page: Number.isFinite(page) ? page : undefined,
        percent: total && Number.isFinite(page) ? page / total : undefined,
      };
    },
    outline: () => tocItems
      .map((item) => ({ label: String(item.label || item.title || ""), page: Number.isFinite(item.page) ? item.page : undefined }))
      .filter((item) => item.label),
    readPages: format === "pdf"
      ? (start, count) => {
        const pages = [];
        for (let page = start; page < start + count; page += 1) {
          let text = "";
          try { text = String(view._pdfLazy?.textFor?.(page) || ""); } catch { text = ""; }
          pages.push({ page, text });
        }
        return pages;
      }
      : null,
    readCurrent: engine
      ? () => ({
        label: engine.currentLocation?.()?.tocItem?.label || "",
        text: String(engine.visibleText?.() || "").slice(0, 6_000),
      })
      : null,
    // Rasterise one PDF page for the model (same renderer the reader shows).
    renderPageImage: format === "pdf"
      ? async (page) => {
        try {
          const rendered = await view._pdfLazy?.render?.(page, docOf(view.areaEl || view.contentEl));
          const src = String(rendered?.src || "");
          const data = src.split(",")[1] || "";
          return data ? { data, mimeType: pdfRenderMime(rendered) } : null;
        } catch {
          return null;
        }
      }
      : null,
    search: format === "pdf"
      ? (query, limit) => searchBookBlocks(blockTexts(), query, limit).map((hit) => ({
        page: blockPage(hit.block),
        snippet: `${hit.pre}${hit.hit}${hit.post}`,
      }))
      : engine
        ? async (query, limit) => {
          const hits = [];
          for await (const hit of engine.search(query, { paint: false, limit })) {
            hits.push({ label: engine.labelForCfi(hit.cfi), snippet: hit.excerpt });
          }
          return hits;
        }
        : null,
    highlights: () => (view?.file ? plugin.getHighlights(view.file.path) : []).map((hl) => ({
      label: highlightWhere(view, hl),
      text: String(hl.text || "").slice(0, 200),
      comment: String(hl.comment || "").slice(0, 200),
    })),
    hasReader: Boolean(view?.file),
    hasWorkshop: Boolean(view?.file) && typeof plugin?.workshopCapabilities === "function",
    workshopOptions: Boolean(view?.file) && typeof plugin?.workshopCapabilities === "function" ? getWorkshopOptions : null,
    prepareWorkshopTask: Boolean(view?.file) && typeof plugin?.workshopCapabilities === "function" ? prepareWorkshopTask : null,
    startWorkshopTask: Boolean(view?.file) && typeof plugin?.workshopCapabilities === "function" ? startWorkshopTask : null,
    // DeepSeek Search is independent of the chat provider. It stays hidden
    // until a search key is configured, then the model decides when to use it.
    hasWebSearch: Boolean(plugin?.webSearchAvailable?.()),
    webSearchQuestion,
    webSearch: plugin?.webSearchAvailable?.()
      ? (query, options = {}) => plugin.searchWeb(query, options)
      : null,
    webFetch: plugin?.webSearchAvailable?.()
      ? (url) => plugin.fetchWeb(url)
      : null,
    // Online book search/download run in the main process; both stay null
    // without the desktop bridge so the tools stay hidden/refusing cleanly.
    searchBooks: plugin && typeof plugin.searchOnlineBooks === "function"
      ? (query) => plugin.searchOnlineBooks(query)
      : null,
    downloadBook: plugin && typeof plugin.downloadBook === "function"
      ? async (result) => {
        const jobId = `ai-${Date.now().toString(36)}`;
        let timer = null;
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => resolve({ ok: false, error: "下载仍在后台进行，完成后会出现在书库。" }), 180_000);
        });
        const outcome = await Promise.race([plugin.downloadBook(jobId, result, {}), timeout]);
        clearTimeout(timer);
        if (outcome?.ok && outcome.name) {
          try { new Notice(qiaomuReaderTranslate("search-online-downloaded-0", outcome.name), 8000); } catch { /* headless */ }
        }
        return outcome;
      }
      : null,
    // ── generated table of contents ─────────────────────────────────────────
    // PDF scans its derived text layer and uses printed page numbers; EPUB
    // reads the printed contents page from section documents and matches titles
    // to CFIs. Both store a draft; toc_apply swaps the outline and rebuilds the
    // TOC panel, toc_apply({undo:true}) restores it.
    tocScan: format === "pdf" && view?._pdfLazy
      ? () => {
        const total = pdfPageCount(view);
        const pages = [];
        for (let page = 1; page <= total; page += 1) pages.push({ page, text: String(view._pdfLazy.textFor?.(page) || "") });
        const candidates = tocCandidates(pages);
        const ranges = tocPageRanges(candidates);
        const ranked = [...ranges].sort((a, b) => b.score - a.score || b.count - a.count || a.from - b.from);
        const best = ranked[0] || null;
        // A book's index also has dotted leaders and page numbers, but it
        // scores far below the real TOC run. Keep only comparable ranges so
        // the model does not mistake the index for the contents.
        const display = best
          ? ranked.filter((range, index) => index === 0 || range.score >= best.score * 0.8).slice(0, 4)
          : [];
        const lines = [`已扫描 ${total} 页；已有大纲 ${(view._pdfOutline || []).length} 条。`];
        if (best) {
          lines.push("目录页候选范围（按目录特征排序；连续范围必须整段传给 toc_build）：");
          for (const range of display) {
            const span = range.from === range.to ? String(range.from) : `${range.from}-${range.to}`;
            lines.push(`- 第 ${span} 页（${range.count} 页，评分 ${range.score}）`);
          }
          const span = best.from === best.to ? String(best.from) : `${best.from}-${best.to}`;
          lines.push(`建议直接使用 pages="${span}"；只传其中一两页会漏掉目录的前后段。`);
        } else {
          lines.push("没有找到明确的目录页；可以直接指定页码（例如「目录在第 6 页」）。");
        }
        return lines.join("\n");
      }
      : generatedTocFormat && view?.engine
        ? async () => {
          const report = await scanEpubToc(view);
          if (!report) return "当前环境无法读取这本书的章节。";
          const embedded = view._engineTocItems?.() || [];
          if (!report.entries?.length) {
            return `已有大纲 ${embedded.length} 条；没有在正文前部找到可用的印刷目录页。`;
          }
          return [
            `${format.toUpperCase()} 已有大纲 ${embedded.length} 条；找到印刷目录页（第 ${report.sectionIndex + 1} 节）。`,
            `目录条目 ${report.entries.length} 条，正文定位 ${report.entries.filter((item) => item.cfi || item.href).length} 条，未匹配 ${report.skipped} 条。`,
            "本书不需要页码，生成时按标题匹配正文位置并写入 CFI。",
            "可以直接生成目录草稿，不需要询问目录页码。",
          ].join("\n");
        }
        : null,
    tocBuild: format === "pdf" && view?._pdfLazy
      ? async ({ pages: pagesArg = "", offset: offsetArg = null, mode = "merge" } = {}) => {
        const total = pdfPageCount(view);
        const pageText = (page) => String(view._pdfLazy.textFor?.(page) || "");
        // The text layer's item order can interleave two columns. Read the
        // positioned lines for the few TOC pages and put the left column before
        // the right column; the model (and the deterministic parser) then see
        // title/page pairs in printed order.
        const tocPageText = async (page) => {
          try {
            const data = await view._pdfLazy.linesFor?.(page);
            if (data?.lines?.length) return tocTextFromLines(data.lines, { pageWidth: data.width });
          } catch { /* fall back to the plain text layer */ }
          return pageText(page);
        };
        // Contract: the pages come from the reader (the model must ask first).
        // Never scan the document, never read body pages, never send a page the
        // reader did not name.
        const pages = parseTocPageRange(pagesArg, total);
        if (!pages.length) {
          return { preview: "请先告诉我目录页是哪几页（例如「目录页是第 6 页」）；页码偏移如果不知道可以留空，我来推断。" };
        }
        // A short request is easy to get from toc_scan's old "top four pages"
        // output. Check the whole book once and warn when that request misses
        // a larger contiguous TOC run, so the model can ask for the full range.
        let scanRange = null;
        if (pages.length <= 8) {
          const allPages = [];
          for (let page = 1; page <= total; page += 1) allPages.push({ page, text: pageText(page) });
          scanRange = bestTocPageRange(tocCandidates(allPages));
        }
        const partialRange = Boolean(scanRange && (
          pages[0] - scanRange.from > 1 || scanRange.to - pages[pages.length - 1] > 1
        ));
        let entries = [];
        let attachedImages = 0;
        const batchSize = 6;
        for (let start = 0; start < pages.length; start += batchSize) {
          const batch = pages.slice(start, start + batchSize);
          const candidatePages = await Promise.all(batch.map(async (page) => ({
            page,
            text: await tocPageText(page),
          })));
          // With a vision model, send the page images too: the printed page
          // beats a scrambled text layer for line order and the number columns.
          const images = {};
          if (options.canSeeImages === true) {
            for (const item of candidatePages) {
              try {
                const rendered = await view._pdfLazy.render?.(item.page, docOf(view.areaEl || view.contentEl));
                const src = String(rendered?.src || "");
                const data = src.split(",")[1] || "";
                if (data) images[item.page] = { data, mimeType: pdfRenderMime(rendered) };
              } catch { /* text-only extraction */ }
            }
          }
          attachedImages += Object.keys(images).length;
          const messages = buildTocExtractionMessages(candidatePages, { images });
          let batchEntries = [];
          if (messages.length) {
            try { batchEntries = parseTocExtractionReply(await aiComplete(messages, plugin, { vision: Object.keys(images).length > 0 })); } catch { batchEntries = []; }
          }
          if (!batchEntries.length) {
            for (const item of candidatePages) batchEntries.push(...parseTocText(item.text));
          }
          entries.push(...batchEntries);
        }
        if (!entries.length) return { preview: `第 ${pages.join("、")} 页没有解析出条目；可以换一页或确认目录范围。` };
        // The text layer of some scans loses its line order, which makes the
        // model fuse or drop unit rows (第十四单元 can disappear). The
        // deterministic parser keeps the printed number columns in order, and
        // the outline repair fixes the title rows afterwards, so whenever it
        // finds more distinct 第N单元 headings than the model did, it wins.
        const unitCount = (list) => new Set((Array.isArray(list) ? list : [])
          .map((item) => String(item?.title || "").match(/第[^\s单元]{1,6}单元/)?.[0])
          .filter(Boolean)).size;
        const pageOrderBreaks = (list) => {
          let previous = 0;
          let breaks = 0;
          for (const item of Array.isArray(list) ? list : []) {
            const page = Math.round(Number(item?.page)) || 0;
            if (!page) continue;
            if (previous && page < previous - 2) breaks += 1;
            previous = Math.max(previous, page);
          }
          return breaks;
        };
        const aiCount = entries.length;
        const aiBreaks = pageOrderBreaks(entries);
        const deterministic = (await Promise.all(pages.map((page) => tocPageText(page))))
          .flatMap((text) => parseTocText(text));
        entries = repairTocTitles(entries, deterministic);
        let fallbackNote = "";
        if (unitCount(deterministic) > unitCount(entries)
          || (deterministic.length >= 20 && aiCount < deterministic.length * 0.6)
          || (aiBreaks > 2 && deterministic.length >= aiCount * 0.8)) {
          entries = deterministic;
          if (aiCount > 0 && deterministic.length >= aiCount) {
            fallbackNote = aiBreaks > 2
              ? "提示：模型返回的条目前后页码有倒退（双栏顺序可能被打乱）；已用按栏排好的目录页文字重排。"
              : `提示：模型只提取了 ${aiCount} 条，目录页文字能解析出 ${deterministic.length} 条；已用文字层补齐。`;
          }
        }
        const outline = (view._pdfOutline || []).map((item) => ({ label: item.label, page: item.page, level: item.level || 1 }));
        const verdict = inferTocOffset(tocAnchors(outline, entries));
        // When titles do not line up (scrambled text layer), align the printed
        // answer pages with the outline's largest destinations instead: front
        // matter sits at the small pages, so pairing from the end skips it.
        const tailVerdict = (() => {
          if (verdict && verdict.agree >= 2) return null;
          const printed = entries.map((item) => Math.round(Number(item.page2))).filter((value) => value > 0).sort((a, b) => a - b);
          const outlinePages = outline.map((item) => Math.round(Number(item.page))).filter((value) => value > 0).sort((a, b) => a - b);
          const count = Math.min(printed.length, outlinePages.length);
          if (count < 2) return null;
          const pairs = [];
          for (let index = 0; index < count; index += 1) {
            pairs.push({ printed: printed[printed.length - 1 - index], pdf: outlinePages[outlinePages.length - 1 - index] });
          }
          return inferTocOffset(pairs);
        })();
        // No outline is common for scans. The printed page numbers in the body
        // footers are then the anchor: majority(pdfPage - printedPage).
        const footerVerdict = (() => {
          if (verdict && verdict.agree >= 2) return null;
          const bodyPages = [];
          const from = Math.max(...pages) + 1;
          for (let page = from; page <= total; page += 1) bodyPages.push({ page, text: pageText(page) });
          return inferTocOffsetFromFooters(bodyPages, { tocPages: pages });
        })();
        const inferred = verdict && verdict.agree >= 2 ? verdict : (tailVerdict || footerVerdict);
        const offsetSource = Number.isFinite(Number(offsetArg))
          ? "user"
          : (verdict && verdict.agree >= 2 ? "outline" : (tailVerdict ? "tail" : (footerVerdict ? "footer" : "")));
        const offset = Number.isFinite(Number(offsetArg)) ? Math.round(Number(offsetArg)) : (inferred ? inferred.offset : 0);
        const shifted = applyTocOffset(entries, offset);
        const report = validateTocEntries(shifted, { totalPages: total });
        const merged = mode === "replace"
          ? shifted.map((item) => ({ title: item.title, level: item.level, page: item.pdfPage, page2: item.pdfPage2, sources: ["toc"] }))
          : mergeTocEntries(outline, shifted);
        const kept = merged.filter((item) => item.sources.includes("outline") && !item.sources.includes("toc")).length;
        plugin._tocDraft = { merged, mode, offset, created: Date.now() };
        const sourceLabel = { outline: "大纲", tail: "末页对齐", footer: "正文页脚", user: "手动指定" }[offsetSource] || "";
        const lines = [
          `目录页：第 ${pages.join("、")} 页；提取 ${entries.length} 条；页码偏移 ${offset >= 0 ? "+" : ""}${offset}${sourceLabel ? `（来源：${sourceLabel}${inferred ? `，${inferred.agree}/${inferred.total} 一致` : ""}）` : ""}。`,
          `合并后 ${merged.length} 条，保留原有 ${kept} 条。`,
          ...(fallbackNote ? [fallbackNote] : []),
          attachedImages
            ? `图片：已附第 ${pages.join("、")} 页（${attachedImages} 张），按图片识别。`
            : "图片：未附（模型未通过图片检测或未启用），本次仅用目录页文字。",
          "前几条：",
          ...merged.slice(0, 3).map((item) => `- ${item.title} → 第 ${item.page || "?"} 页`),
        ];
        if (merged.length > 3) lines.push("最后几条：", ...merged.slice(-3).map((item) => `- ${item.title} → 第 ${item.page || "?"} 页`));
        if (!report.ok) lines.push(`注意：${report.problems.slice(0, 4).join("；")}`);
        if (partialRange && scanRange) {
          const span = scanRange.from === scanRange.to ? String(scanRange.from) : `${scanRange.from}-${scanRange.to}`;
          const requested = pages[0] === pages[pages.length - 1] ? String(pages[0]) : `${pages[0]}-${pages[pages.length - 1]}`;
          lines.push(`注意：扫描到的目录页范围更可能是第 ${span} 页，本次只处理第 ${requested} 页，目录可能缺少前后段；如需完整目录，请用 pages="${span}" 重试。`);
        }
        lines.push("确认生成吗？也可修正：目录页=…、偏移=…、改成替换/合并。");
        return { preview: lines.join("\n") };
      }
      : generatedTocFormat && view?.engine
        ? async ({ mode = "merge" } = {}) => {
          const report = view._epubTocScan || await scanEpubToc(view);
          if (!report?.entries?.length) {
            return { preview: "没有在书前部找到可用的印刷目录页；当前没有生成草稿。" };
          }
          const existing = view._engineTocItems?.() || [];
          const generated = report.entries.map((item) => ({
            label: item.title,
            level: item.level || 1,
            cfi: item.cfi || "",
            href: item.cfi ? "" : (item.href || ""),
            sectionId: item.sectionId == null ? "" : item.sectionId,
            anchorPath: Array.isArray(item.anchorPath) ? item.anchorPath : null,
            anchorText: item.anchorText || "",
            anchorId: item.anchorId || "",
          }));
          const merged = mode === "replace" ? generated : mergeEngineTocItems(existing, generated);
          view._epubTocDraft = { entries: merged, mode, created: Date.now() };
          const lines = [
            `印刷目录页：第 ${report.sectionIndex + 1} 节；提取 ${report.entries.length} 条；正文定位 ${generated.length} 条；未匹配 ${report.skipped} 条。`,
            `${mode === "replace" ? "替换" : "合并"}后 ${merged.length} 条。`,
            "使用 CFI 定位，不使用印刷页码。",
            "前几条：",
            ...merged.slice(0, 3).map((item) => `- ${item.label}`),
          ];
          if (merged.length > 3) lines.push("最后几条：", ...merged.slice(-3).map((item) => `- ${item.label}`));
          if (report.skipped) lines.push(`注意：有 ${report.skipped} 条目录没有找到对应的正文标题。`);
          lines.push("确认生成吗？可以改成替换模式；确认后应用目录。");
          return { preview: lines.join("\n") };
        }
        : null,
    tocApply: format === "pdf" && view?._pdfLazy
      ? ({ undo = false } = {}) => {
        const refresh = () => {
          view.tocItems = buildTocItems(view.bookHtml, view._pdfOutline || []);
          view.buildTocPanel?.();
          try { syncNavigationPanel(view, "toc"); } catch { /* panel may be closed */ }
        };
        const stat = view.file?.stat || {};
        const stamp = Number.isFinite(stat.mtime) || Number.isFinite(stat.size) ? `${stat.mtime || 0}:${stat.size || 0}` : "";
        if (undo) {
          if (!plugin._tocOriginalOutline) return { summary: "没有可撤销的生成目录。" };
          view._pdfOutline = plugin._tocOriginalOutline;
          plugin._tocOriginalOutline = null;
          plugin._tocDraft = null;
          void plugin.clearGeneratedToc?.(view.file.path);
          refresh();
          return { summary: "已撤销生成的目录，恢复原有大纲。" };
        }
        const draft = plugin._tocDraft;
        if (!draft?.merged?.length) return { summary: "还没有目录草稿：先生成目录并确认，再应用。" };
        if (!plugin._tocOriginalOutline) plugin._tocOriginalOutline = view._pdfOutline || [];
        // A dual row (试题/解答) becomes two navigation entries so both jump
        // targets exist; a single row keeps its plain title.
        const rows = [];
        for (const item of draft.merged) {
          const level = item.level || 1;
          if (item.page2 && item.page !== item.page2) {
            rows.push({ label: `${item.title}（${qiaomuReaderTranslate("toc-exercises")}）`, page: item.page || undefined, level });
            rows.push({ label: `${item.title}（${qiaomuReaderTranslate("toc-answers")}）`, page: item.page2, level });
          } else {
            rows.push({ label: item.title, page: item.page || undefined, level });
          }
        }
        // Page order wins after the tag split, so 试题/解答 rows interleave by
        // their real pages instead of both following their unit row.
        rows.sort((a, b) => (Number.isFinite(a.page) ? a.page : 1e9) - (Number.isFinite(b.page) ? b.page : 1e9));
        view._pdfOutline = rows;
        plugin._tocDraft = null;
        // Persist beside the other derived data (the PDF itself stays untouched).
        void plugin.saveGeneratedToc?.(view.file.path, { stamp, entries: draft.merged });
        refresh();
        return { summary: `已应用生成的目录：${view._pdfOutline.length} 条，目录面板已更新并保存到书目录（撤销可恢复原大纲）。` };
      }
      : generatedTocFormat && view?.engine
        ? ({ undo = false } = {}) => {
          const refresh = () => {
            view.buildTocPanel?.();
            try { syncNavigationPanel(view, "toc"); } catch { /* panel may be closed */ }
          };
          if (undo) {
            const original = view._tocOriginalItems || view._engineTocItems?.() || [];
            view.tocItems = original;
            view._tocOriginalItems = null;
            view._epubTocDraft = null;
            void plugin.clearGeneratedToc?.(view.file.path);
            refresh();
            return { summary: "已撤销生成的目录，恢复原有大纲。" };
          }
          const draft = view._epubTocDraft;
          if (!draft?.entries?.length) return { summary: "还没有目录草稿：先生成目录并确认，再应用。" };
          if (!view._tocOriginalItems) view._tocOriginalItems = view._engineTocItems?.() || [];
          view.tocItems = draft.entries.map((item) => ({
            label: String(item.label || item.title || ""),
            level: Math.max(1, Number(item.level) || 1),
            cfi: String(item.cfi || ""),
            href: String(item.href || ""),
            sectionId: item.sectionId == null ? "" : String(item.sectionId),
            anchorPath: Array.isArray(item.anchorPath) ? item.anchorPath.map(Number) : null,
            anchorText: String(item.anchorText || ""),
            anchorId: String(item.anchorId || ""),
          })).filter((item) => item.label);
          view._epubTocDraft = null;
          void plugin.saveGeneratedToc?.(view.file.path, {
            stamp: readerFileStamp(view.file),
            entries: view.tocItems.map((item) => ({
              title: item.label,
              level: item.level,
              cfi: item.cfi,
              href: item.href,
              sectionId: item.sectionId,
              anchorPath: item.anchorPath,
              anchorText: item.anchorText,
              anchorId: item.anchorId,
            })),
          });
          refresh();
          return { summary: `已应用生成的目录：${view.tocItems.length} 条，已保存到书目录（撤销可恢复原大纲）。` };
        }
        : null,
  };
}

// Tools are offered only when the reader turned them on and the endpoint was
// checked (or overridden) for tool calling. An inconclusive probe still tries:
// the loop falls back the moment the provider rejects the tools array.
async function prepareAiTools(chat) {
  const plugin = chat?.plugin;
  if (!plugin || plugin.settings.aiToolsEnabled === false) return null;
  const view = readerViewForChat(chat);
  const hasWebSearch = Boolean(plugin.webSearchAvailable?.());
  if (!view?.file && !hasWebSearch) return null;
  const cfg = aiConfig(plugin);
  const target = { id: cfg.id, base: cfg.base, model: cfg.model };
  let capability = effectiveCapability(plugin.settings, target, "tools");
  if (capability.state === "unknown" && capability.source === "none") {
    try { capability = { state: (await detectAiCapability(plugin, "tools")).state, source: "probe", at: Date.now() }; }
    catch { return null; }
  }
  if (capability.state === "no") return null;
  // Page images ride along only when the model was checked for images too.
  let imageCapability = effectiveCapability(plugin.settings, target, "image");
  if (imageCapability.state === "unknown" && imageCapability.source === "none") {
    try { imageCapability = { state: (await detectAiCapability(plugin, "image")).state, source: "probe", at: Date.now() }; }
    catch { imageCapability = { state: "unknown", source: "probe", at: Date.now() }; }
  }
  return createAiTools({ state: aiToolState(view || {}, plugin, { canSeeImages: imageCapability.state === "yes", chat }) });
}

// Whether any user turn carries an attachment; a text-only send then skips the
// async preparation entirely.
function aiTurnsHaveAttachments(turns) {
  return (turns || []).some((turn) => turn?.role === "user" && normalizeAiAttachments(turn.attachments).length > 0);
}

// The outbound history: previous turns re-read their stored image bytes so a
// follow-up question stays in context. An image turn also has to prove the
// model supports images first (detected or manually overridden); a model that
// does not gets no image request at all. `vision` tells the runtime whether the
// request may carry images.
async function prepareAiTurns(chat, turns) {
  const out = [];
  for (const turn of turns || []) {
    if (turn?.role !== "user" || !normalizeAiAttachments(turn.attachments).length) { out.push(turn); continue; }
    out.push({ ...turn, attachments: await hydrateAiAttachments(turn.attachments, (path) => readAiAttachmentBytes(chat.plugin, path)) });
  }
  const vision = out.some((turn) => turn?.attachments?.some((attachment) => attachment.kind === "image" && attachment.data))
    || out.some((turn) => turn?.role === "tool" && Array.isArray(turn.content)
      && turn.content.some((block) => block?.type === "image" && block.data));
  if (vision) {
    const plugin = chat.plugin;
    const cfg = aiConfig(plugin);
    const target = { id: cfg.id, base: cfg.base, model: cfg.model };
    let capability = effectiveCapability(plugin.settings, target, "image");
    if (capability.state === "unknown" && capability.source === "none") {
      try { capability = { state: (await detectAiCapability(plugin, "image")).state, source: "probe", at: Date.now() }; }
      catch (error) { if (!(error && error.qiaomuReaderReason)) throw error; }
    }
    if (capability.state === "no") {
      const error = new Error("the model does not support images");
      error.qiaomuReaderReason = "novision";
      throw error;
    }
  }
  return { turns: out, vision };
}

// A send that failed because the endpoint refused the image: remember that as
// the endpoint's real answer instead of retrying into the same wall.
async function noteAiImageFailure(chat) {
  const plugin = chat?.plugin;
  if (!plugin) return;
  const cfg = aiConfig(plugin);
  rememberCapability(plugin.settings, { id: cfg.id, base: cfg.base, model: cfg.model }, "image", "no");
  await plugin.saveAll();
  chat._renderAttachments?.();
}

async function readAiAttachmentBytes(plugin, path) {
  try {
    const file = plugin.app.vault.getAbstractFileByPath(path);
    if (!file) return "";
    return base64FromBytes(await plugin.app.vault.readBinary(file));
  } catch {
    return "";
  }
}

function aiAttachmentNotice(errors) {
  for (const error of errors || []) {
    const key = error.reason === "imagetooolarge" ? "image-is-too-large-keep-it-under-6-mb"
      : error.reason === "texttoolarge" ? "text-file-is-too-large-keep-it-under-200-kb"
        : error.reason === "unsupported" ? "only-images-and-small-text-files-can-be-attached"
          : "the-file-could-not-be-read";
    new Notice(qiaomuReaderTranslate(key), 6000);
  }
}

function aiAttachmentFile(entry) {
  const blob = blobFromBase64(entry.data, entry.mimeType || "");
  const ctor = typeof File === "function" ? File : null;
  if (!ctor) throw new Error("qiaomu-reader-file-unavailable");
  return new ctor([blob], entry.name || "image", { type: entry.mimeType || blob.type || "" });
}

async function attachAiFiles(chat, files, source = "pick") {
  const list = Array.from(files || []);
  if (!list.length) return;
  const room = MAX_AI_ATTACHMENTS - (chat.attachments?.length || 0);
  if (room <= 0) {
    new Notice(qiaomuReaderTranslate("at-most-4-attachments"), 6000);
    return;
  }
  const result = await intakeAiFiles(list.slice(0, room), { win: window, source });
  aiAttachmentNotice(result.errors);
  const saved = [];
  const bookPath = chat.bookFile?.path || "";
  for (const attachment of result.attachments) saved.push(await saveAiAttachment(chat.plugin, attachment, bookPath));
  chat.attachments = normalizeAiAttachments([...(chat.attachments || []), ...saved]);
  chat._renderAttachments?.();
}

async function pickAiAttachments(chat, kind = "image") {
  const bridge = typeof window !== "undefined" && window.qbrDesktop ? window.qbrDesktop.ai : null;
  if (bridge?.pickFiles) {
    let result = null;
    try { result = await bridge.pickFiles(kind); } catch { result = null; }
    if (!result) { new Notice(qiaomuReaderTranslate("the-file-could-not-be-read"), 6000); return; }
    const files = [];
    for (const entry of result.files || []) {
      if (!entry?.ok) { aiAttachmentNotice([{ reason: entry?.reason || "unreadable" }]); continue; }
      try { files.push(aiAttachmentFile(entry)); } catch { aiAttachmentNotice([{ reason: "unreadable" }]); }
    }
    if (files.length) await attachAiFiles(chat, files, "pick");
    return;
  }
  // Hosts without the desktop bridge (Obsidian, mobile): a hidden file input.
  const doc = docOf(chat.contentEl);
  const input = doc.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.accept = kind === "image"
    ? "image/png,image/jpeg,image/webp,image/gif"
    : ".txt,.md,.markdown,.csv,.json,.log,image/png,image/jpeg,image/webp,image/gif";
  input.addEventListener("change", () => { void attachAiFiles(chat, input.files, "pick"); });
  input.click();
}

async function removeAiAttachment(chat, id) {
  const attachment = (chat.attachments || []).find((item) => item.id === id);
  chat.attachments = (chat.attachments || []).filter((item) => item.id !== id);
  chat._renderAttachments?.();
  if (!attachment?.file) return;
  try {
    const file = chat.plugin.app.vault.getAbstractFileByPath(attachment.file);
    if (file) await chat.plugin.app.vault.delete(file);
  } catch { /* an orphan file is harmless */ }
}

function bindAiAttachmentIntake(chat, host, input) {
  const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes("Files");
  host.addEventListener("dragover", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    host.addClass("qiaomu-reader-ai-drop");
  });
  host.addEventListener("dragleave", () => host.removeClass("qiaomu-reader-ai-drop"));
  host.addEventListener("drop", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    host.removeClass("qiaomu-reader-ai-drop");
    void attachAiFiles(chat, event.dataTransfer?.files, "drop");
  });
  input?.addEventListener("paste", (event) => {
    const files = Array.from(event.clipboardData?.files || []).filter((file) => String(file.type || "").startsWith("image/"));
    if (!files.length) return;
    event.preventDefault();
    void attachAiFiles(chat, files, "paste");
  });
}

// --- Screenshots -----------------------------------------------------------
// A drag-box screenshot of the reading area. The desktop shell captures the
// composited frame (so spreads, scroll mode and iframes all work); hosts
// without that bridge fall back to cropping the rendered PDF page images.
function stampedName(prefix, now = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${prefix} ${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}.png`;
}

function screenshotName(now = new Date()) {
  return stampedName("截图", now);
}

// Book illustrations ride the same attachment pipeline as screenshots; the
// image's alt text names the file when the book provides one.
function illustrationName(img) {
  const alt = String(img?.getAttribute?.("alt") || "").trim().slice(0, 40);
  return stampedName(alt || qiaomuReaderTranslate("illustration"));
}

async function capturePdfRegion(view, region) {
  const flow = view?.pager?.flow;
  const doc = docOf(view?.areaEl || view?.contentEl);
  if (!flow || !doc) return null;
  const pages = [...flow.querySelectorAll(".qiaomu-reader-pdf-page-break[data-pdf-page-no]")];
  const entries = [];
  for (const page of pages) {
    const image = page.querySelector(".qiaomu-reader-pdf-page-img");
    const rect = (image || page).getBoundingClientRect();
    if (rect.bottom < region.y || rect.top > region.y + region.height
      || rect.right < region.x || rect.left > region.x + region.width) continue;
    let source = image;
    if (!source || !source.naturalWidth) {
      // A page that has not rasterised yet (or a text page): render it now.
      const pageNumber = Number(page.dataset.pdfPageNo) || 0;
      const rendered = pageNumber ? await view._pdfLazy?.render?.(pageNumber, doc).catch(() => null) : null;
      if (rendered?.src) {
        source = await new Promise((resolve) => {
          const img = doc.createElement("img");
          img.onload = () => resolve(img);
          img.onerror = () => resolve(null);
          img.src = rendered.src;
        });
      }
    }
    if (!source?.naturalWidth) continue;
    entries.push({
      rect: source.getBoundingClientRect(),
      imageWidth: source.naturalWidth,
      imageHeight: source.naturalHeight,
      node: source,
    });
  }
  const plan = planRegionStitch(region, entries);
  if (!plan) return null;
  const canvas = doc.createElement("canvas");
  canvas.width = plan.width;
  canvas.height = plan.height;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (const item of plan.items) {
    ctx.drawImage(item.page.node, item.source.x, item.source.y, item.source.width, item.source.height,
      item.target.x, item.target.y, item.target.width, item.target.height);
  }
  const data = String(canvas.toDataURL("image/png")).split(",")[1] || "";
  canvas.width = 0;
  canvas.height = 0;
  if (!data) return null;
  return { data, mimeType: "image/png", bytes: Math.ceil((data.length * 3) / 4), width: plan.width, height: plan.height, source: "shot" };
}

function readerViewForChat(chat) {
  return chat?.readerView?.areaEl?.isConnected ? chat.readerView : chat?.plugin?._openReaderModal || null;
}

// The current page (PDF) or the visible reading area (other formats).
function currentPageRegion(view) {
  if (!view?.areaEl) return null;
  if (typeof view.aiPageRegion === "function") {
    const region = view.aiPageRegion();
    if (region) return region;
  }
  if (readerIsPdf(view)) {
    const page = view.pager?.currentPdfPageElement?.();
    if (page) return visibleRegion(page, view.areaEl);
  }
  return visibleRegion(view.areaEl, view.areaEl);
}

// A scanned PDF (no usable text layer) can only be discussed through images;
// its page rides along with the next turn unless the reader attached something.
function aiNeedsPageImage(chat) {
  const view = readerViewForChat(chat);
  if (!view || !readerIsPdf(view)) return false;
  if (String(view.pdfDocumentContext?.text || "").trim()) return false;
  return !(chat.attachments || []).length;
}

// Draw a box over the reading area (or grab the current page) and attach the
// captured region. The capability gate from the attachment path decides whether
// images may go out at all, so the entry point can stay available.
async function captureAiScreenshot(chat, options = {}) {
  const view = readerViewForChat(chat);
  if (!view?.areaEl) {
    new Notice(qiaomuReaderTranslate("open-a-book-first"), 6000);
    return false;
  }
  let rect = null;
  if (options.page) {
    rect = currentPageRegion(view);
    if (!rect) {
      new Notice(qiaomuReaderTranslate("screenshot-failed-try-again"), 6000);
      return false;
    }
  } else {
    const overlay = openShotOverlay({ host: view.areaEl, translate: qiaomuReaderTranslate });
    rect = await overlay.promise;
    if (!rect) return false;
  }
  const bridge = typeof window !== "undefined" && window.qbrDesktop ? window.qbrDesktop.ai : null;
  let entry = null;
  if (bridge?.captureRegion) {
    const result = await bridge.captureRegion(rect);
    if (!result?.ok) {
      new Notice(qiaomuReaderTranslate("screenshot-failed-try-again"), 6000);
      return false;
    }
    entry = {
      data: result.data,
      mimeType: result.mimeType || "image/png",
      bytes: Number(result.bytes) || Math.ceil((String(result.data || "").length * 3) / 4),
      width: Number(result.width) || 0,
      height: Number(result.height) || 0,
      source: "shot",
    };
  } else {
    entry = await capturePdfRegion(view, rect);
    if (!entry) {
      new Notice(qiaomuReaderTranslate(readerIsPdf(view) ? "screenshot-failed-try-again" : "screenshots-in-this-format-need-the-desktop-app"), 8000);
      return false;
    }
  }
  entry.name = screenshotName();
  await attachAiFiles(chat, [aiAttachmentFile(entry)], "shot");
  return (chat.attachments || []).length > 0;
}

// ── Book images in the AI chat ──────────────────────────────────────────────
// Clicking an illustration opens the zoomable viewer; its "附加到 AI" action
// pulls the image bytes and hands them to the chat, opening the sidebar when
// it is not on screen yet.
async function ensureAiChat(view) {
  const app = view?.app;
  if (!app) return null;
  const find = () => app.workspace.getLeavesOfType(AI_CHAT_VIEW_TYPE)[0]?.view || null;
  const existing = find();
  if (existing) return existing;
  try { await view.plugin?.openAiChat?.(readerAiPanelContext(view)); } catch { /* the poll below reports it */ }
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const chat = find();
    if (chat) return chat;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  return null;
}

// The image is already decoded in the page: draw it to a canvas instead of
// fetching its URL (CSP connect-src does not cover data:/blob:). A data: URL
// decodes directly as the fallback.
async function imageBlobFromElement(img) {
  const doc = img?.ownerDocument;
  const width = img?.naturalWidth || 0;
  const height = img?.naturalHeight || 0;
  if (doc && width && height) {
    try {
      const canvas = doc.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d")?.drawImage(img, 0, 0, width, height);
      const blob = await new Promise((resolve) => {
        if (typeof canvas.toBlob === "function") canvas.toBlob(resolve, "image/png");
        else resolve(null);
      });
      if (blob) return blob;
    } catch (error) {
      console.warn("UV Reader: could not read the image pixels", error);
    }
  }
  const src = img?.currentSrc || img?.src || "";
  if (src.startsWith("data:")) {
    const comma = src.indexOf(",");
    const meta = src.slice(5, comma);
    const payload = src.slice(comma + 1);
    const mime = meta.split(";")[0] || "image/png";
    const bytes = /;base64/i.test(meta)
      ? Uint8Array.from(atob(payload), (ch) => ch.charCodeAt(0))
      : new TextEncoder().encode(decodeURIComponent(payload));
    return new Blob([bytes], { type: mime });
  }
  return await (await fetch(src)).blob();
}

async function attachImageToAi(view, img) {
  const src = img?.currentSrc || img?.src || "";
  if (!src) return false;
  try {
    const blob = await imageBlobFromElement(img);
    const ctor = typeof File === "function" ? File : null;
    if (!ctor) throw new Error("qiaomu-reader-file-unavailable");
    const file = new ctor([blob], illustrationName(img), { type: blob.type || "image/png" });
    const chat = await ensureAiChat(view);
    if (!chat) {
      new Notice(qiaomuReaderTranslate("could-not-open-the-ai-reading-sidebar"), 6000);
      return false;
    }
    await attachAiFiles(chat, [file], "figure");
    return true;
  } catch (error) {
    console.error("UV Reader: could not attach the book image", error);
    new Notice(qiaomuReaderTranslate("could-not-attach-the-image"), 6000);
    return false;
  }
}

// Detect whether the configured model accepts image parts or a tools array.
// The probe runs once per provider/base/model and the result is remembered, so
// the reader never claims a capability the endpoint did not prove.
async function detectAiCapability(plugin, kind) {
  const cfg = aiConfig(plugin);
  const target = { id: cfg.id, base: cfg.base, model: cfg.model };
  const probeImage = kind === "image"
    ? makeProbeImage(typeof window !== "undefined" ? window : globalThis)
    : null;
  if (kind === "image" && !probeImage) throw new Error("the probe image could not be created");
  const expected = kind === "image" ? probeImage.digits : "7";
  const result = await aiProbe(kind, plugin, { image: probeImage?.image || null, expected });
  const state = kind === "image" ? interpretImageProbe(result, expected) : interpretToolsProbe(result);
  rememberCapability(plugin.settings, target, kind, state);
  await plugin.saveAll();
  return { state, result };
}

// The selection chip translates non-Han text with the configured AI service.
// The target language is the one chosen for the translate action.
function translateSelectionTarget(settings) {
  const choice = TRANSLATION_LANGUAGE_CHOICES.find(([value]) => value === (settings.translateTo || "zh-CN"))
    || TRANSLATION_LANGUAGE_CHOICES[0];
  return qiaomuReaderTranslate(choice[1]);
}
async function translateSelection(view, text) {
  const state = aiSetupState(view.plugin);
  if (!state.enabled) {
    const error = new Error("AI is not configured");
    error.qiaomuReaderReason = state.reason || "notconfigured";
    // Signals the chip to offer the AI conversation instead of a retry.
    error.qiaomuReaderSetup = true;
    throw error;
  }
  return aiTranslate(text, view.plugin, { target: translateSelectionTarget(view.plugin.settings) });
}
// Mobile uses the same attached-source composer as the desktop sidebar. The
// source is context for the next turn, not a permanent banner above the chat.
const AiExplainModal = createAiExplainModal({
  Component,
  Menu,
  Modal,
  Notice,
  aiExplain,
  aiExplainStep,
  aiLogFollowsTail,
  aiNeedsPageImage,
  aiTurnsHaveAttachments,
  bindAiAttachmentIntake,
  bindAiSlashPrompts,
  bindReaderAiComposer,
  bookNoteLinkFor,
  captureAiScreenshot,
  copyToClipboard,
  createAiChatLog,
  createAiStreamingMarkdownRenderer,
  createNoteFromAiAnswer,
  jumpToAiQuote,
  newAiSessionKey,
  normalizeAiTurnContext,
  noteAiImageFailure,
  openAiAttachMenu,
  pickAiAttachments,
  prepareAiTools,
  prepareAiTurns,
  qiaomuReaderTranslate,
  readerAiPosition,
  readerHud,
  removeAiAttachment,
  renderAiAttachmentList,
  renderAiComposerPrompts,
  renderAiContextQuote,
  renderAiToolStep,
  renderAiWorkshopPreview,
  renderAiUserTurn,
  renderMobileAiHeader,
  stripAiAttachmentData: stripAttachmentData,
});
async function aiTestConnection(plugin) {
  const cfg = aiConfig(plugin);
  const started = Date.now();
  const answer = await aiExplain(
    "这是一条连接测试，不包含任何书籍内容。",
    plugin,
    [{ role: "user", content: "请只回答：连接成功" }],
    "",
    { connectionTest: true },
  );
  return {
    model: cfg.model || cfg.provider && cfg.provider.label || "AI",
    latency: Date.now() - started,
    answer,
  };
}
// Capture a specific open Markdown leaf before the popup takes focus. Never
// infer a destination from whichever tab happens to be active after translation.
function currentTranslationNote(plugin, target = null) {
  const leaf = target?.leaf || plugin._lastNoteLeaf;
  const file = target?.file || leaf?.view?.file;
  if (!(leaf?.view instanceof MarkdownView) || !(file instanceof TFile)
    || file.extension !== "md" || leaf.view.file !== file
    || !plugin.app.workspace.getLeavesOfType("markdown").includes(leaf)
    || plugin.app.vault.getAbstractFileByPath(file.path) !== file) return null;
  return { leaf, file };
}
function dailyNoteProvider(app) {
  // Obsidian exposes no public Daily Notes API. Keep this optional adapter
  // guarded; the core plugin creates its own note with its format and template.
  const daily = app.internalPlugins?.plugins?.["daily-notes"];
  return daily?.enabled && typeof daily.instance?.getDailyNote === "function" ? daily.instance : null;
}
function translationNoteBlock(plugin, bookFile, source, translation) {
  const original = source.text.trim().replace(/\r?\n/g, "\n> ");
  const attribution = plugin.app.fileManager.generateMarkdownLink(bookFile, "");
  return `> ${original}\n\n${translation.trim()}\n\n— ${attribution}`;
}
function saveTranslationNote(modal, destination, translation) {
  const { plugin, app } = modal;
  // Serialize target creation and appends, including two independent popups.
  const operation = async () => {
    const previous = destination === "new" ? modal.savedTargets.get(destination) : null;
    if (previous && app.vault.getAbstractFileByPath(previous.path) === previous) return previous;
    const block = translationNoteBlock(plugin, modal.bookFile, modal.source, translation);
    let file;
    if (destination === "current") {
      const target = modal.noteTarget && currentTranslationNote(plugin, modal.noteTarget);
      if (!target) throw new Error("The selected note is no longer open");
      const editor = target.leaf.view.editor;
      if (editor) {
        const text = editor.getValue();
        if (!text.includes(block)) editor.replaceRange(`${text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n"}${block}\n`, editor.offsetToPos(text.length));
        return target.file;
      }
      file = target.file;
    } else if (destination === "daily") {
      const daily = dailyNoteProvider(app);
      if (!daily) throw new Error("Enable Daily Notes first");
      file = await daily.getDailyNote();
    } else if (destination === "book") {
      file = resolveBookNote(app, bookNoteLinkFor(plugin, modal.bookFile));
      if (!file) {
        const folder = bookNotesFolderPath(app) || notesFolderPath(app) || "";
        const base = sanitizeNoteTitle(modal.bookFile.basename);
        let name = base, suffix = 2;
        while (app.vault.getAbstractFileByPath(qiaomuReaderPath(`${folder}/${name}.md`))) name = `${base} ${suffix++}`;
        file = await plugin.createBookNote(modal.bookFile, name, folder);
      }
    } else if (destination === "new") {
      const folderChoice = plugin.settings.notesNextToBook ? modal.bookFile.parent?.path || null : null;
      const filename = firstFreeNoteName(app, sanitizeNoteTitle(suggestNoteTitle(modal.text)), folderChoice);
      const folder = await resolveNotesFolder(app, folderChoice);
      return createTemplatedNote(app, modal.bookFile, folder, filename, folderChoice, block);
    } else throw new Error("Unknown translation destination");
    if (!(file instanceof TFile) || file.extension !== "md" || isUnsafeReadingNote(app, file)) throw new Error("No writable note target");
    const open = app.workspace.getLeavesOfType("markdown").find(leaf => leaf.view.file === file && leaf.view.editor);
    if (open) {
      const editor = open.view.editor, text = editor.getValue();
      if (!text.includes(block)) editor.replaceRange(`\n\n${block}\n`, editor.offsetToPos(text.length));
    } else await app.vault.process(file, text => text.includes(block) ? text : `${text.trimEnd()}\n\n${block}\n`);
    return file;
  };
  const pending = (plugin._translationSaveChain || Promise.resolve()).catch(() => {}).then(operation);
  plugin._translationSaveChain = pending;
  return pending;
}

// The book does not lay out instantly; the veil (qiaomu-reader-booting) hides the half-ready page












function qiaomuReaderSelectionRect(range, areaEl) {
  let rects = [];
  try {
    rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
  } catch { /* optional step; a failure here must not interrupt reading */ }
  if (!rects.length) return range.getBoundingClientRect();
  const box = areaEl ? areaEl.getBoundingClientRect() : null;
  if (box) {
    const seen = rects.filter((r) => r.right > box.left + 1 && r.left < box.right - 1);
    if (seen.length) rects = seen;
  }
  const left = Math.min(...rects.map((r) => r.left));
  const right = Math.max(...rects.map((r) => r.right));
  const top = Math.min(...rects.map((r) => r.top));
  const bottom = Math.max(...rects.map((r) => r.bottom));
  return { left, right, top, bottom, width: right - left, height: bottom - top, x: left, y: top };
}
function qiaomuReaderRefreshHlPanel(view) {
  const fn = view.buildHlPanel || view._buildHlPanel;
  if (typeof fn === "function") fn.call(view);
}



// Block-anchored selection pipeline shared by the paged view and the modal.
// gatherSelectionParts walks the flow blocks touched by the range and, for each
// block holding usable text, records the slice plus the occurrence index and
// 32-char context needed to re-locate it later.
function gatherSelectionParts(range, blocks, firstIndex) {
  const out = [];
  for (let i = firstIndex; i < blocks.length; i++) {
    const el = blocks[i];
    const startsHere = i === firstIndex;
    const endsHere = el.contains(range.endContainer);
    if (!startsHere && !range.intersectsNode(el)) break;
    const full = el.textContent;
    const from = startsHere ? offsetInBlock(el, range.startContainer, range.startOffset) : 0;
    const to = endsHere ? offsetInBlock(el, range.endContainer, range.endOffset) : full.length;
    if (to > from) {
      const seg = full.slice(from, to);
      if (seg.trim()) {
        out.push({
          block: i,
          occ: countOccurrencesBefore(full, seg, from),
          text: seg,
          pre: full.slice(Math.max(0, from - 32), from),
          post: full.slice(to, to + 32),
        });
      }
    }
    if (endsHere) break;
  }
  return out;
}

// Resolves the active selection against the paginated flow; null means the
// popup must be dropped for this round.
function flowSelectionParts(view) {
  const sel = selOf(view.areaEl);
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const flow = view.pager.flow;
  if (!flow || !flow.contains(range.startContainer)) return null;
  let node = range.startContainer;
  if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
  const block = node ? node.closest(READER_BLOCK_SELECTOR) : null;
  if (!block || !flow.contains(block)) return null;
  const blocks = [...flow.querySelectorAll(READER_BLOCK_SELECTOR)];
  const at = blocks.indexOf(block);
  if (at < 0) return null;
  const parts = gatherSelectionParts(range, blocks, at);
  return parts.length ? { range, parts } : null;
}

// Stores the pending selection (first part spread in for back-compat, full
// slice list plus the joined text) and raises the popup over the range.
function raiseSelectionPopup(view, parts, range) {
  view._pendingSel = { ...parts[0], parts, text: parts.map((p) => p.text).join(" ") };
  view._editHlId = parts.length === 1 ? selectionHud.matchingSelectionHighlight(view, parts[0])?.id || null : null;
  qiaomuReaderPaintSelection(view, range);
  view._showHlPopup(qiaomuReaderSelectionRect(range, view.areaEl));
  syncOpenAiSelectionContext(view, range);
}

// All entry points share the same record, selection and menu actions. Keep the
// source document alive only while selecting; engine chapters are disposable.





function openEngineHighlightPopup(view, hit) {
  if (view._selectionDragging || view._selectionMenuOpen || !hit?.id || !hit.range) return;
  const doc = hit.range.startContainer.ownerDocument;
  if (doc.getSelection()?.toString().trim()) return;
  view._hideHlPopup();
  view._editHlId = hit.id;
  view._selectionDoc = doc;
  view._showHlPopup(selectionHud.engineSelectionRect(doc, hit.range));
}

// Dismissal for the pinned-reading card. Clicks inside a book section never
// reach the main document, so the section listener calls this directly.
function hidePinPopup(view) {
  pinPopup.hide(view);
}

// Clicking a pinned reading reopens its card: full pinyin, the short
// definition and the one action that removes the pin.
function openEnginePinPopup(view, hit) {
  if (view._selectionDragging || view._selectionMenuOpen || !hit?.id || !hit.range || !view.file) return;
  const doc = hit.range.startContainer.ownerDocument;
  view._hideHlPopup();
  // Pins stored before the glossary table grew (or before a variant mapping
  // existed) may have no definition; look it up again when the card opens.
  const gloss = hit.gloss || lookupSelection(hit.text || "")?.gloss || "";
  pinPopup.show(view, { ...hit, gloss }, selectionHud.engineSelectionRect(doc, hit.range), (pin) => {
    view.plugin.removePin(view.file.path, pin.id);
    void view.engine?.removePin(pin.id);
  });
  if (!gloss) {
    void lookupWordGloss(hit.text || "").then((found) => {
      if (found) pinPopup.updateGloss(view, found);
    }).catch(() => {});
  }
}

// Clicking a pinned reading in the block flow (fixed-layout pages) reopens its
// card; the pin is anchored by block and offset here, not by a CFI.
function openFlowPinPopup(view, id) {
  const pin = view.file ? view.plugin.getPins(view.file.path).find((item) => item.id === id) : null;
  const span = view.pager?.flow?.querySelector(`[data-py-pin="${id}"]`);
  if (!pin || !span) return;
  view._hideHlPopup();
  pinPopup.show(view, pin, span.getBoundingClientRect(), (removed) => {
    view.plugin.removePin(view.file.path, removed.id);
    view._renderFlowPins?.();
  });
}













// Single skeleton for the highlights panel in both the paged view and the
// modal. The owner supplies the mutating callbacks, so late-bound state
// (file, plugin, app) is still read at event time exactly as before; delAria
// is optional because the modal historically ships without it.
// Where a highlight sits: the PDF page, the chapter of a reflowable book, or
// the chapter a CFI resolves to. Used as the [第 N 页] prefix of every entry.
function highlightWhere(owner, hl) {
  if (typeof hl?.block === "number") {
    if (owner.file?.extension === "pdf" && owner.pager?.flow) {
      const page = pageForBlock(owner.pager.flow, hl.block);
      if (page) return qiaomuReaderTranslate("page-0", page);
    }
    return chapterForBlock(owner.tocItems || [], hl.block);
  }
  if (hl?.cfi && typeof owner.engine?.labelForCfi === "function") {
    return owner.engine.labelForCfi(hl.cfi);
  }
  return "";
}

function renderHighlightPanel(p, owner, opts) {
  p.empty();
  const list = owner.file ? owner.plugin.getHighlights(owner.file.path) : [];
  // Same header as the contents panel and the AI companion: title on the left,
  // ordinary buttons on the right.
  const head = p.createDiv("qbr-panel-head");
  head.createDiv({ cls: "qbr-panel-title", text: qiaomuReaderTranslate("highlights") });
  const actions = head.createDiv("qbr-panel-actions");
  if (list.length) {
    const exp = actions.createEl("button", { attr: { type: "button", "aria-label": qiaomuReaderTranslate("export-to-notes-0", list.length) } });
    svgIcon(exp, "download");
    exp.addEventListener("click", (e) => owner.exportHighlights(e));
  }
  const close = actions.createEl("button", { attr: { type: "button", "aria-label": qiaomuReaderTranslate("close") } });
  svgIcon(close, "x");
  close.addEventListener("click", () => {
    owner.hlDockPanel?.close();
    owner._syncToolButtons?.();
  });
  if (!list.length) {
    p.createDiv("qbr-panel-empty").setText(qiaomuReaderTranslate("no-highlights-yet-select-text-and-pick-a-color"));
    return;
  }
  const wrap = p.createDiv("qiaomu-reader-toc-list qiaomu-reader-hl-list");
  for (const hl of list) {
    const item = wrap.createDiv("qiaomu-reader-hl-item");
    const dot = item.createDiv("qiaomu-reader-hl-dot");
    dot.style.background = hlColorCss(hl.color);
    const body = item.createDiv("qiaomu-reader-hl-body");
    const txt = body.createDiv("qiaomu-reader-hl-text");
    const where = highlightWhere(owner, hl);
    if (where) txt.createSpan({ cls: "qiaomu-reader-hl-where", text: `[${where}]` });
    txt.createSpan({ text: hl.text.length > 160 ? hl.text.slice(0, 160) + "…" : hl.text });
    if (hl.comment) body.createDiv("qiaomu-reader-hl-comment").setText(hl.comment);
    const showMenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!owner.file) return;
      const menu = new Menu();
      menu.addItem((it) => {
        it.setTitle(qiaomuReaderTranslate("create-note")).setIcon("file-plus");
        it.onClick(() => createNoteFromSelection(owner.app, owner.plugin, hl.text, owner.file, { extra: hlCommentMd(hl), color: hl.color, hl }));
      });
      menu.addItem((it) => {
        it.setTitle(qiaomuReaderTranslate("as-text-into-the-book-note")).setIcon("text-quote");
        it.onClick(() => sendQuoteToBookNote(owner, hl));
      });
      menu.showAtMouseEvent(e);
    };
    const more = item.createDiv("qiaomu-reader-hl-more");
    svgIcon(more, "more");
    more.setAttribute("aria-label", qiaomuReaderTranslate("more"));
    more.addEventListener("click", showMenu);
    const del = item.createDiv("qiaomu-reader-hl-del");
    svgIcon(del, "trash");
    if (opts.delAria) del.setAttribute("aria-label", opts.delAria);
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!owner.file) return;
      owner.plugin.removeHighlight(owner.file.path, hl.id);
      owner._unwrapHighlight(hl.id);
      opts.rebuild();
    });
    item.addEventListener("click", () => owner.goToHighlight(hl.id));
    item.addEventListener("contextmenu", showMenu);
  }
}
function markFoundIn(view, query) {
  clearFoundIn(view);
  const flow = view.pager && view.pager.flow;
  const q = searchableQuery(query);
  if (!flow || !q) return;
  if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight === "undefined") return;
  view._foundQuery = q;
  const ranges = [];
  const CAP = 2e3;
  try {
    for (const hit of searchBookBlocks(readerSearchTexts(flow), q, CAP)) {
      const block = view.pager.blockEl(hit.block);
      const start = textPoint(block, hit.offset), end = textPoint(block, hit.offset + hit.hit.length);
      if (!start || !end) continue;
      const r = docOf(flow).createRange();
      r.setStart(start.node, start.offset);
      r.setEnd(end.node, end.offset);
      ranges.push(r);
    }
    if (ranges.length) CSS.highlights.set("qiaomu-reader-found", new Highlight(...ranges));
    window.clearTimeout(view._foundTimer);
    view._foundTimer = window.setTimeout(() => { if (view.panelOpen !== "find") clearFoundIn(view); }, FOUND_PAINT_MS);
  } catch { /* optional step; a failure here must not interrupt reading */ }
}
function clearFoundIn(view) {
  window.clearTimeout(view._foundTimer);
  view._foundQuery = "";
  try {
    if (typeof CSS !== "undefined" && CSS.highlights) CSS.highlights.delete("qiaomu-reader-found");
  } catch { /* optional step; a failure here must not interrupt reading */ }
}
function prepareNavigationPanel(panel, title) {
  panel.empty();
  panel.addClass("qiaomu-reader-navigation-panel");
  panel.createDiv("qiaomu-reader-pan-title").setText(title);
}
// Typing in the find field searches after a short pause; while an IME
// composition is in progress the countdown is suspended and the finished
// phrase is searched in one go.
function bindComposingSearch(input, ime, search) {
  let handle = 0;
  input.addEventListener("compositionstart", () => { ime.active = true; window.clearTimeout(handle); });
  input.addEventListener("compositionend", () => { ime.active = false; search(); });
  input.addEventListener("input", () => {
    window.clearTimeout(handle);
    if (ime.active) return;
    handle = window.setTimeout(search, 180);
  });
  return () => window.clearTimeout(handle);
}
const buildFindPanelFor = createBuildFindPanelFor({
  Notice,
  bindComposingSearch,
  chapterForBlock,
  clearFoundIn,
  markFoundIn,
  pageForBlock,
  pdfSearchPages,
  prepareNavigationPanel,
  qiaomuReaderTranslate,
  readerIsPdf,
  readerSearchTexts,
  rememberReaderJump,
});
function buildTocPanelFor(view, panel, { close, jump: openItem }) {
  prepareNavigationPanel(panel, qiaomuReaderTranslate("contents"));
  panel.onkeydown = (event) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); view.tocBtn?.focus(); }
  };
  const marks = panel.createDiv("qiaomu-reader-find-controls");
  marks.createEl("button", { text: qiaomuReaderTranslate("bookmark-this-location") }).addEventListener("click", () => { close(); addLocationMark(view); });
  marks.createEl("button", { text: qiaomuReaderTranslate("location-bookmarks") }).addEventListener("click", () => { close(); showLocationMarks(view); });
  marks.createEl("button", { text: qiaomuReaderTranslate("close") }).addEventListener("click", () => { close(); view.tocBtn?.focus(); });
  const entries = view.tocItems || [];
  if (!entries.length) {
    panel.createDiv("qiaomu-reader-toc-empty").setText(qiaomuReaderTranslate("no-contents-and-no-headings-were-found-in-this-book"));
    return null;
  }
  let filterText = "";
  if (entries.length > 12) {
    // Its own classes: the find panel's search box uses the same styling but
    // must stay distinguishable from this table-of-contents filter.
    const box = panel.createDiv("qiaomu-reader-toc-filter");
    const input = box.createEl("input", { type: "text", cls: "qiaomu-reader-toc-filter-input" });
    input.placeholder = qiaomuReaderTranslate("filter-by-title");
    input.addEventListener("input", () => {
      filterText = input.value.trim().toLowerCase();
      redraw();
    });
  }
  const list = panel.createDiv("qiaomu-reader-toc-list");
  const redraw = () => {
    list.empty();
    const activeSpread = view.pager ? view.pager.spread : 0;
    // 引擎书(EPUB)没有 spread:用引擎给的**当前节 id** 对齐目录条目,高亮当前章
    // (目录条目带 href,section 的 id 就是 href 去掉片段那部分)。
    const activeSection = view.engine ? (view._engineSectionId || "") : "";
    let activeNode = null;
    let visible = 0;
    for (const entry of entries) {
      if (filterText && !entry.label.toLowerCase().includes(filterText)) continue;
      visible++;
      const node = list.createDiv("qiaomu-reader-toc-item");
      const row = node.createDiv("qiaomu-reader-toc-row");
      row.createSpan({ cls: "qiaomu-reader-toc-label", text: entry.label });
      const spread = !view.engine && view.pager && view.pager.spreadForBlock ? view.pager.spreadForBlock(entry.block) : null;
      const meta = [];
      if (entry.page) meta.push(qiaomuReaderTranslate("p-0", entry.page));
      if (typeof spread === "number") meta.push(qiaomuReaderTranslate("spr-0", spread + 1));
      if (meta.length) row.createSpan({ cls: "qiaomu-reader-toc-where", text: meta.join(" \xB7 ") });
      if (entry.level) node.style.paddingLeft = `${8 + entry.level * 12}px`;
      if (typeof spread === "number" && spread === activeSpread) node.addClass("active");
      if (activeSection && !activeNode && String(entry.href || "").split("#")[0] === activeSection) {
        node.addClass("active");
        activeNode = node;
      }
      node.addEventListener("click", () => {
        close();
        openItem(entry);
      });
    }
    if (!visible) list.createDiv("qiaomu-reader-toc-empty").setText(qiaomuReaderTranslate("nothing-found"));
    // 当前章滚出可视区时把它带回来(block:"nearest" 只在需要时滚,不会打断读者翻目录)。
    if (activeNode) {
      try { activeNode.scrollIntoView({ block: "nearest" }); } catch { /* 老引擎没有这个参数 */ }
    }
  };
  redraw();
  return redraw;
}
function enrichHighlights(view, list) {
  const flow = view && view.pager ? view.pager.flow : null;
  const toc = view && view.tocItems || [];
  const blocks = flow ? flow.querySelectorAll(READER_BLOCK_SELECTOR) : [];
  const isPdf = view?.file?.extension === "pdf";
  return (list || []).map((hl) => {
    if (typeof hl.block !== "number") return hl;
    const anchor = resolveHighlightAnchor(blocks, hl, isPdf);
    const block = anchor ? anchor.index : hl.block;
    return {
      ...hl,
      block,
      chapter: hl.chapter || chapterForBlock(toc, block),
      page: hl.page || pageForBlock(flow, block)
    };
  });
}
function currentBookPage(view) {
  try {
    const pager = view && view.pager;
    const flow = pager ? pager.flow : null;
    if (!flow) return null;
    const pdfPage = pager.currentPdfPageNumber?.();
    if (Number.isFinite(pdfPage)) return pdfPage;
    const block = pager.currentBlockIndex();
    if (typeof block !== "number" || block < 0) return null;
    return pageForBlock(flow, block);
  } catch {
    return null;
  }
}
function resolveHighlightAnchor(blocks, hl, searchAll = false) {
  const preferred = typeof hl?.block === "number" ? blocks[hl.block] : null;
  if (preferred) {
    const loc = locateHl(preferred.textContent || "", hl);
    if (loc) return { block: preferred, index: hl.block, loc };
  }
  if (!searchAll || !hl?.text) return null;
  for (let index = 0; index < blocks.length; index++) {
    if (index === hl.block) continue;
    const block = blocks[index];
    const loc = locateHl(block.textContent || "", hl);
    if (loc) return { block, index, loc };
  }
  return null;
}
function sendQuoteToBookNote(view, hl) {
  if (!hl || !hl.text) return;
  const [full] = enrichHighlights(view, [hl]);
  exportHighlightsToBookNote(view.app, view.plugin, view.file, [full]);
}
const FIGURE_LAZY_SELECTOR = "img.qiaomu-reader-pdf-lazy";
const FIGURE_SURFACE_SELECTOR = ".qiaomu-reader-pdf-page-surface";
const FIGURE_RENDERING_CLASS = "qiaomu-reader-pdf-rendering";
const FIGURE_ERROR_CLASS = "qiaomu-reader-pdf-render-error";
const FIGURE_HEAVY_CLASS = "qiaomu-reader-pdf-heavy";
const FIGURE_ERROR_ATTR = "data-pdf-error";
const FIGURE_LOADED_ATTR = "data-loaded";
const FIGURE_TOO_HEAVY_SIGNAL = "qiaomu-reader-render-too-heavy";
const FIGURE_LOAD_SPAN = 2;
const FIGURE_DROP_SPAN = 6;
const FIGURE_HOTSPOT_LAYER = "qiaomu-reader-pdf-figure-layer";
const FIGURE_HOTSPOT_CLASS = "qiaomu-reader-pdf-figure-hotspot";
const FIGURE_ORIGINAL_LAYER = "qiaomu-reader-pdf-figure-originals";
const FIGURE_ORIGINAL_IMG = "qiaomu-reader-pdf-figure-original";
let figureClipSeq = 0;

function figureSpreadGap(img, flowRect, columnWidth, spread, vertical, viewport = null) {
  const rect = img.getBoundingClientRect();
  if (vertical && viewport && viewport.height > 0) {
    // 滚动模式:直接用「距当前视口的像素距离 ÷ 当前视口高度」——两端用同一个单位,
    // 不会因为布局时的视口高度与现在不一致(侧栏开合、窗口变化)而累积误差:那样
    // 读得越远误差越大,后面的页会被判成「太远,不用画」而永远空白(实测 60 页后
    // 开始、100 页后整段空白)。
    return Math.abs(rect.top - viewport.top) / viewport.height;
  }
  const offset = vertical ? rect.top - flowRect.top : rect.left - flowRect.left;
  return Math.abs(Math.floor(offset / columnWidth + 0.01) - spread);
}

function figurePageNumber(img) {
  return parseInt(img.dataset.pdfPage);
}

function pdfRenderMime(rendered) {
  const declared = String(rendered?.mimeType || "");
  if (declared.startsWith("image/")) return declared;
  const src = String(rendered?.src || "");
  if (src.startsWith("data:image/png")) return "image/png";
  if (src.startsWith("data:image/webp")) return "image/webp";
  return "image/jpeg";
}

// The page box measured after the reader's CSS zoom transform. getBoundingClientRect
// is used instead of style.width because zoom is applied to the page surface.
function figureRenderTarget(img) {
  const rect = img.getBoundingClientRect?.() || {};
  const cssWidth = rect.width || parseFloat(img.style.width) || parseFloat(img.getAttribute("width")) || 0;
  const cssHeight = rect.height || parseFloat(img.style.height) || parseFloat(img.getAttribute("height")) || 0;
  const devicePixelRatio = Number(img.ownerDocument?.defaultView?.devicePixelRatio) || 1;
  return { cssWidth, cssHeight, devicePixelRatio };
}

// A page that is already painted still needs a new bitmap when the reader
// zooms in (or moves to a HiDPI screen) past the resolution the canvas has.
// Pages originally painted as JPEG before their text pass finished also get
// repainted once as lossless PNG.
function figureNeedsHiRes(img, lazy) {
  if (img.getAttribute(FIGURE_LOADED_ATTR) !== "1") return false;
  // The renderer already hit its pixel budget (or a timeout fallback): asking
  // again would re-render the same page after every sweep.
  if (img.getAttribute("data-pdf-raster-limited") === "1") return false;
  const pageNumber = figurePageNumber(img);
  const text = String(lazy?.textFor?.(pageNumber) || "").trim();
  if (text && img.getAttribute("data-pdf-raster-format") !== "png") return true;
  const target = figureRenderTarget(img);
  return pdfRasterNeedsUpgrade({
    pixelWidth: img.naturalWidth,
    pixelHeight: img.naturalHeight,
    cssWidth: target.cssWidth,
    cssHeight: target.cssHeight,
    devicePixelRatio: target.devicePixelRatio,
    quality: PDF_RASTER_QUALITY,
  });
}

function figureSweepReady(view, lazy) {
  return Boolean(lazy && !lazy._destroyed && !view._closed && view.pager?.flow
    && docOf(view.pager.flow).visibilityState !== "hidden");
}

// ── figure hotspots ────────────────────────────────────────────────────────
// The sidecar lists illustration/table boxes in normalised page coordinates.
// Hotspots are percentage-positioned on the page surface, so zoom and rerenders
// need no geometry updates. The preview crops the existing page bitmap instead
// of asking the engine for another copy of the image.
function figurePagesFor(reader) {
  if (!reader) return new Map();
  if (reader._pdfFigurePages && reader._pdfFigurePages.source === reader._pdfFigures) {
    return reader._pdfFigurePages.map;
  }
  const map = new Map();
  for (const figure of reader._pdfFigures?.figures || []) {
    const page = Number(figure?.page) || 0;
    if (!page) continue;
    if (!map.has(page)) map.set(page, []);
    map.get(page).push(figure);
  }
  reader._pdfFigurePages = { source: reader._pdfFigures, map };
  return map;
}

function clearPdfFigureLayers(surface) {
  surface?.querySelector(`.${FIGURE_HOTSPOT_LAYER}`)?.remove();
  surface?.querySelector(`.${FIGURE_ORIGINAL_LAYER}`)?.remove();
}

// The theme filter changes the page raster, including pictures. Paste the
// original page bitmap back over the figure boxes with a multi-rect clip path:
// one extra <img> per page, no image re-encoding, and illustrations keep their
// real colours in night/warm themes.
function renderPdfFigureOriginals(img, figures) {
  const surface = img?.closest?.(FIGURE_SURFACE_SELECTOR);
  const src = img?.currentSrc || img?.src || "";
  if (!surface || !src || !figures?.length) return;
  const doc = img.ownerDocument;
  const ns = "http://www.w3.org/2000/svg";
  const layer = doc.createElement("div");
  layer.className = FIGURE_ORIGINAL_LAYER;
  const svg = doc.createElementNS(ns, "svg");
  svg.setAttribute("width", "0");
  svg.setAttribute("height", "0");
  svg.setAttribute("aria-hidden", "true");
  const defs = doc.createElementNS(ns, "defs");
  const clip = doc.createElementNS(ns, "clipPath");
  const id = `qbr-figure-clip-${++figureClipSeq}`;
  clip.setAttribute("id", id);
  clip.setAttribute("clipPathUnits", "objectBoundingBox");
  for (const figure of figures) {
    const [x0, y0, x1, y1] = figure.bbox;
    const rect = doc.createElementNS(ns, "rect");
    rect.setAttribute("x", String(x0));
    rect.setAttribute("y", String(y0));
    rect.setAttribute("width", String(x1 - x0));
    rect.setAttribute("height", String(y1 - y0));
    clip.appendChild(rect);
  }
  defs.appendChild(clip);
  svg.appendChild(defs);
  const copy = doc.createElement("img");
  copy.className = FIGURE_ORIGINAL_IMG;
  copy.alt = "";
  copy.setAttribute("draggable", "false");
  copy.setAttribute("aria-hidden", "true");
  copy.src = src;
  copy.style.clipPath = `url(#${id})`;
  copy.style.webkitClipPath = `url(#${id})`;
  layer.appendChild(svg);
  layer.appendChild(copy);
  surface.appendChild(layer);
}

function pdfFigureRasterCrop(img, figure) {
  const rect = pdfFigureCropRect(figure?.bbox, img?.naturalWidth, img?.naturalHeight, { padding: 3 });
  if (!rect) return "";
  try {
    const doc = img.ownerDocument;
    const canvas = doc.createElement("canvas");
    canvas.width = rect.width;
    canvas.height = rect.height;
    const context = canvas.getContext("2d");
    if (!context) return "";
    context.drawImage(img, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
    // Line art and tables stay crisp as PNG; a full-page photograph is much
    // smaller as JPEG and is only ever shown in the lightbox.
    return rect.width * rect.height > 1_200_000
      ? canvas.toDataURL("image/jpeg", 0.92)
      : canvas.toDataURL("image/png");
  } catch (error) {
    console.warn("UV Reader: could not crop the PDF figure", error);
    return "";
  }
}

async function pdfFigurePreviewSrc(reader, img, figure) {
  const pageNumber = figurePageNumber(img);
  const surface = img.closest(FIGURE_SURFACE_SELECTOR);
  const width = Math.max(1200, Math.round((surface?.clientWidth || 0) * 2));
  try {
    const rendered = await reader?._pdfLazy?.figureImage?.(pageNumber, figure?.bbox, {
      width,
      doc: img.ownerDocument,
    });
    if (rendered) return rendered;
  } catch (error) {
    console.warn("UV Reader: could not render the PDF figure at high resolution", error);
  }
  // Fallback: crop the bitmap already on screen. The preview still opens if the
  // page cannot be re-rendered.
  return pdfFigureRasterCrop(img, figure);
}

// Normal PDFs have no figure sidecar. Ask PDF.js for the image XObject boxes
// and paste the unfiltered page raster back over them, so photos and charts do
// not turn grayscale under the theme filter.
async function renderPdfDetectedImageOriginals(reader, img, pageNumber) {
  const lazy = reader?._pdfLazy;
  if (!lazy?.imageBoxesFor || reader?._pdfFigures) return;
  if (reader.contentEl?.hasClass?.("qiaomu-reader-pdf-scanned")) return;
  const surface = img?.closest?.(FIGURE_SURFACE_SELECTOR);
  if (!surface) return;
  try {
    const boxes = await lazy.imageBoxesFor(pageNumber);
    if (!boxes?.length) return;
    if (reader._pdfLazy !== lazy || img.getAttribute(FIGURE_LOADED_ATTR) !== "1" || !img.hasAttribute("src")) return;
    if (surface.querySelector(`.${FIGURE_ORIGINAL_LAYER}`)) return;
    renderPdfFigureOriginals(img, boxes);
  } catch (error) {
    console.warn("UV Reader: could not restore PDF image colours", error);
  }
}

async function attachPdfFigureToAi(reader, src, name) {  try {
    const doc = docOf(reader?.contentEl || reader?.areaEl);
    const img = doc.createElement("img");
    img.setAttribute("alt", name);
    img.src = src;
    if (typeof img.decode === "function") await img.decode().catch(() => {});
    return await attachImageToAi(reader, img);
  } catch (error) {
    console.error("UV Reader: could not attach the PDF figure", error);
    new Notice(qiaomuReaderTranslate("could-not-attach-the-image"), 6000);
    return false;
  }
}

async function openPdfFigurePreview(reader, img, figure) {
  const src = await pdfFigurePreviewSrc(reader, img, figure);
  if (!src) return;
  const doc = docOf(img);
  const name = String(figure?.name || "").trim() || qiaomuReaderTranslate("illustration");
  openImageLightbox(src, reader.app, img, {
    doc,
    name,
    onSave: () => saveImageToFile(src, { name, doc }),
    onAttach: () => attachPdfFigureToAi(reader, src, name),
  });
}

function renderPdfFigureHotspots(reader, img, pageNumber) {
  const surface = img?.closest?.(FIGURE_SURFACE_SELECTOR);
  if (!surface) return;
  clearPdfFigureLayers(surface);
  const figures = figurePagesFor(reader).get(Number(pageNumber) || 0);
  if (!figures?.length) return;
  // Tables stay with the page theme (mostly paper + text); only illustrations
  // get their original colours pasted back. A white table would otherwise be a
  // glaring block on a night page.
  renderPdfFigureOriginals(img, figures.filter((figure) => figure.type !== "table"));
  const doc = img.ownerDocument;
  const layer = doc.createElement("div");
  layer.className = FIGURE_HOTSPOT_LAYER;
  for (const figure of figures) {
    const [x0, y0, x1, y1] = figure.bbox;
    const button = doc.createElement("button");
    button.type = "button";
    button.className = FIGURE_HOTSPOT_CLASS;
    button.style.left = `${x0 * 100}%`;
    button.style.top = `${y0 * 100}%`;
    button.style.width = `${(x1 - x0) * 100}%`;
    button.style.height = `${(y1 - y0) * 100}%`;
    const name = String(figure.name || "").trim() || qiaomuReaderTranslate("illustration");
    button.setAttribute("aria-label", name);
    // Pan/selection gestures start on pointerdown; a figure is a button, not
    // part of the page's text drag.
    button.addEventListener("pointerdown", (event) => event.stopPropagation());
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (button.classList.contains("qiaomu-reader-pdf-figure-busy")) return;
      button.classList.add("qiaomu-reader-pdf-figure-busy");
      void openPdfFigurePreview(reader, img, figure)
        .finally(() => button.classList.remove("qiaomu-reader-pdf-figure-busy"));
    });
    layer.appendChild(button);
  }
  surface.appendChild(layer);
}

function markFigureUnavailable(img, surface, error) {
  const pageNumber = figurePageNumber(img) || 0;
  const tooHeavy = String(error && error.message) === FIGURE_TOO_HEAVY_SIGNAL;
  const message = tooHeavy
    ? qiaomuReaderTranslate("this-page-is-too-heavy-to-draw")
    : qiaomuReaderTranslate("could-not-display-page-0", pageNumber);
  if (typeof clearPdfFigureLayers === "function") clearPdfFigureLayers(surface);
  img.setAttribute(FIGURE_LOADED_ATTR, "skip");
  img.addClass(FIGURE_HEAVY_CLASS);
  img.alt = message;
  if (surface) {
    surface.addClass(FIGURE_ERROR_CLASS);
    surface.setAttribute(FIGURE_ERROR_ATTR, message);
  }
  console.error(`UV Reader: could not render PDF page ${pageNumber}`, error);
}

async function drawFigure(img, lazy, current = () => true, reader = null) {
  const surface = img.closest(FIGURE_SURFACE_SELECTOR);
  const pageNumber = figurePageNumber(img);
  const target = figureRenderTarget(img);
  // Re-rendering a painted page for a new zoom keeps its positioned PDF.js
  // text layer: rebuilding it would drop the selection, form focus and any
  // highlight wrappers that live inside it.
  const keepLayer = img.getAttribute(FIGURE_LOADED_ATTR) === "1"
    && Boolean(surface?.querySelector('.qiaomu-reader-pdf-text-layer[data-pdf-layer="pdfjs"]'));
  if (surface) surface.addClass(FIGURE_RENDERING_CLASS);
  try {
    const rendered = await lazy.render(pageNumber, img.ownerDocument, {
      cssWidth: target.cssWidth,
      cssHeight: target.cssHeight,
      devicePixelRatio: target.devicePixelRatio,
      withTextLayer: !keepLayer,
      withThumbnail: true,
    });
    if (!current()) return;
    img.src = rendered.src;
    img._qbrThumb = rendered.thumb || img._qbrThumb || "";
    img.setAttribute("data-pdf-raster-width", String(rendered.pixelWidth || ""));
    img.setAttribute("data-pdf-raster-limited", rendered.limited ? "1" : "0");
    img.setAttribute("data-pdf-raster-format", pdfRenderMime(rendered) === "image/png" ? "png" : "jpeg");
    const oldLayer = surface?.querySelector(".qiaomu-reader-pdf-text-layer");
    if (rendered.textLayer) {
      if (oldLayer) oldLayer.replaceWith(rendered.textLayer);
      else surface?.appendChild(rendered.textLayer);
    }
    // Form and signature layers survive a bitmap swap; remounting on every
    // zoom or repaint would throw away the field the reader is typing in.
    if (!surface?.querySelector(".qiaomu-reader-pdf-form-layer, .qiaomu-reader-pdf-signature-layer")) {
      reader?._pdfForm?.mountPage?.(surface, pageNumber);
    }
    if (typeof img.decode === "function") await img.decode().catch(() => {});
    img.setAttribute(FIGURE_LOADED_ATTR, "1");
    if (typeof renderPdfFigureHotspots === "function") renderPdfFigureHotspots(reader, img, pageNumber);
    if (typeof renderPdfDetectedImageOriginals === "function") void renderPdfDetectedImageOriginals(reader, img, pageNumber);
  } catch (e) {
    if (current()) markFigureUnavailable(img, surface, e);
  } finally {
    if (surface) surface.removeClass(FIGURE_RENDERING_CLASS);
  }
}

async function sweepReaderFigures(reader, lazy) {
  const { pager } = reader;
  const flow = pager.flow;
  const columnWidth = pager.sw || 1;
  const spread = pager.spread;
  const vertical = pager.scrollMode;
  const flowRect = flow.getBoundingClientRect();
  // 滚动模式的距离以「当前视口」为准(见 figureSpreadGap 的说明)。
  const viewport = vertical && pager.clip
    ? { top: pager.clip.getBoundingClientRect().top, height: pager.clip.clientHeight || 0 }
    : null;
  const gapOf = (img) => figureSpreadGap(img, flowRect, columnWidth, spread, vertical, viewport);
  // Scrolling gets a wider preload window; a fast wheel/trackpad gesture can
  // cross a page before a single full-resolution raster is ready. The pending
  // sweep is restarted at the new position instead of finishing a stale range.
  const loadSpan = vertical ? 4 : FIGURE_LOAD_SPAN;
  const dropSpan = vertical ? 8 : FIGURE_DROP_SPAN;
  const startScrollTop = vertical && pager.clip ? pager.clip.scrollTop : 0;
  const scrollLimit = vertical
    ? Math.max(480, (viewport?.height || pager.clip?.clientHeight || 600) * 2)
    : 0;
  // A large jump (TOC, page number, history) makes the pages this sweep was
  // preloading irrelevant. Stop after the current paint so the pending sweep
  // can draw the page the reader is actually looking at. One-spread turns do
  // not abort: their preloads still cover the new spread.
  const current = () => !reader._closed && reader._pdfLazy === lazy && !lazy._destroyed && reader.pager === pager
    && (vertical
      ? Math.abs((pager.clip?.scrollTop || 0) - startScrollTop) <= scrollLimit
      : Math.abs(pager.spread - spread) <= FIGURE_LOAD_SPAN);
  // 最近的页优先画:跳章/跳页后先出读者眼前的页,而不是从 DOM 第一页慢慢排到那里。
  const candidates = [...flow.querySelectorAll(FIGURE_LAZY_SELECTOR)]
    .map((img) => ({ img, gap: gapOf(img) }))
    .sort((a, b) => a.gap - b.gap);
  // The first candidate belongs to the visible spread. Keep its snapshot gap:
  // while the first pages paint, the flow can momentarily measure every page at
  // the same offset, which previously made the loop believe all pages were
  // visible and rasterised the whole document before the reader could repaint.
  const currentGap = candidates[0]?.gap ?? 0;
  let yieldedCurrent = false;
  for (const { img, gap } of candidates) {
    if (!current()) return;
    if (!yieldedCurrent && gap > currentGap + 0.001) {
      yieldedCurrent = true;
      // Let the browser present the current spread before preloading its
      // neighbours. Without this yield a long sweep can leave the reading view
      // blank even though the visible page image is already in the DOM.
      await new Promise((resolve) => {
        const win = docOf(img)?.defaultView;
        if (win?.requestAnimationFrame) win.requestAnimationFrame(() => win.setTimeout(resolve, 0));
        else setTimeout(resolve, 0);
      });
    }
    const loadState = img.getAttribute(FIGURE_LOADED_ATTR);
    const hiRes = gap <= loadSpan && figureNeedsHiRes(img, lazy);
    if (gap <= loadSpan && (hiRes || (loadState !== "1" && loadState !== "skip"))) {
      await drawFigure(img, lazy, current, reader);
    } else if (gap > dropSpan && loadState === "1") {
      const thumb = img._qbrThumb || "";
      if (thumb) {
        if (img.getAttribute("src") !== thumb) img.src = thumb;
      } else if (img.hasAttribute("src")) {
        img.removeAttribute("src");
      }
      img.removeAttribute("data-pdf-raster-width");
      img.removeAttribute("data-pdf-raster-limited");
      img.removeAttribute("data-pdf-raster-format");
      const surface = img.closest(FIGURE_SURFACE_SELECTOR);
      if (typeof clearPdfFigureLayers === "function") clearPdfFigureLayers(surface);
      const layer = surface?.querySelector(".qiaomu-reader-pdf-text-layer");
      if (layer) {
        layer.textContent = lazy.textFor(figurePageNumber(img));
        layer.removeAttribute("data-pdf-layer");
        layer.className = "qiaomu-reader-pdf-text-layer qiaomu-reader-pdf-text-placeholder";
        layer.setAttribute("data-pdf-selectable", "false");
      }
      img.setAttribute(FIGURE_LOADED_ATTR, thumb ? "thumb" : "0");
    } else if (gap > loadSpan && loadState !== "1") {
      // 这一页不会被画(超出绘制窗口),但**文字**要补进占位层:查找、跨页选择、
      // 以及 DOM 级断言读的都是文字层,而占位几乎没有成本。否则页面越远越"没文字"。
      const layer = img.closest(FIGURE_SURFACE_SELECTOR)?.querySelector(".qiaomu-reader-pdf-text-layer");
      if (layer && !String(layer.textContent || "").trim()) {
        const text = String(lazy.textFor?.(figurePageNumber(img)) || "").trim();
        if (text) {
          layer.textContent = text;
          layer.className = "qiaomu-reader-pdf-text-layer qiaomu-reader-pdf-text-placeholder";
          layer.setAttribute("data-pdf-selectable", "false");
        }
      }
    }
  }
}

// 只补文字、不画页面:文字到达的那一刻调用一次即可(DOM 级的查找/跨页选择都能读到),
// 不必等扫页经过那一页。返回补过的页数。
function backfillPdfTextLayers(reader) {
  const lazy = reader?._pdfLazy;
  const flow = reader?.pager?.flow;
  if (!lazy?.textFor || !flow) return 0;
  let touched = 0;
  for (const img of flow.querySelectorAll(FIGURE_LAZY_SELECTOR)) {
    const pageNumber = figurePageNumber(img);
    if (!pageNumber) continue;
    const surface = img.closest(FIGURE_SURFACE_SELECTOR);
    const layer = surface?.querySelector(".qiaomu-reader-pdf-text-layer");
    if (!layer || String(layer.textContent || "").trim()) continue;
    const text = String(lazy.textFor(pageNumber) || "").trim();
    if (!text) continue;
    layer.textContent = text;
    layer.className = "qiaomu-reader-pdf-text-layer qiaomu-reader-pdf-text-placeholder";
    layer.setAttribute("data-pdf-selectable", "false");
    touched += 1;
  }
  return touched;
}

// A page's text layer can arrive after the first paint (OCR on a scanned
// page). Clearing the loaded mark makes the sweep repaint that page so the new
// text is selectable immediately instead of on the next scroll.
function refreshReaderPdfTextLayer(reader, pageNumber) {
  const flow = reader?.pager?.flow;
  if (!flow) return false;
  const text = String(reader?._pdfLazy?.textFor?.(pageNumber) || "").trim();
  let touched = false;
  for (const img of flow.querySelectorAll(FIGURE_LAZY_SELECTOR)) {
    if (figurePageNumber(img) !== pageNumber) continue;
    const surface = img.closest(FIGURE_SURFACE_SELECTOR);
    // Scanned pages ship without a text layer element at all, so it is created
    // here; the repaint below replaces it with the positioned pdf.js layer when
    // that one renders.
    let layer = surface?.querySelector(".qiaomu-reader-pdf-text-layer");
    if (surface && text && !layer) {
      layer = surface.createDiv("qiaomu-reader-pdf-text-layer");
    }
    if (layer && text && !String(layer.textContent || "").trim()) {
      layer.textContent = text;
      layer.className = "qiaomu-reader-pdf-text-layer";
      layer.setAttribute("data-pdf-selectable", "true");
    }
    img.setAttribute(FIGURE_LOADED_ATTR, "0");
    touched = true;
  }
  return touched;
}

async function renderVisibleFigures(reader) {
  const { _pdfLazy: lazy } = reader;
  if (!figureSweepReady(reader, lazy)) return;
  if (reader._figBusy) { reader._figPending = reader._figBusy; return; }
  Object.assign(reader, { _figBusy: true });
  try {
    await sweepReaderFigures(reader, lazy);
  } finally {
    const rerun = reader._figPending;
    reader._figBusy = reader._figPending = false;
    reader._renderFlowHighlights?.();
    if (reader._foundQuery) markFoundIn(reader, reader._foundQuery);
    if (rerun) renderVisibleFigures(reader);
  }
}
function offsetInBlock(block, container, offset) {
  try {
    const r = docOf(block).createRange();
    r.setStart(block, 0);
    r.setEnd(container, offset);
    return r.toString().length;
  } catch {
    return 0;
  }
}
function nthIndexOf(text, sub, occ) {
  let idx = -1;
  for (let i = 0; i <= occ; i++) {
    idx = text.indexOf(sub, idx + 1);
    if (idx < 0) return -1;
  }
  return idx;
}
function countOccurrencesBefore(text, sub, limit) {
  if (!sub) return 0;
  let n = 0, idx = -1;
  while ((idx = text.indexOf(sub, idx + 1)) >= 0 && idx < limit) n++;
  return n;
}
function _hlNormMap(s) {
  s = s || "";
  let norm = "";
  const map = [];
  let prevSpace = false;
  for (let i = 0; i < s.length; i++) {
    let c = s[i];
    if (c === "\xA0" || c === " " || /\s/.test(c)) {
      if (prevSpace) continue;
      norm += " ";
      map.push(i);
      prevSpace = true;
      continue;
    }
    prevSpace = false;
    if (c === "‘" || c === "’" || c === "‚" || c === "‛") c = "'";
    else if (c === "“" || c === "”" || c === "„" || c === "‟") c = '"';
    else if (c === "–" || c === "—" || c === "−") c = "-";
    norm += c;
    map.push(i);
  }
  return { norm, map };
}
// True when the text just before/at idx continues with the highlight's
// stored prefix and is followed by its stored suffix, as far as they exist.
function hlAffixesMatchAt(blockText, idx, hl) {
  const len = hl.text.length;
  if (hl.pre) {
    const from = Math.max(0, idx - hl.pre.length);
    if (!blockText.slice(from, idx).endsWith(hl.pre)) return false;
  }
  if (hl.post) {
    const to = idx + len + hl.post.length;
    if (!blockText.slice(idx + len, to).startsWith(hl.post)) return false;
  }
  return true;
}

// Scans every occurrence of the exact text and keeps the one whose
// surroundings match the recorded context. Returns null when no affix
// context is stored or none of the occurrences fits it.
function findHlAnchoredOccurrence(blockText, hl) {
  if (hl.pre == null && hl.post == null) return null;
  for (let from = 0, idx; (idx = blockText.indexOf(hl.text, from)) >= 0; from = idx + 1) {
    if (hlAffixesMatchAt(blockText, idx, hl)) return { start: idx, len: hl.text.length };
  }
  return null;
}

// Last resort: repeat the search on whitespace/quote/dash-normalized copies
// of the block and the highlight, mapping the hit back to raw offsets.
function findHlNormalizedOccurrence(blockText, hl) {
  const blockMap = _hlNormMap(blockText);
  const normBlock = blockMap.norm;
  const normIndex = blockMap.map;
  const normText = _hlNormMap(hl.text).norm.trim();
  if (!normText) return null;
  const normPre = hl.pre ? _hlNormMap(hl.pre).norm.trim() : "";
  let at = -1;
  if (normPre) {
    const anchor = normBlock.indexOf(normPre);
    if (anchor >= 0) at = normBlock.indexOf(normText, Math.max(0, anchor + normPre.length - 1));
  }
  if (at < 0) at = normBlock.indexOf(normText);
  if (at < 0 || at >= normIndex.length) return null;
  const last = Math.min(at + normText.length - 1, normIndex.length - 1);
  const rawStart = normIndex[at];
  const rawEnd = normIndex[last] + 1;
  return rawEnd > rawStart ? { start: rawStart, len: rawEnd - rawStart } : null;
}

function locateHl(blockText, hl) {
  if (!hl?.text) return null;
  const occurrence = typeof hl.occ === "number" ? hl.occ : 0;
  const direct = nthIndexOf(blockText, hl.text, occurrence);
  if (direct >= 0) return { start: direct, len: hl.text.length };
  return findHlAnchoredOccurrence(blockText, hl) || findHlNormalizedOccurrence(blockText, hl);
}
function unwrapAllHighlights(flow) {
  if (!flow) return;
  flow.querySelectorAll("[data-hl-id]").forEach((span) => {
    const parent = span.parentNode;
    if (!parent) return;
    while (span.firstChild) parent.insertBefore(span.firstChild, span);
    parent.removeChild(span);
    parent.normalize();
  });
}
// Pinned readings inside the block flow used by fixed-layout PDFs. Highlights
// and pins use different markers so each list can be repainted on its own.
function unwrapAllPins(flow) {
  if (!flow) return;
  flow.querySelectorAll("[data-py-pin]").forEach((span) => {
    const parent = span.parentNode;
    if (!parent) return;
    while (span.firstChild) parent.insertBefore(span.firstChild, span);
    parent.removeChild(span);
    parent.normalize();
  });
}
// Collects the text nodes covered by [start, end), each trimmed to the part
// that overlaps the range. Collection finishes before any DOM mutation so
// the offsets stay valid while walking.
function hlSplitTargets(owner, block, start, end) {
  const slices = [];
  const walker = owner.createTreeWalker(block, NodeFilter.SHOW_TEXT, null);
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const size = node.textContent.length;
    const nodeEnd = offset + size;
    if (nodeEnd > start && offset < end) {
      slices.push({ node, s: Math.max(0, start - offset), e: Math.min(size, end - offset) });
    }
    offset = nodeEnd;
  }
  return slices;
}

// Isolates node[from, to) with splitText and wraps exactly that part in a
// highlight or pinned-reading span.
function wrapHlSlice(owner, node, from, to, spec) {
  let n = node;
  if (to < n.textContent.length) n.splitText(to);
  if (from > 0) n = n.splitText(from);
  const span = owner.createElement("span");
  if (spec.pin) {
    span.className = "qiaomu-reader-flow-pin";
    span.dataset.pyPin = spec.id;
    span.dataset.py = spec.pinyin || "";
    span.setAttribute("role", "button");
    span.setAttribute("tabindex", "0");
    span.setAttribute("aria-label", `${spec.pinyin || ""} ${spec.text || ""}`.trim());
  } else {
    span.className = "qiaomu-reader-hl";
    span.style.background = spec.color;
    span.dataset.hlId = spec.id;
  }
  const parent = n.parentNode;
  parent.insertBefore(span, n);
  span.appendChild(n);
}

function wrapBlockRange(block, start, end, hl) {
  if (start >= end) return;
  const owner = docOf(block);
  for (const t of hlSplitTargets(owner, block, start, end)) {
    wrapHlSlice(owner, t.node, t.s, t.e, hl);
  }
}
const buildBookSettings = createBuildBookSettings({
  Notice,
  BookNotePicker,
  TemplatePicker,
  allBookTags: libraryData.allBookTags,
  bookNoteFiles,
  bookNotesFolderPath,
  bookTagsOf: libraryData.bookTagsOf,
  notesFolderPath,
  parseBookTags: libraryData.parseBookTags,
  qiaomuReaderTranslate,
  writeBookProperty,
});
const CreateFolderModal = createCreateFolderModal({
  Modal,
  Notice,
  Setting,
  TFolder,
  qiaomuReaderPath,
  qiaomuReaderTranslate,
  readerHud,
});
const SignaturePickerModal = createSignaturePickerModal({
  Modal,
  qiaomuReaderTranslate,
});
const ReadSettingsModal = createReadSettingsModal({
  Modal,
  Setting,
  FONTS,
  aiConfig,
  aiSetupMessage,
  aiSetupState,
  bindSettingsTabKeys,
  buildCustomFontInput,
  buildPageButtonsSetting,
  buildReaderExtraSettings,
  createPdfZoomSettings,
  ensureSelectedReaderFont,
  openPluginAiSettings,
  panelSection,
  persistCurrentReaderPosition,
  qiaomuReaderDeviceKey,
  qiaomuReaderFontLabel,
  qiaomuReaderReaderFonts,
  qiaomuReaderTheme,
  qiaomuReaderTranslate,
  readerHud,
  readerIsPdf,
  readerThemeLabel,
  selectedReaderTheme,
  setReaderTheme,
});


const NoteTitleModal = createNoteTitleModal({
  Modal,
  FolderSuggest,
  allVaultTags,
  bookNoteLinkFor,
  notesFolderPath,
  parseNoteTags,
  qiaomuReaderPath,
  qiaomuReaderTranslate,
  readerHud,
  sanitizeNoteTitle,
  suggestNoteTitle,
});
// Templater's cursor placeholder marks the spot where the excerpt is inserted;
// any remaining markers (multi-cursor form included) are stripped afterwards.
const ConfirmModal = createConfirmModal({
  Modal,
  qiaomuReaderTranslate,
});

const AiChatHistoryModal = createAiChatHistoryModal({
  Modal,
  setIcon,
  ConfirmModal,
  ReaderNameModal,
  normalizeAiChatHistory,
  qiaomuReaderLocale,
  qiaomuReaderTranslate,
});
const ReadingProjectsModal = createReadingProjectsModal({
  Modal,
  Notice,
  ConfirmModal,
  ReaderNameModal,
  qiaomuReaderTranslate,
});
const TagEditorModal = createTagEditor({
  Modal,
  parseBookTags: libraryData.parseBookTags,
  allBookTags: libraryData.allBookTags,
  bookTagsOf: libraryData.bookTagsOf,
  qiaomuReaderTranslate,
});
const GoToPageModal = createGoToPageModal({
  Modal,
  qiaomuReaderTranslate,
  readerHud,
});
// One group per chapter, preserving first-appearance order of chapters.
const HighlightExportModal = createHighlightExportModal({
  Modal,
  exportHighlightsSeparate,
  exportHighlightsToBookNote,
  qiaomuReaderTranslate,
  splitExportedHighlights,
});
const InfoModal = createInfoModal({
  Modal,
  qiaomuReaderTranslate,
});
// Store keys so reopening the guide uses the current interface language.
const ONBOARD_SLIDES = [
  { icon: "library", title: "welcome-library-title", body: "welcome-library-body" },
  { icon: "sliders-horizontal", title: "welcome-reading-title", body: "welcome-reading-body" },
  { icon: "highlighter", title: "welcome-highlight-title", body: "welcome-highlight-body" },
  { icon: "notebook-pen", title: "welcome-notes-title", body: "welcome-notes-body" },
  { icon: "sparkles", title: "welcome-ai-title", body: "welcome-ai-body" },
];

const WHATS_NEW = createWhatsNew({
  qiaomuReaderTranslate,
});
const BookSetupModal = createBookSetupModal({
  Modal,
  Notice,
  FolderSuggest,
  allBookTags: libraryData.allBookTags,
  bookNoteFiles,
  bookNotesFolderPath,
  bookTagsOf: libraryData.bookTagsOf,
  notesFolderPath,
  parseBookTags: libraryData.parseBookTags,
  qiaomuReaderTranslate,
  readerHud,
  sanitizeNoteTitle,
  writeBookProperty,
});
const OnboardingModal = createOnboardingModal({
  Modal,
  setIcon,
  ONBOARD_SLIDES,
  qiaomuReaderTranslate,
});

const WhatsNewModal = createWhatsNewModal({
  Modal,
  OnboardingModal,
  qiaomuReaderTranslate,
});
async function navigateEngineToc(reader, target) {
  const engine = reader.engine;
  try { await engine.goToTocItem(target); }
  catch (error) {
    if (reader.engine !== engine || reader._closed) return;
    console.warn("UV Reader: could not navigate to chapter", error);
    new Notice(qiaomuReaderTranslate("could-not-open-this-book"));
  }
}
async function restoreEngineHistory(reader, snap) {
  const engine = reader.engine;
  const path = reader.file?.path;
  const current = () => reader.engine === engine && reader.file?.path === path && !reader._closed;
  try {
    let restored = false;
    if (snap.cfi) {
      try { await engine.goTo(snap.cfi); restored = true; }
      catch { /* old anchors can become invalid after a book is replaced */ }
    }
    if (!current()) return;
    if (!restored) await engine.goToFraction(typeof snap.pct === "number" ? snap.pct : (snap.percent || 0) / 100);
    if (!current()) return;
    (reader.closePanel || reader._closePanel)?.call(reader);
    new Notice(qiaomuReaderTranslate("jumped-back-to-0", snap.percent));
  } catch (error) {
    if (!current()) return;
    console.warn("UV Reader: could not restore reading history", error);
    new Notice(qiaomuReaderTranslate("could-not-open-this-book"));
  }
}
async function persistCurrentReaderPosition(reader) {
  if (!(reader && reader.plugin && reader.file && reader.bookHtml && reader.pager) || reader._openingBook) return;
  // An engine book has no legacy pager geometry. Never replace its CFI with
  // the empty pager's 0/1 position, including close during an unfinished load.
  if (reader.engine || reader.bookHtml === "engine") {
    const location = reader.engine?.currentLocation() || reader._engineLocation;
    if (location?.cfi && Number.isFinite(location.fraction)) {
      await reader.plugin.saveEngineProgress(reader.file.path, location.fraction, location.cfi);
    }
    return;
  }
  const pager = reader.pager;
  const total = Math.max(1, pager.total || 1);
  let current = Math.max(0, Math.min(pager.spread || 0, total - 1));
  // The final scroll event may still be inside the paginator's debounce window
  // when the reader closes. Read the scroller directly so that last movement is
  // not lost just because the tab was closed quickly.
  if (pager.scrollMode && pager.clip) {
    const height = pager.clip.clientHeight || 1;
    current = Math.max(0, Math.min(Math.round(pager.clip.scrollTop / height), total - 1));
    pager.spread = current;
  }
  const saved = reader.plugin.getProgress(reader.file.path);
  let block = saved && typeof saved.block === "number" ? saved.block : null;
  // Obsidian detaches a leaf before onClose runs. Geometry reads on a detached
  // flow all collapse to zero, which makes currentBlockIndex return the final
  // paragraph in the book. Only refresh the anchor while the layout is live;
  // otherwise preserve the last anchor confirmed by a page/scroll event.
  if (pager.flow && pager.flow.isConnected && pager.clip && pager.clip.isConnected) {
    block = pager.currentBlockIndex();
  }
  try {
    await reader.plugin.saveProgress(reader.file.path, current, total, block);
  } catch (error) {
    console.warn("UV Reader: could not save the final reading position", error);
  }
}
async function loadReaderDocument(file, app, settings, onProgress, options = {}) {
  throwIfReaderLoadAborted(options.signal);
  if (IMAGE_BOOK_EXTENSIONS.includes(file.extension)) {
    const bytes = await app.vault.readBinary(file);
    throwIfReaderLoadAborted(options.signal);
    return {
      image: true,
      bytes,
      name: file.name,
      html: "",
      lazy: null,
      outline: null,
    };
  }
  if (ENGINE_EXTENSIONS.includes(file.extension)) {
    // Format is sniffed from the bytes by the library itself.
    const bytes = await app.vault.readBinary(file);
    throwIfReaderLoadAborted(options.signal);
    return { engine: true, bytes, name: file.name, html: "", lazy: null, outline: null };
  }
  return extractPdf(file, app, settings, onProgress, options);
}
function renderReaderLoadError(reader, error, retry) {
  reader.bookHtml = "";
  const area = reader.areaEl;
  if (!area) return;
  area.empty();
  const state = area.createDiv("qiaomu-reader-load-state");
  const icon = state.createDiv("qiaomu-reader-load-state-icon");
  setIcon(icon, "book-x");
  state.createEl("h3", { text: qiaomuReaderTranslate("could-not-open-this-book") });
  state.createEl("p", { text: qiaomuReaderTranslate("the-file-may-be-damaged-password-protected-or-not-fully-download") });
  const message = String((error == null ? void 0 : error.message) || error || "Unknown error").trim();
  if (message) {
    const details = state.createEl("details", { cls: "qiaomu-reader-load-state-details" });
    details.createEl("summary", { text: qiaomuReaderTranslate("technical-details") });
    details.createEl("code", { text: message.slice(0, 500) });
  }
  const actions = state.createDiv("qiaomu-reader-load-state-actions");
  const retryButton = actions.createEl("button", { cls: "mod-cta", text: qiaomuReaderTranslate("try-again") });
  retryButton.addEventListener("click", () => void retry());
  const libraryButton = actions.createEl("button", { text: qiaomuReaderTranslate("back-to-library") });
  libraryButton.addEventListener("click", () => {
    if (reader instanceof ReaderModal) reader.close();
    void reader.plugin.openLibrary();
  });
}
const ReaderView = createReaderView({
  ItemView,
  Notice,
  TFile,
  setIcon,
  AI_CHAT_VIEW_TYPE,
  BookSetupModal,
  FONTS,
  InfoModal,
  ReadSettingsModal,
  SignaturePickerModal,
  VIEW_TYPE,
  addBookFileMenu,
  attachEngineChrome,
  attachReaderContentClick,
  attachReaderSwipeNav,
  bookNoteAction,
  buildFindPanelFor,
  buildReaderPageArea,
  buildReaderPanels,
  buildReaderSettPanelBody,
  buildReaderTopBar,
  buildTocItems,
  buildTocPanelFor,
  clearAiSource,
  clearFoundIn,
  createPdfPaginator,
  createPdfZoomControls,
  currentBookPage,
  enrichHighlights,
  ensureSelectedReaderFont,
  exportHighlightsMenu,
  flowSelectionParts,
  handleReaderWheel,
  hlColorCss,
  loadReaderDocument,
  locateHl,
  markFoundIn,
  navigateEngineToc,
  openEngineHighlightPopup,
  openEnginePinPopup,
  hidePinPopup,
  openOrCreateBookNoteBeside,
  pageJump,
  pdfFormBridge: globalThis.qbrDesktop?.pdfForm || null,
  pdfVisiblePageLabel,
  pdfZoom,
  persistCurrentReaderPosition,
  qiaomuReaderClearPaintedSelection,
  qiaomuReaderLocale,
  qiaomuReaderRevealWhenSettled,
  qiaomuReaderTheme,
  qiaomuReaderTranslate,
  raiseSelectionPopup,
  readerAiPanelContext,
  readerHud,
  readerIsPdf,
  readerPaginationMappingCollapsed,
  readerPdfPages,
  readerTimer,
  rememberReaderJump,
  renderHighlightPanel,
  renderReaderLoadError,
  backfillPdfTextLayers,
  refreshReaderPdfTextLayer,
  renderVisibleFigures,
  resolveHighlightAnchor,
  restoreAiSource,
  restoreEngineHistory,
  selectionHud,
  setReaderTitle,
  setReadingFocus,
  settleReader,
  syncNavigationPanel,
  syncOpenAiReaderContext,
  syncOpenAiSelectionContext,
  syncReaderAiCapability,
  unwrapAllHighlights,
  unwrapAllPins,
  updateEngineLocation,
  wireReaderChrome,
  wrapBlockRange,
});

const AiChatView = createAiChatView({
  ItemView,
  Notice,
  TFile,
  setIcon,
  AI_CHAT_VIEW_TYPE,
  AiChatHistoryModal,
  ReaderView,
  aiChatTitle,
  aiConfig,
  aiConnectionErrorMessage,
  aiSetupState,
  aiTurnsHaveDocumentContext,
  bindAiAttachmentIntake,
  bindAiSlashPrompts,
  bindReaderAiComposer,
  bookNoteLinkFor,
  captureAiScreenshot,
  clearAiSource,
  createAiChatLog,
  newAiSessionKey,
  normalizeAiChatHistory,
  normalizeAiTurnContext,
  normalizeAiTurnLocation,
  normalizeToolTurnContent,
  openAiAttachMenu,
  pickAiAttachments,
  prepareAiTools,
  qiaomuReaderTranslate,
  readerAiPanelContext,
  readerDefaultAiContext,
  readerPageContext,
  readerHud,
  renderAiComposerPrompts,
  renderAiContextQuote,
  renderAiHeadMeta,
  renderAiMarkdown,
  renderAiUserTurn,
  renderAiWorkshopPreview,
  stripAiAttachmentData: stripAttachmentData,
  testAndEnableAi,
});

for (const method of ["_setSending", "_buildEmpty", "_scroll", "_consumePendingContext", "_actions", "_send", "_renderAttachments", "_finishAttachments"]) {
  AiChatView.prototype[method] = AiExplainModal.prototype[method];
}
const baseAiChatSend = AiChatView.prototype._send;
AiChatView.prototype._send = function send(text) {
  const command = String(text || "").trim().replace(/[。.!！?？]+$/u, "");
  if (command === "文档工具" && typeof this._showDocumentTools === "function") {
    return this._showDocumentTools();
  }
  if (/^\d{1,2}[.、)）]?$/u.test(command) && this._documentTools
    && typeof this._useDocumentToolNumber === "function") {
    const handled = this._useDocumentToolNumber(command);
    if (handled !== false) return handled;
    if (this.busy) return false;
  }
  return baseAiChatSend.call(this, text);
};
const LibraryModal = createLibraryModal({
  Menu,
  Modal,
  Notice,
  TFile,
  BOOK_EXTENSIONS,
  IMPORT_MIME_EXT,
  addBookFileMenu,
  bookNoteLinkFor,
  bookStatusOf: libraryData.bookStatusOf,
  bookTagsOf: libraryData.bookTagsOf,
  buildLibChips: libraryData.buildLibChips,
  deleteBookFromVault,
  filterLibBooks: libraryData.filterLibBooks,
  freeBookPath,
  groupLibChips,
  mergeBookTags,
  openOrCreateBookNoteBeside,
  pickLibraryFolder,
  qiaomuReaderLibTheme,
  qiaomuReaderLocale,
  qiaomuReaderPath,
  qiaomuReaderTranslate,
  readerHud,
  resolveBookNote,
  setupWorker,
});
// ── Mobile full-screen reader modal ───────────────────────────────────────────
// ── Mobile full-screen reader modal (section-based, no CSS columns) ──────────
// The library as a TAB, not a dialog.
//
// A modal is capped by Obsidian's own sizing and cannot leave the main window.
// A leaf can: it docks, splits, resizes with the window, and — the thing that
// was actually asked for — Obsidian can move it into its own OS window, where
// it can be maximised like any other. Same code draws both: the drawing never
// cared whether it lived in a dialog, only that it had an element to draw into
// and a way to close itself.
const LIB_VIEW_TYPE = "qiaomu-reader-library";
const LibraryView = class extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
  }
  getViewType() { return LIB_VIEW_TYPE; }
  getDisplayText() { return qiaomuReaderTranslate("library"); }
  getIcon() { return "library"; }
  async onOpen() {
    this.modalEl = this.containerEl;
    this.containerEl.addClass("qiaomu-reader-modal-lib", "qiaomu-reader-lib-as-view");
    await LibraryModal.prototype.onOpen.call(this);
  }
  // A tab stays put while the workshop finishes a book or another window adds
  // files. Re-run the modal render when the user navigates back so the library
  // never shows the list it had when the tab was first opened.
  async refresh() {
    this.modalEl ||= this.containerEl;
    await LibraryModal.prototype.onOpen.call(this);
  }
  close() { /* a tab stays put */ }
  onClose() {
    this._libraryRender = null;
    this.contentEl.empty();
  }
};
for (const name of Object.getOwnPropertyNames(LibraryModal.prototype)) {
  if (["constructor", "onOpen", "onClose", "close"].includes(name)) continue;
  Object.defineProperty(LibraryView.prototype, name,
    Object.getOwnPropertyDescriptor(LibraryModal.prototype, name));
}
const ReaderModal = createReaderModal({
  Modal,
  Notice,
  BookSetupModal,
  FONTS,
  InfoModal,
  ReadSettingsModal,
  addPdfZoomMenuItems,
  attachEngineChrome,
  attachReaderContentClick,
  attachReaderSwipeNav,
  bookNoteAction,
  buildFindPanelFor,
  buildReaderBotNav,
  buildReaderMoreButton,
  buildReaderPageArea,
  buildReaderPanels,
  buildReaderSettPanelBody,
  buildReaderTopBar,
  buildTocItems,
  buildTocPanelFor,
  clearAiSource,
  clearFoundIn,
  createPdfPaginator,
  currentBookPage,
  enrichHighlights,
  ensureSelectedReaderFont,
  exportHighlightsMenu,
  flowSelectionParts,
  hlColorCss,
  loadReaderDocument,
  locateHl,
  markFoundIn,
  navigateEngineToc,
  openEngineHighlightPopup,
  openEnginePinPopup,
  hidePinPopup,
  openOrCreateBookNoteBeside,
  pdfVisiblePageLabel,
  pdfZoom,
  persistCurrentReaderPosition,
  qiaomuReaderClearPaintedSelection,
  qiaomuReaderLocale,
  qiaomuReaderRevealWhenSettled,
  qiaomuReaderTheme,
  qiaomuReaderTranslate,
  raiseSelectionPopup,
  readerHud,
  readerIsPdf,
  readerPaginationMappingCollapsed,
  readerPdfPages,
  readerTimer,
  rememberReaderJump,
  renderHighlightPanel,
  renderReaderLoadError,
  backfillPdfTextLayers,
  refreshReaderPdfTextLayer,
  renderVisibleFigures,
  resolveHighlightAnchor,
  restoreAiSource,
  restoreEngineHistory,
  selectionHud,
  settleReader,
  syncNavigationPanel,
  syncOpenAiSelectionContext,
  syncReaderAiCapability,
  unwrapAllHighlights,
  unwrapAllPins,
  updateEngineLocation,
  wireReaderChrome,
  wrapBlockRange,
});
const SettingsGroupModal = createSettingsGroupModal({
  Modal,
  qiaomuReaderTranslate,
});
function aiConnectionErrorMessage(error) {
  const why = error?.qiaomuReaderReason;
  if (why === "notconfigured") return qiaomuReaderTranslate("choose-an-ai-service-first");
  if (why === "nokey") return qiaomuReaderTranslate("select-or-create-an-api-key-first");
  if (why === "desktop") return qiaomuReaderTranslate("use-local-cli-providers-from-obsidian-desktop");
  if (why === "model") return qiaomuReaderTranslate("the-model-name-is-unavailable-leave-it-empty-to-use-the-cli-defa");
  if (why === "timeout") return qiaomuReaderTranslate("the-ai-request-timed-out-try-again-later");
  if (why === "auth") return qiaomuReaderTranslate("the-api-key-was-rejected");
  if (why === "forbidden") return qiaomuReaderTranslate("the-service-refused-the-request-403-this-may-be-a-content-restri");
  if (why === "limit") return qiaomuReaderTranslate("the-service-is-rate-limiting-wait-a-minute-and-try-again");
  if (why === "local") return qiaomuReaderTranslate("the-local-model-did-not-respond-make-sure-its-server-is-running");
  // Local providers report plain messages instead of HTTP statuses; surfacing a
  // short excerpt keeps model/name mistakes diagnosable from the UI.
  if (why === "http") {
    const detail = error.qiaomuReaderStatus ?? String(error?.message || "").replace(/\s+/g, " ").trim().slice(0, 140);
    return qiaomuReaderTranslate("the-service-returned-error-0", detail);
  }
  return qiaomuReaderTranslate("connection-failed-check-the-network-base-url-and-model-name");
}
async function testAndEnableAi(plugin, onStage = () => {}) {
  const cfg = aiConfig(plugin);
  if (!cfg.provider) {
    const error = new Error("AI provider is not configured");
    error.qiaomuReaderReason = "notconfigured";
    throw error;
  }
  onStage(qiaomuReaderTranslate("testing"));
  const result = await aiTestConnection(plugin);
  plugin.settings.aiEnabled = true;
  plugin.settings.aiNeedsVerification = false;
  await plugin.saveAll();
  return result;
}
function openPluginAiSettings(app, plugin, onReady) {
  const tab = plugin && plugin.settingsTab;
  if (!tab || typeof tab._groupAi !== "function") {
    new Notice(qiaomuReaderTranslate("open-qiaomu-book-reader-ai-translation-in-obsidian-plugin-settin"));
    return;
  }
  let modal;
  const finish = (result) => {
    if (typeof onReady === "function") onReady(result);
    if (typeof tab._redraw === "function") tab._redraw();
  };
  modal = new SettingsGroupModal(app, qiaomuReaderTranslate("set-up-ai-assistance"), (body, redraw) => {
    tab._groupAi(body, redraw, {
      enableOnSuccess: true,
      showWebSearch: false,
      onReady: (result) => {
        modal.close();
        finish(result);
      },
    });
  }, {
    doneText: () => qiaomuReaderTranslate(aiSetupState(plugin).enabled ? "confirm" : "ai-start-using"),
    onDone: async (setButtonText) => {
      const state = aiSetupState(plugin);
      if (state.ready && state.enabled) {
        finish();
        return true;
      }
      try {
        const result = await testAndEnableAi(plugin, setButtonText);
        new Notice(qiaomuReaderTranslate("ai-assistance-enabled-0-1-ms", result.model, result.latency));
        finish(result);
        return true;
      } catch (error) {
        const feedback = modal.bodyEl.querySelector(".qiaomu-reader-ai-setup-feedback");
        if (feedback) {
          feedback.empty();
          feedback.setAttribute("role", "alert");
          feedback.createSpan({ text: aiConnectionErrorMessage(error) });
          const help = feedback.createEl("button", { text: qiaomuReaderTranslate("ai-show-connection-settings") });
          help.addEventListener("click", () => {
            for (const details of modal.bodyEl.querySelectorAll("details[data-ai-advanced], details[data-ai-connection]")) details.open = true;
            modal.bodyEl.querySelector("[data-ai-connection]")?.scrollIntoView({ block: "nearest" });
          });
        } else new Notice(aiConnectionErrorMessage(error), 9000);
        return false;
      }
    },
  });
  modal.open();
}
function withSliderValue(slider, digits = 0) {
  const value = slider.sliderEl.parentElement.querySelector(".slider-value")
    || slider.sliderEl.ownerDocument.createElement("span");
  value.classList.add("qiaomu-reader-slider-value");
  if (!value.parentElement) slider.sliderEl.before(value);
  const update = () => { value.textContent = Number(slider.getValue()).toFixed(digits); };
  slider.sliderEl.addEventListener("input", update);
  update();
  return slider;
}
const SettingsTab = createSettingsTab({
  Notice,
  Platform,
  PluginSettingTab,
  SecretComponent,
  Setting,
  setIcon,
  HL_COLORS,
  OnboardingModal,
  QUOTE_TEMPLATE_DEFAULT,
  SettingsGroupModal,
  TRANSLATION_LANGUAGE_CHOICES,
  VIEW_TYPE,
  WHATS_NEW,
  WhatsNewModal,
  addFolderPathControl,
  addMarkdownFilePathControl,
  aiConfig,
  aiConnectionErrorMessage,
  aiSetupMessage,
  aiSetupState,
  aiTestConnection,
  aiCapabilityState: effectiveCapability,
  bindSettingsTabKeys,
  detectAiCapability,
  buildCustomFontInput,
  buildPageButtonsSetting,
  copyToClipboard,
  fmtReadTime,
  openPluginAiSettings,
  qiaomuReaderDeviceKey,
  qiaomuReaderFontLabel,
  qiaomuReaderReaderFonts,
  qiaomuReaderSetLanguage,
  qiaomuReaderTranslate,
  readerThemeLabel,
  readerTimer,
  readerTodayKey,
  readingStats,
  selectedReaderTheme,
  setReaderTheme,
  testAndEnableAi,
  withSliderValue,
});
const QiaomuBookReader = createPlugin({
  MarkdownView,
  Notice,
  Plugin,
  TFile,
  AI_CHAT_VIEW_TYPE,
  AiChatView,
  AiExplainModal,
  BOOK_EXTENSIONS,
  BookQuickOpen,
  DEFAULT,
  LIB_VIEW_TYPE,
  LibraryView,
  MAX_BOOK_COMMANDS,
  OnboardingModal,
  ReaderModal,
  ReaderView,
  SettingsTab,
  VIEW_TYPE,
  WhatsNewModal,
  aiSetupState,
  applyDeviceProfile,
  bookNoteFiles,
  bookNoteLinkFor,
  bookNoteTemplatePath,
  bookNotesFolderPath,
  captureDeviceProfile,
  flattenSelectionText,
  hlMark,
  isMarkedReadingNote,
  isUnsafeReadingNote,
  normalizeAiChatHistory,
  notesFolderPath,
  openPluginAiSettings,
  processTemplateManually,
  qiaomuReaderPath,
  qiaomuReaderSetLanguage,
  qiaomuReaderTranslate,
  readerAiPanelContext,
  readerDefaultAiContext,
  readerPageContext,
  readerHud,
  readerSupportsAiContext,
  readerTodayKey,
  rememberReaderJump,
  resolveBookNote,
  sanitizeNoteTitle,
  selectedReaderTheme,
  stripGeneratedReadingNoteTitle,
  syncHighlightsToReadingNote,
  whatsNewSince,
  writeBookProperty,
  writeWhatsNewNote,
});

// The library cards and the home page open the project manager through the
// plugin instance.
QiaomuBookReader.prototype.openReadingProjects = function openReadingProjects(options = {}) {
  new ReadingProjectsModal(this.app, this, options).open();
};

// The book menus open the tag editor; library cards pass a callback so the
// tree counts and filters refresh after the tags change.
QiaomuBookReader.prototype.openTagEditor = function openTagEditor(file, onSaved) {
  if (!file) return;
  new TagEditorModal(this.app, this, file, onSaved).open();
};

// One request per book keeps the prompt and the failure isolated. The library
// UI owns the vocabulary and confirms the batch before this method runs; this
// method never edits tags itself.
const AI_LIBRARY_TAG_LIMIT = 200;
QiaomuBookReader.prototype.aiTagConfigured = function aiTagConfigured() {
  const cfg = aiConfig(this);
  return Boolean(cfg.provider && cfg.base && cfg.model && (!cfg.needsKey || cfg.key));
};

QiaomuBookReader.prototype.aiTagLibrary = async function aiTagLibrary({ books = [], tags = [], signal = null, onProgress = null } = {}) {
  const cfg = aiConfig(this);
  const configError = (reason) => {
    const error = new Error(reason === "nokey" ? "no api key" : "AI is not configured");
    error.qiaomuReaderReason = reason;
    return error;
  };
  if (!cfg.provider) throw configError("notconfigured");
  if (cfg.needsKey && !cfg.key) throw configError("nokey");
  if (!cfg.base || !cfg.model) throw configError("notconfigured");
  const vocabulary = normalizeAutoTagVocabulary(tags);
  if (!vocabulary.length) throw new Error("No tags allowed");
  const list = (Array.isArray(books) ? books : [])
    .map((book) => typeof book === "string" ? { path: book } : book)
    .filter((book) => book && book.path)
    .slice(0, AI_LIBRARY_TAG_LIMIT);
  if (!list.length) throw new Error("No books to tag");
  const report = (done, label) => {
    try { onProgress?.({ done, total: list.length, label: String(label || "") }); } catch { /* caller's UI */ }
  };
  const results = [];
  const errors = [];
  for (let index = 0; index < list.length; index += 1) {
    if (signal?.aborted) {
      const error = new Error("AI tagging cancelled");
      error.qiaomuReaderReason = "cancelled";
      throw error;
    }
    const book = list[index];
    report(index, book.basename || book.name || book.path);
    try {
      const answer = await aiComplete(buildAutoTagMessages({
        book,
        allowedTags: vocabulary,
        existingTags: libraryData.bookTagsOf(this.settings, book.path),
      }), this, { signal });
      results.push({
        path: book.path,
        basename: book.basename || book.name || book.path,
        tags: parseAutoTagAnswer(answer, vocabulary),
      });
    } catch (error) {
      if (signal?.aborted || error?.qiaomuReaderReason === "cancelled") throw error;
      errors.push({
        path: book.path,
        basename: book.basename || book.name || book.path,
        reason: String(error?.qiaomuReaderReason || ""),
        message: String(error?.message || error).slice(0, 200),
      });
    }
    report(index + 1, book.basename || book.name || book.path);
  }
  return { results, errors };
};

// Apply exact tag lists in one settings save. The previous lists are kept as a
// single undo snapshot; a failed save restores the in-memory state too.
QiaomuBookReader.prototype.applyLibraryTags = async function applyLibraryTags(changes = []) {
  if (!this.settings.bookTags) this.settings.bookTags = {};
  const beforeBookTags = this.settings.bookTags;
  const previousUndo = this.settings.aiTagUndo;
  const nextBookTags = { ...beforeBookTags };
  const previous = {};
  let changed = 0;
  for (const change of Array.isArray(changes) ? changes : []) {
    const bookPath = String(change?.path || "");
    if (!bookPath) continue;
    const before = libraryData.bookTagsOf(this.settings, bookPath);
    const tags = normalizeAutoTagVocabulary(change?.tags);
    if (JSON.stringify(before) === JSON.stringify(tags)) continue;
    previous[bookPath] = before;
    if (tags.length) nextBookTags[bookPath] = tags;
    else delete nextBookTags[bookPath];
    changed += 1;
  }
  if (!changed) return { changed: 0 };
  this.settings.bookTags = nextBookTags;
  this.settings.aiTagUndo = { at: Date.now(), tags: previous };
  const saved = await this._saveLocalData();
  if (saved === false) {
    this.settings.bookTags = beforeBookTags;
    this.settings.aiTagUndo = previousUndo;
    throw new Error("Could not save tags");
  }
  return { changed };
};

QiaomuBookReader.prototype.undoAiTagLibrary = async function undoAiTagLibrary() {
  const undo = this.settings.aiTagUndo;
  if (!undo || !undo.tags || typeof undo.tags !== "object") return 0;
  const beforeBookTags = this.settings.bookTags;
  const previousUndo = undo;
  const nextBookTags = { ...(beforeBookTags || {}) };
  let restored = 0;
  for (const [bookPath, tags] of Object.entries(undo.tags)) {
    const list = normalizeAutoTagVocabulary(tags);
    if (list.length) nextBookTags[bookPath] = list;
    else delete nextBookTags[bookPath];
    restored += 1;
  }
  this.settings.bookTags = nextBookTags;
  delete this.settings.aiTagUndo;
  const saved = await this._saveLocalData();
  if (saved === false) {
    this.settings.bookTags = beforeBookTags;
    this.settings.aiTagUndo = previousUndo;
    throw new Error("Could not restore tags");
  }
  return restored;
};

QiaomuBookReader.prototype.renameLibraryTag = async function renameLibraryTag(from, to) {
  const beforeBookTags = this.settings.bookTags;
  const beforeUndo = this.settings.aiTagUndo;
  const result = renameBookTagEntries(beforeBookTags, from, to);
  if (!result.changed) return 0;
  this.settings.bookTags = result.bookTags;
  // A manual rename makes the last AI batch's undo snapshot misleading.
  delete this.settings.aiTagUndo;
  const saved = await this._saveLocalData();
  if (saved === false) {
    this.settings.bookTags = beforeBookTags;
    this.settings.aiTagUndo = beforeUndo;
    throw new Error("Could not rename the tag");
  }
  return result.changed;
};

QiaomuBookReader.prototype.deleteLibraryTag = async function deleteLibraryTag(tag) {
  const beforeBookTags = this.settings.bookTags;
  const beforeUndo = this.settings.aiTagUndo;
  const result = removeBookTagEntries(beforeBookTags, tag);
  if (!result.changed) return 0;
  this.settings.bookTags = result.bookTags;
  delete this.settings.aiTagUndo;
  const saved = await this._saveLocalData();
  if (saved === false) {
    this.settings.bookTags = beforeBookTags;
    this.settings.aiTagUndo = beforeUndo;
    throw new Error("Could not delete the tag");
  }
  return result.changed;
};

QiaomuBookReader.prototype.openAiSettings = function openAiSettings(onReady) {
  openPluginAiSettings(this.app, this, onReady);
};

// The library's online tab turns a fuzzy request into a book list through the
// AI runtime, then looks each book up in the enabled sources (two at a time).
QiaomuBookReader.prototype.findBooksOnline = async function findBooksOnline(input, { onGroup, onBooks } = {}) {
  const query = String(input || "").trim();
  const empty = { query, books: [], groups: [], ai: false };
  if (!query) return empty;
  let reply = "";
  try {
    reply = await aiComplete(buildBookFinderMessages(query), this);
  } catch {
    return empty;
  }
  const books = parseBookFinderReply(reply);
  if (!books.length) return empty;
  try { onBooks?.(books); } catch { /* caller's problem */ }
  const groups = [];
  const queue = books.slice();
  const toQuery = (book) => [book.title, book.author].filter(Boolean).join(" ");
  // Each finished book is handed to the caller right away, so the library can
  // show version links as they arrive instead of waiting for the whole list.
  const emit = (group) => {
    groups.push(group);
    try { onGroup?.(group, { done: groups.length, total: books.length }); } catch { /* caller's problem */ }
  };
  const worker = async () => {
    for (;;) {
      const book = queue.shift();
      if (!book) return;
      try {
        const report = await this.searchOnlineBooks(toQuery(book));
        // Archive-style full-text hits are not versions of the book; keep only
        // results whose title or author really match the found title.
        const results = (report?.results || []).filter((item) => bookResultRelevant(book, item));
        emit({ book, results, errors: report?.errors || [] });
      } catch (error) {
        emit({ book, results: [], errors: [{ source: "search", name: "", message: String(error?.message || error).slice(0, 160) }] });
      }
    }
  };
  await Promise.all([worker(), worker()]);
  groups.sort((a, b) => books.indexOf(a.book) - books.indexOf(b.book));
  return { query, books, groups, ai: true };
};

export default QiaomuBookReader;
