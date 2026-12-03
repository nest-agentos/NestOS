import {createModuleLogger, ENTITY_ICONS, randomUUID} from '@nestos/common';
import {resolveBrowserTarget} from '@nestos/app-contracts';
import type {VFSNodeUI} from '@nestos/vfs-ui';

const logger = createModuleLogger('session-tree');

interface SessionRow {
    id: string;
    custom: Record<string, unknown>;
}

function subagent(custom: SessionRow['custom']) {
    return custom.remoteSubagent as {parentSessionId?: string; nickname?: string | null} | null | undefined;
}

function sessionKeys({id, custom}: SessionRow): {key: string; parent?: string} | undefined {
    try {
        const target = resolveBrowserTarget(id);
        if (target.kind === 'session') return identity(['local'], target.sessionId, custom.parentSessionId);
        if (target.kind === 'remote' && target.nativeSessionId) {
            const scope = ['remote', target.folder, target.profileId, !!target.archived];
            return identity(scope, target.nativeSessionId, subagent(custom)?.parentSessionId || custom.remoteParentSessionId);
        }
    } catch { /* Non-session entries are not grouped. */ }
}

function identity(scope: unknown[], id: string, parent: unknown) {
    return {key: JSON.stringify([...scope, id]),
        parent: typeof parent === 'string' && parent && parent !== id ? JSON.stringify([...scope, parent]) : undefined};
}

/** Resolve only relationships whose endpoints belong to this view. */
export function visibleSessionParents(rows: SessionRow[]): Map<string, string> {
    const keys = rows.flatMap(row => {
        const keys = sessionKeys(row);
        return keys ? [{id: row.id, ...keys}] : [];
    });
    const byKey = new Map(keys.map(row => [row.key, row.id]));
    const parents = new Map<string, string>();
    for (const {id, parent} of keys) {
        const parentId = parent && byKey.get(parent);
        if (parentId) parents.set(id, parentId);
    }
    if (parents.size) {
        const started = performance.now();
        const cycles = removeCycles(parents);
        if (cycles) logger.warn('session.tree.project', {operationId: randomUUID(), stage: 'resolve-parents',
            result: 'recovered', code: 'SESSION_PARENT_CYCLE', cycles, durationMs: Math.round(performance.now() - started)});
    }
    return parents;
}

function removeCycles(parents: Map<string, string>): number {
    let cycles = 0;
    const checked = new Set<string>();
    for (const id of parents.keys()) {
        const path = new Set<string>();
        let current: string | undefined = id;
        while (current && !checked.has(current) && !path.has(current)) {
            path.add(current);
            current = parents.get(current);
        }
        if (current && path.has(current)) {
            parents.delete(current);
            cycles++;
        }
        for (const member of path) checked.add(member);
    }
    return cycles;
}

export function nestedSessionTitle(custom: SessionRow['custom'], title: string, parentTitle: string): string {
    const nickname = subagent(custom)?.nickname?.trim();
    if (nickname) return nickname;
    const prefix = parentTitle.trim();
    if (!prefix) return title;
    const stripped = title.startsWith(ENTITY_ICONS.subagent) ? title.slice(ENTITY_ICONS.subagent.length).trimStart() : title;
    for (const sep of [' · ', '· ', ' - ', ': ', '：']) {
        if (stripped.startsWith(prefix + sep)) return stripped.slice(prefix.length + sep.length).trim() || title;
    }
    return title;
}

function asGroupedChild(child: VFSNodeUI, parent: VFSNodeUI): VFSNodeUI {
    const title = nestedSessionTitle(child.metadata.custom, child.metadata.title, parent.metadata.title);
    const custom: Record<string, unknown> = {...child.metadata.custom, groupedUnderParent: true};
    if (typeof custom.parentTitle === 'string' && custom.parentTitle) custom.navigationDescription = '';
    return {...child, parentId: parent.id, metadata: {...child.metadata, title, custom}};
}

function attachChildren(item: VFSNodeUI, groups: Map<string, VFSNodeUI[]>): VFSNodeUI {
    const children = groups.get(item.id);
    if (!children?.length) return item;
    const merged = [...(item.children ?? []), ...children.map(child => asGroupedChild(attachChildren(child, groups), item))]
        .sort((a, b) => ((Date.parse(b.metadata.lastModified) || 0) - (Date.parse(a.metadata.lastModified) || 0)) || a.id.localeCompare(b.id));
    return {...item, children: merged};
}

export function groupSiblingSessions(items: VFSNodeUI[]): VFSNodeUI[] {
    if (items.length < 2) return items;
    const parents = visibleSessionParents(items.map(item => ({id: item.id, custom: item.metadata.custom})));
    if (!parents.size) return items;
    const groups = new Map<string, VFSNodeUI[]>();
    for (const item of items) {
        const parent = parents.get(item.id);
        if (!parent) continue;
        const children = groups.get(parent) ?? [];
        children.push(item);
        groups.set(parent, children);
    }
    return items.filter(item => !parents.has(item.id)).map(item => attachChildren(item, groups));
}
