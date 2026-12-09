import { createModuleLogger, randomUUID, t } from '@nestos/common';
import { FSError } from '@nestos/vfs-core';
import type { ConversationManifest, SessionSummary, ISessionRepository, SessionFolder } from '@nestos/llm-session';
import { sessionFamilyRoots } from './session-family';
import {assertProjectSessionFolder, isManagementFolder} from '../superadmin/session-access';

export interface ProjectNavigationSnapshot {
    sessions: readonly SessionSummary[];
    folders: readonly SessionFolder[];
    roots: ReadonlyMap<string, string>;
    pending: readonly { id: string }[];
}
type SessionOrganizationStore = Pick<ISessionRepository, 'list' | 'listSummaries' | 'listFolders' | 'pendingSessionDeletions' | 'getManifest' | 'updateManifest' | 'createSession'>;
const log = createModuleLogger('project-sessions');

/** Organization queries and commands; repository transactions remain the write authority. */
export class ProjectSessions {
    constructor(private readonly repository: SessionOrganizationStore,
        private readonly projectFolders: (folders: readonly SessionFolder[]) => Promise<SessionFolder[]> = async folders => [...folders]) {}
    private summaries(): Promise<SessionSummary[]> {
        return this.repository.listSummaries?.() ?? this.repository.list();
    }
    async navigation(options: { includeSessions?: boolean } = {}): Promise<ProjectNavigationSnapshot> {
        const [sessions, folders, pending] = await Promise.all([
            options.includeSessions === false ? Promise.resolve([]) : this.summaries(), this.repository.listFolders(), this.repository.pendingSessionDeletions(),
        ]);
        const visible = sessions.filter(session => !isManagementFolder(session.folder));
        return {sessions: visible, folders: (await this.projectFolders(folders)).filter(folder => !isManagementFolder(folder.path)),
            pending, roots: sessionFamilyRoots(visible)};
    }
    async family(id: string): Promise<{ root: string; members: SessionSummary[] }> {
        const snapshot = await this.navigation(), root = snapshot.roots.get(id);
        if (!root) throw new FSError('ENOENT', 'Session not found');
        const members = snapshot.sessions.filter(item => snapshot.roots.get(item.id) === root);
        members.sort((a, b) => a.id === root ? -1 : b.id === root ? 1 : a.createdAt - b.createdAt || a.id.localeCompare(b.id));
        return { root, members };
    }
    async moveCandidates(id: string): Promise<SessionSummary[]> {
        const { sessions, folders, pending } = await this.navigation(), source = sessions.find(item => item.id === id);
        if (!source) throw new FSError('ENOENT', 'Session not found');
        const project = projectFor(folders, source.folder), excluded = new Set([id, ...pending.map(item => item.id)]);
        for (let count = -1; count !== excluded.size;) {
            count = excluded.size;
            for (const item of sessions) if (item.parentSessionId && excluded.has(item.parentSessionId)) excluded.add(item.id);
        }
        return sessions.filter(item => !excluded.has(item.id) && project && projectFor(folders, item.folder) === project);
    }
    async rename(id: string, title: string): Promise<void> {
        assertProjectSessionFolder((await this.repository.getManifest(id)).folder);
        return this.repository.updateManifest(id, {title});
    }
    async archive(id: string, archived: boolean): Promise<void> {
        const operationId = randomUUID(), started = performance.now();
        try {
            const root = await this.repository.getManifest(id);
            assertProjectSessionFolder(root.folder);
            const ids = await this.descendantIds(id);
            const archivedAt = archived ? Date.now() : undefined;
            for (const targetId of ids) {
                if (targetId !== id) assertProjectSessionFolder((await this.repository.getManifest(targetId)).folder);
                await this.repository.updateManifest(targetId, {archivedAt});
            }
            log.info('session.archive', {operationId, sessionId: id, count: ids.length, stage: archived ? 'archive' : 'unarchive', result: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            const code = typeof (error as {code?: unknown})?.code === 'string' ? (error as {code: string}).code : 'SESSION_ARCHIVE_FAILED';
            log.warn('session.archive', {operationId, sessionId: id, stage: archived ? 'archive' : 'unarchive', result: 'failure', code, durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }
    private async descendantIds(rootId: string): Promise<string[]> {
        const summaries = await this.summaries();
        const childrenByParent = new Map<string, string[]>();
        for (const item of summaries) {
            if (!item.parentSessionId) continue;
            const list = childrenByParent.get(item.parentSessionId) ?? [];
            list.push(item.id);
            childrenByParent.set(item.parentSessionId, list);
        }
        const ordered: string[] = [rootId], seen = new Set<string>([rootId]);
        for (let i = 0; i < ordered.length; i++) {
            for (const childId of childrenByParent.get(ordered[i]!) ?? []) {
                if (!seen.has(childId)) { seen.add(childId); ordered.push(childId); }
            }
        }
        return ordered;
    }
    async reparent(id: string, parentSessionId: string | null): Promise<void> {
        const rows = await Promise.all([this.repository.getManifest(id), parentSessionId ? this.repository.getManifest(parentSessionId) : undefined]);
        for (const manifest of rows) assertProjectSessionFolder(manifest?.folder);
        return this.repository.updateManifest(id, {parentSessionId});
    }
    create(title: string, folder: string | null): Promise<string> {
        assertProjectSessionFolder(folder);
        return this.repository.createSession(title, folder);
    }
    async createChild(parentSessionId: string): Promise<string> {
        const parent = await this.repository.getManifest(parentSessionId);
        assertProjectSessionFolder(parent.folder);
        const titles = new Set((await this.summaries()).filter(item => item.folder === parent.folder).map(item => item.title));
        let count = 1; while (titles.has(t('project.childName', { count }))) count++;
        return this.repository.createSession(t('project.childName', { count }), parent.folder, parentSessionId);
    }
    async get(id: string): Promise<ConversationManifest> {
        const manifest = await this.repository.getManifest(id);
        assertProjectSessionFolder(manifest.folder);
        return manifest;
    }
}
function projectFor(folders: readonly SessionFolder[], path?: string | null): string | undefined {
    return folders.filter(item => item.project && path && (path === item.path || path.startsWith(item.path + '/')))
        .sort((a, b) => b.path.length - a.path.length)[0]?.project?.id;
}
