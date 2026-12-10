import { CHAT_ICONS, harnessPresentation, t } from '@nestos/common';
import { PROJECT_CONVERSATION_PAGE_SIZE, PROJECT_SIDEBAR_PREVIEW_LIMIT, projectConversationsPath, projectConversationEntryPath, remoteSessionPath, resolveBrowserTarget, type BrowserTarget } from '@nestos/app-contracts';
import type { FSNode } from '@nestos/vfs-core';
import type { RemoteSessionProjection } from '../session/remote-session-projection';
import { readConversationPage, type ConversationSource } from './conversation-page';
import { FSError } from '@nestos/vfs-core';

function aliasNode(directory: string, node: FSNode): FSNode {
    return {...node, path: projectConversationEntryPath(directory, node.path), parentPath: directory,
        name: '@entry:' + encodeURIComponent(node.path), metadata: {...node.metadata, navigationTarget: node.path}};
}
function archiveDirectory(node: FSNode): boolean {
    const target = resolveBrowserTarget(String(node.metadata.navigationTarget ?? node.path));
    return target.kind === 'remote' && !!target.archived && !target.nativeSessionId && !target.cursor;
}
function unavailableNode(folder: string, source: string): FSNode {
    const node = conversationDirectoryNode(folder);
    return {...node, path: remoteSessionPath(folder, source === 'remote' ? undefined : source.replace(/^remote:/, '')), type: 'file', size: 0,
        metadata: {...node.metadata, title: t('project.sourceUnavailable', {name: harnessPresentation(source.replace(/^remote:/, '')).label}), _disabled: true}};
}
function continuationNode(directory: string, target: Extract<BrowserTarget, {kind: 'project-conversations'}>, cursor: string): FSNode {
    const node = conversationDirectoryNode(target.folder);
    if (target.recent) return aliasNode(directory, {...node, metadata: {...node.metadata, title: t('project.moreConversations'), conversationMore: true}});
    const path = directory + '/@page:' + encodeURIComponent(cursor);
    return {...node, path, name: path.slice(path.lastIndexOf('/') + 1), parentPath: directory,
        metadata: {...node.metadata, title: t('harness.more'), conversationMore: true, navigationTarget: projectConversationsPath(target.folder, {cursor})}};
}

export function conversationDirectoryNode(folder: string, recent = false, cursor?: string): FSNode {
    const path = projectConversationsPath(folder, {recent, cursor});
    return {path, name: path.slice(path.lastIndexOf('/') + 1), parentPath: path.slice(0, path.lastIndexOf('/')), type: 'directory',
        createdAt: 0, modifiedAt: 0, version: 1, tags: [], icon: CHAT_ICONS.more,
        metadata: {title: t('project.conversations'), _readOnly: true, _fixedEntry: true, _showAll: true, _fileDetails: false,
            ...(recent ? {navigationTransparent: true, directoryPath: projectConversationsPath(folder)} : {})}};
}
export function conversationNavigationNodes(folder: string): FSNode[] {
    const full = conversationDirectoryNode(folder);
    return [conversationDirectoryNode(folder, true), {...full, metadata: {...full.metadata, navigationHidden: true}}];
}

/** Derive the sidebar window from an already requested full page, keeping canonical identities. */
export function recentConversationPreview(folder: string, nodes: FSNode[]): FSNode[] {
    const directory = projectConversationsPath(folder, {recent: true});
    const sessions = nodes.filter(node => {
        if (node.metadata.familyChild === true) return false;
        if (node.metadata._disabled || node.metadata.conversationMore) return false;
        const target = resolveBrowserTarget(String(node.metadata.navigationTarget ?? node.path));
        return target.kind === 'session' || target.kind === 'remote' && !!target.nativeSessionId;
    });
    const roots = sessions.slice(0, PROJECT_SIDEBAR_PREVIEW_LIMIT);
    const rootPaths = new Set(roots.map(node => String(node.metadata.navigationTarget ?? node.path)));
    const children = nodes.filter(node => node.metadata.familyChild === true && typeof node.metadata.familyRootPath === 'string'
        && rootPaths.has(node.metadata.familyRootPath));
    const preview = [...roots, ...children, ...nodes.filter(archiveDirectory)].map(node => aliasNode(directory,
        {...node, path: String(node.metadata.navigationTarget ?? node.path)}));
    for (const node of nodes.filter(node => node.metadata._disabled))
        preview.push(aliasNode(directory, {...node, path: String(node.metadata.navigationTarget ?? node.path)}));
    if (sessions.length > PROJECT_SIDEBAR_PREVIEW_LIMIT || nodes.some(node => node.metadata.conversationMore))
        preview.push(continuationNode(directory, {kind: 'project-conversations', folder, recent: true}, ''));
    return preview;
}

export async function conversationDirectory(directory: string, target: Extract<BrowserTarget, {kind: 'project-conversations'}>,
    local: ConversationSource[], remote: () => ReturnType<RemoteSessionProjection['timeline']>, agentId?: string, folders: FSNode[] = []): Promise<FSNode[]> {
    const timeline = await remote();
    try {
        const page = await readConversationPage([...local, ...timeline.sources], filteredCursor(target.cursor, agentId), target.recent ? PROJECT_SIDEBAR_PREVIEW_LIMIT : PROJECT_CONVERSATION_PAGE_SIZE);
        const errors = page.errors.map(({source}) => unavailableNode(target.folder, source));
        const actions = timeline.actions.filter(action => target.recent ? archiveDirectory(action) : !action.path.endsWith('/@new'));
        const nodes = [...folders, ...actions, ...page.nodes.flatMap(expandFamily), ...errors].map(node => aliasNode(directory, node));
        if (page.cursor) nodes.push(continuationNode(directory, target, agentId ? JSON.stringify({agentId, cursor: page.cursor}) : page.cursor));
        return nodes;
    } finally {await timeline.close();}
}

function expandFamily(node: FSNode): FSNode[] {
    const {familyChildren, ...metadata} = node.metadata;
    if (!Array.isArray(familyChildren)) return [node];
    return [{...node, metadata}, ...(familyChildren as FSNode[]).map(child => ({...child,
        metadata: {...child.metadata, familyChild: true, familyRootPath: node.path}}))];
}
function filteredCursor(cursor?: string, agentId?: string): string | undefined {
    if (!cursor || !agentId) return cursor;
    let value: {agentId?: unknown; cursor?: unknown};
    try {value = JSON.parse(cursor);} catch {throw new FSError('EINVAL', 'Invalid filtered conversation cursor');}
    if (value.agentId !== agentId || typeof value.cursor !== 'string') throw new FSError('EINVAL', 'Conversation filter changed; reopen the conversation list');
    return value.cursor;
}
