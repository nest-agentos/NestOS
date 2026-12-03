import {ENTITY_ICONS} from '@nestos/common';
import {resolveBrowserTarget} from '@nestos/app-contracts';
import type {VFSNodeUI} from '@nestos/vfs-ui';

interface SubagentMeta {
    nickname?: string | null;
    parentTitle?: string;
}

function sessionKey(item: VFSNodeUI): string | undefined {
    try {
        const target = resolveBrowserTarget(item.id);
        if (target.kind === 'session') return `local:${target.sessionId}`;
        if (target.kind === 'remote' && target.nativeSessionId) {
            return `remote:${target.profileId ?? ''}:${target.nativeSessionId}`;
        }
    } catch { /* Non-session entries are not grouped. */ }
    return undefined;
}

function parentSessionKey(item: VFSNodeUI): string | undefined {
    try {
        const target = resolveBrowserTarget(item.id);
        if (target.kind === 'session') {
            const parentId = item.metadata.custom.parentSessionId;
            return typeof parentId === 'string' && parentId ? `local:${parentId}` : undefined;
        }
        if (target.kind === 'remote' && target.nativeSessionId) {
            const parentId = item.metadata.custom.remoteParentSessionId;
            return typeof parentId === 'string' && parentId ? `remote:${target.profileId ?? ''}:${parentId}` : undefined;
        }
    } catch { /* Ignore non-session entries. */ }
    return undefined;
}

function compactChildTitle(child: VFSNodeUI, parentTitle: string): string {
    const subagent = child.metadata.custom.remoteSubagent as SubagentMeta | null | undefined;
    const nickname = subagent?.nickname?.trim();
    if (nickname) return ENTITY_ICONS.subagent + nickname;
    const raw = child.metadata.title;
    const prefix = parentTitle.trim();
    if (!prefix) return raw;
    for (const sep of [' · ', '· ', ' - ', ': ', '：']) {
        const stripped = raw.startsWith(ENTITY_ICONS.subagent) ? raw.slice(ENTITY_ICONS.subagent.length) : raw;
        if (stripped.startsWith(prefix + sep)) {
            const rest = stripped.slice(prefix.length + sep.length).trim();
            if (rest) return raw.startsWith(ENTITY_ICONS.subagent) ? ENTITY_ICONS.subagent + rest : rest;
        }
    }
    return raw;
}

function asGroupedChild(child: VFSNodeUI, parent: VFSNodeUI): VFSNodeUI {
    const title = compactChildTitle(child, parent.metadata.title);
    const custom: Record<string, unknown> = {...child.metadata.custom, groupedUnderParent: true};
    if (typeof custom.parentTitle === 'string' && custom.parentTitle) custom.navigationDescription = '';
    return {
        ...child,
        parentId: parent.id,
        metadata: {...child.metadata, title, custom},
    };
}

/** Collapse child sessions under their parent session when both appear in the same list. */
export function groupSiblingSessions(items: VFSNodeUI[]): VFSNodeUI[] {
    if (items.length < 2) return items;
    const byKey = new Map<string, VFSNodeUI>();
    for (const item of items) {
        const key = sessionKey(item);
        if (key) byKey.set(key, item);
    }
    if (byKey.size < 2) return items;

    const childrenByParent = new Map<string, VFSNodeUI[]>();
    const groupedIds = new Set<string>();
    for (const item of items) {
        const selfKey = sessionKey(item);
        const parentKey = parentSessionKey(item);
        if (!selfKey || !parentKey || parentKey === selfKey) continue;
        const parent = byKey.get(parentKey);
        if (!parent || parentSessionKey(parent) === selfKey) continue;
        const list = childrenByParent.get(parent.id) ?? [];
        list.push(asGroupedChild(item, parent));
        childrenByParent.set(parent.id, list);
        groupedIds.add(item.id);
    }
    if (groupedIds.size === 0) return items;

    return items
        .filter(item => !groupedIds.has(item.id))
        .map(item => {
            const grouped = childrenByParent.get(item.id);
            if (!grouped?.length) return item;
            const merged = [...(item.children ?? []), ...grouped].sort(
                (a, b) => ((Date.parse(b.metadata.lastModified) || 0) - (Date.parse(a.metadata.lastModified) || 0)) || a.id.localeCompare(b.id)
            );
            return {...item, children: merged};
        });
}
