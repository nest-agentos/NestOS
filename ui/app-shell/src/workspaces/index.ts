/**
 * @file ui/app-shell/src/workspaces/index.ts
 *
 * Pre-defined workspace configs shared across all apps.
 * Import whichever you need and spread-override any field that differs.
 *
 * @example
 *   import { WS_CHAT, WS_AGENTS } from '@nestos/app-shell';
 *   const WORKSPACES = [
 *     WS_CHAT,
 *     { ...WS_AGENTS, mentionScope: ['agents', 'notes'] },
 *   ];
 */

import { t } from '@nestos/common';
import { createEntertainmentWorkspace } from '@nestos/entertainment-ui';
import type { WorkspaceConfig } from '../types';
import {SETTINGS_UI_SCOPE} from '../persistence/documents';

export const WS_SETTINGS: WorkspaceConfig = {
    elementId: SETTINGS_UI_SCOPE,
    workspaceName: 'settings_root',
    slug: 'settings',
    type: 'settings',
    title: 'Settings',
    supportedFileTypes: [],
    syncEnabled: false,
    readOnly: true,
    aiEnabled: false,
    mentionAble: false,
};

export const WS_WORKBENCH: WorkspaceConfig = {
    elementId: 'llm-workspace',
    workspaceName: 'chats',
    slug: 'workbench',
    type: 'chat',
    title: 'Workbench',
    supportedFileTypes: [],
    syncEnabled: true,
    mentionScope: ['*'],
    mentionAble: true,
    plugins: [],
    aiEnabled: false,
};

/** Compatibility export for hosts using the historical workspace constant. */
export const WS_CHAT = WS_WORKBENCH;

export const WS_AGENTS: WorkspaceConfig = {
    elementId: 'agent-workspace',
    workspaceName: 'agents',
    slug: 'agents',
    type: 'agent',
    title: 'Agents',
    supportedFileTypes: ['agent'],
    syncEnabled: true,
    isSystem: true,
    plugins: ['core:titlebar'],
    // Conservative default — apps extend with their reachable modules
    mentionScope: ['agents'],
    mentionAble: false,
    aiEnabled: false,
};

export const WS_NOTES: WorkspaceConfig = {
    elementId: 'notes-workspace',
    workspaceName: 'notes',
    slug: 'notes',
    type: 'standard',
    title: 'Notes',
    supportedFileTypes: ['mind'],
    syncEnabled: true,
    mentionAble: true,
    aiEnabled: true,
    // Spaced-repetition clozes ship enabled for notes only; other workspaces keep plain editing.
    plugins: ['cloze:cloze'],
};

export const WS_PROJECTS: WorkspaceConfig = {
    elementId: 'project-workspace',
    workspaceName: 'projects',
    slug: 'projects',
    type: 'standard',
    title: 'Projects',
    supportedFileTypes: ['project'],
    syncEnabled: true,
    mentionAble: true,
    aiEnabled: true,
};

export const WS_EMAILS: WorkspaceConfig = {
    elementId: 'email-workspace',
    workspaceName: 'emails',
    slug: 'emails',
    type: 'mail',
    title: 'Mail',
    supportedFileTypes: ['email'],
    syncEnabled: true,
    mentionAble: true,
    aiEnabled: true,
};

/** Calendar has its own views; event archives remain ordinary workspace files. */
export const WS_CALENDAR: WorkspaceConfig = {
    elementId: 'calendar-workspace', workspaceName: 'calendar', slug: 'calendar', type: 'calendar',
    title: 'Calendar', supportedFileTypes: [], syncEnabled: true, mentionAble: false, aiEnabled: false,
};

/** Skills workspace — VFSUIShell list backed by SkillsEngine + SkillSettingsEditor (form-only). */
export const WS_SKILLS: WorkspaceConfig = {
    elementId:        'skills-workspace',
    workspaceName:       'skills',
    slug:             'skills',
    type:             'skills',   // handled by SkillsWorkspaceStrategy in bootstrap.ts
    title:            'Skills',
    supportedFileTypes: [],
    syncEnabled:      false,
    readOnly:         false,
    mentionAble:      false,
    aiEnabled:        false,
};

/** Workflows workspace — standalone FlowsEditor (design surface) backed by the flows VFS module. */
export const WS_FLOWS: WorkspaceConfig = {
    elementId:        'flows-workspace',
    workspaceName:       'flows',
    slug:             'flows',
    type:             'flows',   // handled by FactoryWorkspaceStrategy (flowsFactory + FlowEngine)
    title:            'Workflows',
    supportedFileTypes: ['flow'],
    syncEnabled:      false,
    // Editable sidebar: list / rename / delete .flow files. The FlowsEditor
    // "New Flow" button creates a workflow with a valid id (vs. the VFS "+"
    // button which creates a template file with an empty id).
    readOnly:         false,
    mentionAble:      false,
    aiEnabled:        false,
};

export const WS_PRIVATE: WorkspaceConfig = {
    elementId: 'private-workspace',
    workspaceName: 'private',
    slug: 'private',
    type: 'standard',
    title: 'Private Notes',
    supportedFileTypes: ['private'],
    syncEnabled: false,
    isProtected: true,
    mentionScope: [],
    mentionAble: true,
    aiEnabled: true,
};

/**
 * Local filesystem workspace — primary entry point for desktop apps.
 * Backend wiring (LocalFSBackend, driver) is the app's responsibility.
 */
export const WS_HOME: WorkspaceConfig = {
    elementId: 'home-workspace',
    workspaceName: 'home',
    slug: 'files',
    type: 'standard',
    title: 'Files',
    supportedFileTypes: ['markdown', 'mind', 'project', 'email', 'private'],
    syncEnabled: false,
    mentionAble: true,
    aiEnabled: true,
    showFileExtensions: true,   // external FS: show full filenames with extensions
};

/**
 * Factory for dynamically-mounted local directory workspaces.
 * Each mount gets a unique id (e.g. 'mnt_1234567890') and its own VFS module.
 * Backend wiring is the caller's responsibility.
 */
export function createWsMount(id: string, label: string, files: import('@nestos/vfs-core').FileSystemContext): WorkspaceConfig {
    return {
        files,
        elementId: `${id}-workspace`,
        workspaceName: id,
        slug: id,
        type: 'standard',
        title: label,
        supportedFileTypes: ['markdown'],
        syncEnabled: false,
        mentionAble: false,
        aiEnabled: true,
        showFileExtensions: true,   // external FS mount: show full filenames with extensions
    };
}

/** Shared management surface for reusable AI resources and their capability sources. */
export const WS_TOOLBOX: WorkspaceConfig = {
    elementId: 'toolbox-workspace', workspaceName: 'toolbox', slug: 'toolbox', type: 'toolbox',
    title: 'Toolbox', supportedFileTypes: [], syncEnabled: false, readOnly: false, mentionAble: false, aiEnabled: false,
};

export const WS_ENTERTAINMENT: WorkspaceConfig = createEntertainmentWorkspace(() => t('application.entertainment'));

/** User-owned personal context management. */
export const WS_TWIN: WorkspaceConfig = {
    elementId: 'twin-workspace', workspaceName: 'digital-twin', slug: 'twin', type: 'twin',
    title: 'Digital twin', supportedFileTypes: [], syncEnabled: false, readOnly: false, mentionAble: false, aiEnabled: false,
};

/** User-owned planning and execution coordination. */
export const WS_KANBAN: WorkspaceConfig = {
    elementId: 'kanban-workspace', workspaceName: 'kanban', slug: 'kanban', type: 'kanban',
    title: 'Kanban', supportedFileTypes: [], syncEnabled: false, readOnly: false, mentionAble: false, aiEnabled: false,
};

/** Host-level superadmin entry for authorized resource discovery, proposals, and schedules. */
export const WS_SUPERADMIN: WorkspaceConfig = {
    elementId: 'superadmin-workspace', workspaceName: 'superadmin', slug: 'superadmin', type: 'superadmin',
    title: 'Superadmin', supportedFileTypes: [], syncEnabled: false, readOnly: false, mentionAble: false, aiEnabled: true,
};
