// shared/common/src/index.ts

// ── UI 契约已迁移至 @nestos/ui-common-adapter（IEditor/ISessionUI/EditorFactory 及 UI 组件）──

// ── 日志 ──
export {
    getLogger,
    createModuleLogger
} from './utils/MemoryLogger';
export { LogLevel, LogLevelNames } from './interfaces/ILogger';
export type { LogEntry, LogFilter, LoggerStats, ModuleLog } from './interfaces/ILogger';

// ── 工具 ──
export { errorDetails } from './utils/error-details';
export { traceBoot, setBootTraceEnabled } from './utils/boot-trace';
export {
    simpleHash, escapeHTML, escapeAttr,
    generateUUID, generateShortUUID, generateId,
    debounce, isClass,
    sleep, throttle, retry, withTimeout,
    safeJsonParse, deepClone, truncate,
    formatFileSize, formatDuration, timeAgo,
    isImageMimeType,
    blobToBase64, arrayBufferToBase64, base64ToArrayBuffer,
    calculateHash
} from './utils/utils';
export { harnessSessionDisplayTitle } from './utils/harness-session-title';
export { buildRenamedFilename, formatDefaultFileTitle } from './utils/filename';
export { sha256Hex, sha256HexSync, sha256Bytes, type DigestInput } from './utils/digest';
export { randomUUID } from './utils/random';
export {
    type TaskCounts,
    type MarkdownMetadata,
    type MentionMap,
    type ParsedMarkdownContent,
    slugify, tryParseJson,
    parseMarkdownContent, extractHeadings, extractTaskCounts,
    extractSummary, extractSearchableText,
    parseMarkdown, formatJsonSummary
} from './utils/MarkdownUtils';

// ── 事件 ──
export { NAVIGATION_EVENTS } from './events/navigation-events';
export type { NavigationRequest } from './interfaces/INavigation';
export type { HoverPreviewData } from './interfaces/IHoverPreview';
export type { Heading } from './types/heading';

// ── i18n ──
export { t, setLocale, getLocale, translatedValues, ensureLocaleDomain } from './i18n';
export type { Locale, LocaleKey, LocaleStrings, I18nDomain } from './i18n';
export {
    SKILL_TYPE_META, MCP_TRANSPORT_ICONS,
    MODEL_CAPABILITY_META, MODEL_CATEGORY_META, STATUS_META,
    PROJECT_ACTION_ICONS, EXECUTOR_TYPE_ICONS, ACTION_ICONS, CHAT_ICONS, CALENDAR_ICONS, VFS_TOOLBAR_ICONS, TOOLBOX_ICONS, TOOLBOX_PROVIDER_ICONS, FEEDBACK_ICONS,
    ENTITY_ICONS, KANBAN_TYPE_ICONS, AGENT_ICON_PALETTE, SLASH_ICONS, getFileIcon, harnessPresentation,
} from './i18n/icons';

// ── EventBus: 已移入 @nestos/vfs-core；消费方从 vfs-core 导入 ──

export { FILE_ICONS, FILE_BROWSER_ICONS, fileTypeIcon } from './i18n/file-icons';
export { HARNESS_STATE_ICONS } from './i18n/icons';

export {SETTINGS_ICON_CHOICES, ROOM_AVATARS, resolveRoomAvatar, type RoomAvatarMeta} from './i18n/icons';

export {diagnosticContext, setDiagnosticContextProvider, type DiagnosticContext} from './utils/diagnostic-context';
export {decodeFileText, encodeFileText, isFileTextEncoding, mayContainLegacyText} from './utils/file-text';
export type {FileTextEncoding} from './utils/file-text';
export {READING_BACKGROUND_DOCUMENT, READING_BACKGROUND_CHANGE_EVENT, READING_BACKGROUND_CHOICES, READING_BACKGROUNDS,
    readReadingBackground, resolveReadingBackground, type ReadingBackground} from './utils/reading-background';
