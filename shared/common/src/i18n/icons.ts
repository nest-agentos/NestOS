// @file: common/i18n/icons.ts
// Single source of truth for all emoji icons and brand colors used across the UI.
//
// Rules:
//   - One concept = one emoji. Never hardcode emoji outside this file.
//   - Colors follow Tailwind 500/600 range for consistency.
//   - Add a new entry here before using an icon in any component.

// ── Skill types ───────────────────────────────────────────────────────────────

export interface SkillTypeMeta {
    icon:  string;
    color: string;
}

export const SKILL_TYPE_META = {
    prompt:  { icon: '📝', color: '#10b981' }, // emerald-500
    shell:   { icon: '🖥️', color: '#8b5cf6' }, // violet-500
    mcp:     { icon: '🔌', color: '#f97316' }, // orange-500
    http:    { icon: '🌐', color: '#0ea5e9' }, // sky-500
    builtin: { icon: '⚙️', color: '#6366f1' }, // indigo-500
    custom:  { icon: '🔧', color: '#f59e0b' }, // amber-500
} as const satisfies Record<string, SkillTypeMeta>;

// ── MCP transport ─────────────────────────────────────────────────────────────

export type MCPTransport = 'stdio' | 'http';

export const MCP_TRANSPORT_ICONS: Record<MCPTransport, string> = {
    stdio: '🖥️',
    http:  '🌐',
} as const;

// ── Model capabilities & category ─────────────────────────────────────────────

export interface ModelMeta {
    icon:  string;
    color: string;
}

/** 模型能力标志元数据（对应 LLMModel.supportsXXX 字段，用于能力 badge） */
export const MODEL_CAPABILITY_META: Record<string, ModelMeta> = {
    vision:           { icon: '👁️', color: '#0ea5e9' }, // sky-500
    thinking:         { icon: '🔮', color: '#8b5cf6' }, // violet-500
    tools:            { icon: '🔧', color: '#f97316' }, // orange-500
    audio:            { icon: '🎵', color: '#10b981' }, // emerald-500
    video:            { icon: '🎬', color: '#ef4444' }, // red-500
    structuredOutput: { icon: '📋', color: '#6366f1' }, // indigo-500
} as const;

/** 模型用途分类元数据（对应 LLMModel.category 字段，用于分类 badge） */
export const MODEL_CATEGORY_META: Record<string, ModelMeta> = {
    chat:      { icon: '💬', color: '#10b981' }, // emerald-500
    image:     { icon: '🖼️', color: '#f59e0b' }, // amber-500
    video:     { icon: '🎬', color: '#ef4444' }, // red-500
    audio:     { icon: '🎵', color: '#0ea5e9' }, // sky-500
    embedding: { icon: '🔢', color: '#6366f1' }, // indigo-500
} as const;

// ── MCP / connection status ───────────────────────────────────────────────────

export interface StatusMeta {
    dot:   string;   // ● or ○
    color: string;
}

export const STATUS_META: Record<'connected' | 'connecting' | 'error' | 'idle', StatusMeta> = {
    connected: { dot: '●', color: '#10b981' }, // emerald-500
    connecting: { dot: '●', color: '#f59e0b' }, // amber-500
    error:     { dot: '●', color: '#ef4444' }, // red-500
    idle:      { dot: '○', color: '#9ca3af' }, // gray-400
} as const;
export const HARNESS_STATE_ICONS = {
    unknown: '?', idle: '○', running: '▶', 'waiting-approval': '◇', 'waiting-input': '◇', offline: '⊘', stale: '◌',
    completed: '✓', failed: '!', cancelled: '■', error: '!',
} as const;

// ── Executor / node types ─────────────────────

export const EXECUTOR_TYPE_ICONS: Record<string, string> = {
    agent:     '🤖',
    tool:      '🔧',
    composite: '🔀',
    http:      '🌐',
    script:    '📜',
} as const;

export interface RoomAvatarMeta {
    id: string;
    icon: string;
    color: string;
}

export const ROOM_AVATARS: readonly RoomAvatarMeta[] = [
    { id: 'lead',       icon: '🎯', color: '#6366f1' },
    { id: 'architect',  icon: '🏗️', color: '#0ea5e9' },
    { id: 'critic',     icon: '🔍', color: '#f59e0b' },
    { id: 'judge',      icon: '⚖️', color: '#8b5cf6' },
    { id: 'spark',      icon: '💡', color: '#10b981' },
    { id: 'shield',     icon: '🛡️', color: '#ef4444' },
    { id: 'lab',        icon: '🧪', color: '#14b8a6' },
    { id: 'bot',        icon: '🤖', color: '#3b82f6' },
    { id: 'terminal',   icon: '🖥️', color: '#64748b' },
    { id: 'compass',    icon: '🧭', color: '#f97316' },
    { id: 'strategist', icon: '♟️', color: '#4f46e5' },
    { id: 'analyst',    icon: '📈', color: '#16a34a' },
    { id: 'legal',      icon: '📜', color: '#7c3aed' },
    { id: 'marketing',  icon: '📣', color: '#ec4899' },
    { id: 'growth',     icon: '🚀', color: '#f97316' },
    { id: 'researcher', icon: '📚', color: '#0284c7' },
    { id: 'designer',   icon: '🎨', color: '#db2777' },
    { id: 'editor',     icon: '✍️', color: '#0d9488' },
    { id: 'finance',    icon: '💰', color: '#ca8a04' },
    { id: 'coach',      icon: '🗣️', color: '#0891b2' },
] as const;

export function resolveRoomAvatar(id?: string, fallbackIndex = 0): RoomAvatarMeta {
    return ROOM_AVATARS.find(item => item.id === id)
        ?? ROOM_AVATARS[Math.abs(fallbackIndex) % ROOM_AVATARS.length];
}

// ── File MIME type icons (MentionPlugin, attachments) ────────────────────────

export function getFileIcon(mimeType: string | undefined, filename?: string): string {
    if (!mimeType && filename) {
        if (filename.endsWith('.md') || filename.endsWith('.mdx')) return '📝';
        return '📄';
    }
    if (!mimeType) return '📎';
    if (mimeType.startsWith('image/'))    return '🖼️';
    if (mimeType === 'text/markdown')     return '📝';
    if (mimeType.startsWith('text/'))     return '📄';
    if (mimeType.startsWith('audio/'))    return '🎵';
    if (mimeType.startsWith('video/'))    return '🎬';
    if (mimeType.includes('pdf'))         return '📋';
    return '📎';
}

// ── Common UI actions ─────────────────────────────────────────────────────────

export const ACTION_ICONS = {
    keypad: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>',
    keyboard: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M10 13h.01M14 13h.01M18 13h.01M8 16h8"/></svg>',
    filter: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4h18l-7 8v6l-4 2v-8Z"/></svg>',
    clock: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m10 13 4-4M8 16l-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m2 1 1-1a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0" transform="translate(1 0)"/></svg>',
    entertainmentView: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3Z"/></svg>',
    room: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4h13a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H8l-5 4V4Zm7 14h6l5 3V9"/><path d="M7 9.5h.01m3.5 0h.01m3.5 0h.01"/></svg>',
    calendarView: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4M17 3v4M3 11h18M7 15h2M15 15h2M7 18h2"/></svg>',
    kanbanView: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18M15 3v18M5.5 7h1M5.5 10h1M11.5 7h1M11.5 10h1M11.5 13h1M17.5 7h1"/></svg>',
    superadminView: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6l7-3Z"/><path d="M9.5 12l1.7 1.7 3.5-3.7"/></svg>',
    assistant: '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg>',
    markRead: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6"/></svg>',
    archive: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4"/></svg>',
    unarchive: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M12 17v-5m-2.5 2.5L12 12l2.5 2.5"/></svg>',
    anki: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="5" width="15" height="16" rx="2"/><path d="M7 2h12a2 2 0 0 1 2 2v13M7 16l3-8 3 8M8 13h4"/></svg>',
    attachment: '📎',
    chat: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z"/><path d="M8 11h8"/></svg>',
    run: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="currentColor"><path d="M8 5.5a1 1 0 0 1 1.5-.86l10 6a1 1 0 0 1 0 1.72l-10 6A1 1 0 0 1 8 17.5Z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="currentColor"><path d="M6 4h4v16H6zM14 4h4v16h-4z"/></svg>',
    fix: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7"><path d="m14 5 5 5M3 21l7-7M14 3l-3 3 7 7 3-3M5 19l-2 2"/></svg>',
    branch: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6v12M18 9a9 9 0 0 1-9 9"/><circle cx="6" cy="4" r="2"/><circle cx="6" cy="20" r="2"/><circle cx="18" cy="6" r="3"/></svg>',
    info: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/></svg>',
    sidebar: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/></svg>',
    back: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m15 5-7 7 7 7"/></svg>',
    opened: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 8h18M7 12h.01M10 12h7M7 16h.01M10 16h7"/></svg>',
    promptList: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5h12M9 12h12M9 19h12M3 5h1M3 12h1M3 19h1"/></svg>',
    refreshView: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 14 6M4 12a8 8 0 0 0 14 6"/></svg>',
    rerun: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V4m0 5h5M4 9a8 8 0 1 1 0 7"/><path d="m10 8 6 4-6 4Z"/></svg>',
    favorite: '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9Z" fill="#eab308" stroke="#ca8a04" stroke-width="1.4" stroke-linejoin="round"/></svg>',
    ai: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5ZM20 2v4m-2-2h4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    wordWrap: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path d="M3 5h18M3 10h14a4 4 0 0 1 0 8h-5m3-3-3 3 3 3M3 15h4M3 20h4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    copyIcon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    add:      '➕',
    delete:   '🗑️',
    save:     '💾',
    import:   '📥',
    export:   '📤',
    test:     '🔬',
    copy:     '📋',
    edit:     '✏️',
    search:   '🔍',
    settings: '⚙️',
    refresh:  '🔄',
    close:    '✕',
    help:     '❓',
    ocr:      '🔤',
} as const;

// ── Status / feedback ─────────────────────────────────────────────────────────

export const FEEDBACK_ICONS = {
    success: '✅',
    error:   '❌',
    warning: '⚠️',
    info:    'ℹ️',
    loading: '⏳',
    auth:    '🔐',
    rate:    '⏳',
    notFound:'🔍',
} as const;

// ── Entity shortcuts ──────────────────────────────────────────────────────────

export const ENTITY_ICONS = {
    calendar:     '📅',
    sync:         '⇄',
    chat:         '💬',
    project:      '▣',
    remoteSession: '🌐',
    remoteAgent: '📡',
    subagent: '⬡',
    remoteProject: '🌐',
    agent:   '🤖',
    skill:   '⚡',
    tool:    '🔧',
    flow:    '🔀',
    mcp:     '🔌',
    llm:     '🔮',
    branch:  '🌿',
    history: '📚',
    nav:     '🧭',
    model:   '🔮',
} as const;

export const KANBAN_TYPE_ICONS = {
    execution: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><rect x="1" y="1" width="22" height="22" rx="7" fill="#fff0df"/><path d="m14 5-2 3 3 3 3-2a5 5 0 0 1-6 6l-4 4a2 2 0 0 1-3-3l4-4a5 5 0 0 1 5-7Z" fill="#f6ca91" stroke="#a86d33" stroke-width="1.5" stroke-linejoin="round"/></svg>',
    coordination: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="#e5f5ee"/><circle cx="12" cy="12" r="7.5" fill="none" stroke="#4a9278" stroke-width="1.5"/><path d="m16 8-2.5 6-5.5 2 2-5.5Z" fill="#ec9d7c" stroke="#b26e51" stroke-width="1.3" stroke-linejoin="round"/><circle cx="12" cy="12" r="1.3" fill="#fff"/></svg>',
    decision: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><rect x="1" y="1" width="22" height="22" rx="7" fill="#fff7d9"/><path d="M8.5 14.5a6 6 0 1 1 7 0L15 17H9Z" fill="#ffdf81" stroke="#ac852b" stroke-width="1.5" stroke-linejoin="round"/><path d="M9 19h6m-5 2h4M12 7v5" fill="none" stroke="#ac852b" stroke-width="1.5" stroke-linecap="round"/></svg>',
    log: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><rect x="1" y="1" width="22" height="22" rx="7" fill="#eaf2ff"/><rect x="6" y="4" width="13" height="16" rx="2" fill="#fff" stroke="#6487b3" stroke-width="1.5"/><path d="M5 8h3m-3 4h3m-3 4h3m4-8h4m-4 4h4m-4 4h2" stroke="#6487b3" stroke-width="1.5" stroke-linecap="round"/></svg>',
} as const;

// ── Slash commands ────────────────────────────────────────────────────────────
// One entry per slash command identity (`SlashCommandDef.icon`). Command tables
// must reference these instead of inlining emoji, so a command's icon is always
// reviewable in one place (see packages/llm-ui SlashCommandPlugin).

export const SLASH_ICONS = {
    new:          ACTION_ICONS.add,
    retry:        ACTION_ICONS.refresh,
    continue:     '⏩',
    reedit:       '↩️',
    delete:       '✂️',
    clear:        ACTION_ICONS.delete,
    btw:          '💬',
    shorter:      '📏',
    longer:       '📐',
    simplify:     '💡',
    summarize:    '📝',
    history:      ENTITY_ICONS.history,
    fresh:        '✨',
    fold:         '📁',
    foldAll:      '📂',
    unfoldAll:    '📖',
    top:          '⬆️',
    bottom:       '⬇️',
    nav:          ENTITY_ICONS.nav,
    copy:         ACTION_ICONS.copy,
    export:       ACTION_ICONS.export,
    print:        '🖨️',
    branch:       ENTITY_ICONS.branch,
    branchSwitch: '🔀',
    branchPrev:   '⏮️',
    branchNext:   '⏭️',
    branchList:   '📋',
    branchRename: ACTION_ICONS.edit,
    branchDelete: ACTION_ICONS.delete,
    agent:        ENTITY_ICONS.agent,
    model:        ENTITY_ICONS.model,
    help:         ACTION_ICONS.help,
    skill:        ENTITY_ICONS.skill,
    skills:       ENTITY_ICONS.skill,
    tools:        '🔧',
    read:         '📄',
    grep:         '🔎',
    glob:         ACTION_ICONS.search,
    addDir:       '📁',
    setHome:      '🏠',
    plan:         '🗺️',
    cancel:       '⏹️',
    resume:       '▶️',
    approve:      FEEDBACK_ICONS.success,
    exec:         '⬛',
} as const;

// ── Agent icon picker palette ─────────────────────────────────────────────────

export const AGENT_ICON_PALETTE = [
    '🤖','🔮','💡','🎯','🚀','⚡','🔥','✨',
    '🎨','📝','📊','📈','🔍','🔧','⚙️','🛠️',
    '💻','🖥️','📱','🌐','☁️','🔒','🔑','📡',
    '📚','📖','✏️','🖊️','📌','📎','🗂️','📁',
    '💬','💭','🗨️','👤','👥','🤝','👋','✋',
    '🌟','⭐','🌙','☀️','🌈','🍀','🌸','🌺',
    '🦾','🦿','🕸️','💎','🏆','🎖️','🥇',
] as const;


/** Small outline icons for the shared file toolbar. */
export const VFS_TOOLBAR_ICONS = {
    import: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4"/></svg>',
    export: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3m-4 4 4-4 4 4M4 16v4h16v-4"/></svg>',
} as const;

/** Consistent outline icons for toolbox resource types and purpose groups. */
const toolboxIcon = (shape: string): string => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shape}</svg>`;
/** Consistent outline actions for project navigation and context menus. */
export const PROJECT_ACTION_ICONS = {
    close: toolboxIcon('<path d="m6 6 12 12M6 18 18 6"/>'),
    move: toolboxIcon('<path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v3M3 7v12a2 2 0 0 0 2 2h6M13 17h9m-4-4 4 4-4 4"/>'),
    tags: toolboxIcon('<path d="M3 3h8l10 10-8 8L3 11V3Z"/><circle cx="7" cy="7" r="1"/>'),
    favorite: toolboxIcon('<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9Z"/>'),
    settings: toolboxIcon('<path d="M4 6h16M4 12h16M4 18h16"/><rect x="7" y="4" width="3" height="4" rx="1"/><rect x="14" y="10" width="3" height="4" rx="1"/><rect x="8" y="16" width="3" height="4" rx="1"/>'),
    enter: toolboxIcon('<path d="M10 4H5v16h5M10 12h11m-4-4 4 4-4 4"/>'),
    disconnect: toolboxIcon('<path d="m3 3 18 18M8 3v4m8-4v5M6 8h12v3a6 6 0 0 1-10 4M12 18v4"/>'),
    archive: toolboxIcon('<rect x="3" y="3" width="18" height="5" rx="1"/><path d="M5 8v13h14V8M9 12h6"/>'),
    upload: toolboxIcon('<path d="M12 16V3m-5 5 5-5 5 5M4 16v5h16v-5"/>'),
    download: toolboxIcon('<path d="M12 3v13m-5-5 5 5 5-5M4 17v4h16v-4"/>'),
    warning: toolboxIcon('<path d="m12 3 10 18H2L12 3Z M12 9v5m0 3h.01"/>'),
} as const;

/** Quiet outline controls for conversation content and its composer. */
export const CHAT_ICONS = {
    microphone: toolboxIcon('<rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5 11v1a7 7 0 0 0 14 0v-1M12 19v3m-3 0h6"/>'),
    enqueue: toolboxIcon('<path d="M4 5h10M4 11h10M4 17h6M19 10v10m-4-4 4 4 4-4"/>'),
    camera: toolboxIcon('<path d="M3 7h4l2-3h6l2 3h4v14H3Z"/><circle cx="12" cy="13" r="4"/>'),
    copy: toolboxIcon('<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V3H3v13h5"/>'),
    edit: toolboxIcon('<path d="m15 4 5 5M4 20l5-1L21 7a3.5 3.5 0 0 0-5-5L4 14l-1 7z"/>'),
    delete: toolboxIcon('<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/>'),
    more: toolboxIcon('<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>'),
    chevron: toolboxIcon('<path d="m7 10 5 5 5-5"/>'),
    thinking: toolboxIcon('<path d="M9 18h6m-5 3h4M8 14a6 6 0 1 1 8 0l-1 2H9l-1-2z"/>'),
    search: toolboxIcon('<circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/>'),
} as const;

/** Crisp outline icons for the Calendar workspace. */
export const CALENDAR_ICONS = {
    prev: toolboxIcon('<path d="m15 6-6 6 6 6"/>'),
    next: toolboxIcon('<path d="m9 6 6 6-6 6"/>'),
    location: toolboxIcon('<path d="M12 21s-6-5.3-6-10a6 6 0 1 1 12 0c0 4.7-6 10-6 10Z"/><circle cx="12" cy="11" r="2.2"/>'),
    users: toolboxIcon('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="3.5"/><path d="M22 21v-2a4 4 0 0 0-3-3.8M16 3.2a3.5 3.5 0 0 1 0 6.6"/>'),
    video: toolboxIcon('<rect x="2" y="6" width="14" height="12" rx="2"/><path d="m16 10 6-3v10l-6-3Z"/>'),
    repeat: toolboxIcon('<path d="M17 2l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>'),
    conflict: toolboxIcon('<path d="m12 3 9 16H3L12 3Z"/><path d="M12 9v4.5M12 16.5h.01"/>'),
    focus: toolboxIcon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/><path d="M16.5 3.5 19 6"/>'),
    send: toolboxIcon('<path d="M12 19V5m-6 6 6-6 6 6"/>'),
    external: toolboxIcon('<path d="M14 5h5v5M10 14 19 5M19 14v5H5V5h5"/>'),
} as const;
export const TOOLBOX_ICONS = {
    cells: ENTITY_ICONS.model,
    prompts: toolboxIcon('<path d="M5 3h14v18H5zM8 7h8M8 11h8M8 15h5"/>'),
    providers: toolboxIcon('<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M4 9h16M4 15h16M8 6h.01M8 12h.01M8 18h.01"/>'),
    connections: toolboxIcon('<path d="m10 13 4-4m-6 7-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m2 10a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-1 1"/>'),
    agents: toolboxIcon('<rect x="4" y="7" width="16" height="13" rx="3"/><path d="M12 7V3M9 16h6M8 11h.01M16 11h.01M1 11v5m22-5v5"/>'),
    skills: toolboxIcon('<path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5L12 3z"/>'),
    flows: toolboxIcon('<rect x="9" y="2" width="6" height="5" rx="1"/><rect x="2" y="17" width="6" height="5" rx="1"/><rect x="16" y="17" width="6" height="5" rx="1"/><path d="M12 7v5M5 17v-5h14v5"/>'),
    mcp: toolboxIcon('<path d="M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-12 0V8zm6 9v5"/>'),
    tools: toolboxIcon('<path d="M14 6a5 5 0 0 0-6 6l-5 5a3 3 0 0 0 4 4l5-5a5 5 0 0 0 6-6l-4 3-3-3 3-4z"/>'),
    files: toolboxIcon('<path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>'),
    web: toolboxIcon('<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>'),
    memory: ENTITY_ICONS.llm,
    tasks: toolboxIcon('<rect x="4" y="3" width="16" height="18" rx="2"/><path d="m7 8 1 1 2-2m-3 7 1 1 2-2m3-5h4m-4 6h4"/>'),
    terminal: toolboxIcon('<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m6 8 4 4-4 4m7 0h5"/>'),
    collaboration: toolboxIcon('<path d="M21 11a8 8 0 0 1-8 8H6l-4 3V11a8 8 0 0 1 8-8h3a8 8 0 0 1 8 8zM7 10h10M7 14h6"/>'),
    extensions: toolboxIcon('<path d="M9 3h6v4a3 3 0 1 1 4 4h3v7h-7a3 3 0 1 1-6 0H3v-7h4a3 3 0 1 1 2-4V3z"/>'),
    settings: toolboxIcon('<path d="M4 6h16M4 12h16M4 18h16"/><rect x="7" y="4" width="3" height="4" rx="1"/><rect x="14" y="10" width="3" height="4" rx="1"/><rect x="8" y="16" width="3" height="4" rx="1"/>'),
} as const;

/** Provider lettermarks remain legible on hosts without emoji fonts. */
const providerMark = (label: string): string => `<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><rect x="1" y="1" width="22" height="22" rx="6" fill="currentColor" opacity=".08"/><text x="12" y="16" text-anchor="middle" font-family="sans-serif" font-size="11" font-weight="600" fill="currentColor">${label}</text></svg>`;
export const TOOLBOX_PROVIDER_ICONS: Readonly<Record<string, string>> = {
    anthropic: providerMark('A'), gemini: providerMark('G'), deepseek: providerMark('DS'),
    openai: providerMark('O'), chatgpt: providerMark('GPT'), openrouter: providerMark('OR'), cloudapi: providerMark('C'),
    volcengine: providerMark('V'), 'doubao-speech': providerMark('DB'), codex: TOOLBOX_ICONS.terminal, custom: TOOLBOX_ICONS.providers,
};

const harnessIcon = (label: string, body: string) => ({
    label,
    icon: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="${label}"><title>${label}</title>${body}</svg>`,
});

const NESTOS_ICON = harnessIcon('NestOS',
    '<path d="M12 2.5 20 7v10l-8 4.5L4 17V7z"/><circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none"/><path d="M12 9.8V4.5m1.9 8.6 4.4 2.5m-8.2-2.5-4.4 2.5"/>');

// OpenAI hexagonal knot mark for Codex
const CODEX_ICON = harnessIcon('Codex',
    '<path d="M12 3.2a3.3 3.3 0 0 1 3.1 2.1l4.1 2.4a3.3 3.3 0 0 1 1.4 4.1 3.3 3.3 0 0 1-1.4 4.5l-4.1 2.4A3.3 3.3 0 0 1 12 20.8a3.3 3.3 0 0 1-3.1-2.1l-4.1-2.4a3.3 3.3 0 0 1-1.4-4.1 3.3 3.3 0 0 1 1.4-4.5l4.1-2.4A3.3 3.3 0 0 1 12 3.2Z"/><path d="M12 3.2v5.4l4.7 2.7m3.9-2.2-4.7 2.7v5.4m3.9-1.1-4.7-2.7-4.7 2.7M12 20.8v-5.4l-4.7-2.7m-3.9 2.2 4.7-2.7V6.8m-3.9 1.1 4.7 2.7 4.7-2.7"/>');

// DeepSeek whale silhouette mark for DSHT
const DSHT_ICON = harnessIcon('DSHT',
    '<path d="M3.5 14.5c0-4.2 3.4-7.5 7.8-7.5 2.7 0 4.6 1.3 5.8 3.2.7-1.1 1.8-2.3 3.4-2.5-.6 1.6-.6 3.1 0 4.5.3.7.5 1.4.5 2.2 0 2.9-3.1 5.1-8.5 5.1-5.3 0-9-2-9-5Z"/><circle cx="9.2" cy="12.2" r="1.1" fill="currentColor" stroke="none"/><path d="M11 7c0-1.6-.9-2.8-2.2-3.3M11 7c.8-1.4 1.9-2.2 3.2-2.4"/>');

// Anthropic Claude starburst mark
const CLAUDE_ICON = harnessIcon('Claude Code',
    '<path d="M12 2.5v19M2.5 12h19M5.3 5.3l13.4 13.4M18.7 5.3 5.3 18.7" stroke-width="2.1"/>');

// Google Antigravity floating A-prism + orbit arc mark
const AGY_ICON = harnessIcon('Antigravity',
    '<path d="M12 3.5 4.8 18.5c-.4.8.5 1.6 1.3 1.2l4.1-2.2a3.8 3.8 0 0 1 3.6 0l4.1 2.2c.8.4 1.7-.4 1.3-1.2L12 3.5Z"/><path d="M8.5 13.8a5.8 5.8 0 0 1 7 0"/>');

const HARNESS_MARKS: Readonly<Record<string, {label: string; icon: string}>> = {
    nestos: NESTOS_ICON, codex: CODEX_ICON, dsht: DSHT_ICON, dsh: DSHT_ICON,
    claude: CLAUDE_ICON, 'claude-code': CLAUDE_ICON, claudecode: CLAUDE_ICON,
    agy: AGY_ICON, antigravity: AGY_ICON,
};
/** Provider-declared kinds choose a visual mark; unknown kinds retain a readable label. */
export function harnessPresentation(kind: string, profileId?: string): {label: string; icon: string} {
    const key = kind.toLowerCase();
    const source = Object.hasOwn(HARNESS_MARKS, key) ? HARNESS_MARKS[key]! : {label: kind, icon: TOOLBOX_ICONS.terminal};
    return profileId && profileId !== kind ? {...source, label: `${source.label} · ${profileId}`} : source;
}

/** Shared choices for entity configuration icon pickers. */
export const SETTINGS_ICON_CHOICES = [
    '📝', '📄', '📋', '✅', '❌', '⚡', '🔥', '⭐', '💡', '🔧',
    '⚙️', '🔌', '🌐', '🖥️', '📱', '🤖', '🎯', '🚀', '💎', '🔑',
    '🏷️', '📌', '📊', '📈', '🛠️', '🧩', '🔍', '🎨', '🧪', '🔬',
    '⚗️', '📡', '🗂️', '🔔', '🎵', '🏗️', '📦', '🧲', '🎪', ENTITY_ICONS.llm,
    '💬', '📢', '🔗', '🛡️', '🎮', '📐', '🧮', '🔋', '💊', '🐍',
] as const;
