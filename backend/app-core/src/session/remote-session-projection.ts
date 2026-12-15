import type {BrowserReadContext} from './browser-read-context';
import { ACTION_ICONS, ENTITY_ICONS, harnessPresentation, harnessSessionDisplayTitle, t } from '@nestos/common';
import { FSError, type FSNode } from '@nestos/vfs-core';
import {archivedSessionDeletionKey} from '@nestos/llm-session';
import type { SessionFolder } from '@nestos/llm-session/contracts';
import type { HarnessClient, HarnessSession, HarnessProfile } from '@nestos/cells-driver';
import { harnessArchiveAllowed } from '@nestos/cells-driver';
import type { ProjectService } from '@nestos/app-contracts/services';
import { reportRemoteFailure } from '../projects/remote-diagnostics';
import { remoteSessionPath, resolveBrowserTarget, type BrowserTarget } from './browser-routes';
import type { ProjectRemoteMount } from '../projects/remote-mounts';
import {sessionFamilies} from '../projects/session-family';
import {compareConversations, type ConversationSource} from '../projects/conversation-page';
import {nativeSessionDeletion} from './native-session-delete-policy';
type Target = Extract<BrowserTarget, {kind: 'remote'}>;
interface TimelineOptions {groupFamilies?: boolean; includeControls?: boolean; signal?: AbortSignal; archived?: boolean; hidden?: ReadonlySet<string>}

/** Only a complete project root binding can expose native conversation profiles. */
export function remoteSessionRootPath(project: SessionFolder, mounts: readonly ProjectRemoteMount[]): string | undefined {
    return project.project && mounts.some(mount => mount.at === '/' && mount.connectionId && mount.serverProjectId)
        ? remoteSessionPath(project.path) : undefined;
}

export class RemoteSessionProjection {
    constructor(private readonly projects?: ProjectService, private readonly reads?: Pick<BrowserReadContext, 'project' | 'loadFavorites'>,
        private readonly pendingDeletion?: (projectId: string) => Promise<ReadonlySet<string>>) {}
    private node(path: string, title: string, directory: boolean, times?: Pick<HarnessSession, 'createdAt' | 'updatedAt'>): FSNode {
        const index = path.lastIndexOf('/');
        const base = {path, name: path.slice(index + 1), parentPath: path.slice(0, index), createdAt: times?.createdAt ?? 0, modifiedAt: times?.updatedAt ?? 0,
            version: 1, tags: [], icon: ENTITY_ICONS.remoteSession, metadata: {title, _fileDetails: false, _readOnly: true, _showAll: true, remoteHarness: true}};
        return directory ? {...base, type: 'directory'} : {...base, type: 'file', size: 0};
    }
    private sessionNode(path: string, session: HarnessSession, favorite = false, management?: {rename: boolean; archive: boolean; unarchive: boolean}): FSNode {
        const node = this.node(path, harnessSessionDisplayTitle(session).trim() || t('harness.untitledSession'), false, session);
        const target = resolveBrowserTarget(path), archived = target.kind === 'remote' && !!target.archived;
        return {...node, ...(archived && {icon: ACTION_ICONS.archive}), metadata: {...node.metadata, remoteArchived: archived,
            remoteStatus: session.status, remoteStatusDetails: session.statusDetails,
            remoteLastResult: session.lastTurnResult, remoteOwned: session.owned, remoteParentSessionId: session.parentSessionId,
            remoteBranchName: session.branchName, remoteSubagent: session.subagent, _favorite: favorite, nativeManagement: management, remoteObservedAt: session.status ? Date.now() : undefined}};
    }
    async root(folder: string, known?: SessionFolder | null): Promise<FSNode[]> {
        const project = known === undefined ? await this.projects?.forFolder(folder) : known;
        const root = project?.project && project.path === folder
            ? remoteSessionRootPath(project, this.projects?.remoteMounts?.list(project.project.id) ?? []) : undefined;
        const node = root && this.node(root, t('harness.remoteSessions'), true);
        return node ? [{ ...node, metadata: { ...node.metadata, navigationTransparent: true } }] : [];
    }
    private sourced(node: FSNode, profile: HarnessProfile): FSNode {
        const source = harnessPresentation(profile.kind, profile.id);
        const archived = node.metadata.remoteArchived === true;
        return {...node, icon: archived ? node.icon : source.icon, metadata: {...node.metadata, harnessKind: profile.kind,
            harnessLabel: source.label, harnessProfileId: profile.id, navigationDescription: archived ? t('harness.archived') : source.label}};
    }
    async timeline(project: SessionFolder & {project: {id: string}}, agentId?: string, limit = 51,
        options: TimelineOptions = {}): Promise<{sources: ConversationSource[]; close(): Promise<void>}> {
        const remote = this.projects?.remoteMounts, root = remote?.list(project.project.id).find(mount => mount.at === '/');
        if (!remote || !remoteSessionRootPath(project, remote.list(project.project.id)) || !root) return {sources: [], async close() {}};
        let filterProfile: string | undefined;
        if (agentId) {
            let target: unknown;
            try {target = agentId.startsWith('remote:') ? JSON.parse(decodeURIComponent(agentId.slice(7))) : null;} catch {target = null;}
            if (!Array.isArray(target) || ![2, 3].includes(target.length) || target[0] !== root.connectionId
                || target.some(id => typeof id !== 'string' || !id) || target.length === 3 && target[1] !== root.serverProjectId)
                return {sources: [], async close() {}};
            filterProfile = target[target.length - 1] as string;
        }
        let client: HarnessClient | undefined;
        const {includeControls = true, signal} = options, request = {timeoutMs: 3000, signal};
        try {
            signal?.throwIfAborted();
            client = await remote.projectHarness(project.project.id, request);
            const [available, hidden] = await Promise.all([client.profiles(request),
                options.archived ? this.pendingDeletion?.(project.project.id) : undefined]);
            const profiles = available.profiles.filter(profile => profile.projectRuntime && (!filterProfile || profile.id === filterProfile || profile.aliases?.includes(filterProfile)));
            if (includeControls && root.serverId) await (this.reads?.loadFavorites(project.project.id) ?? this.projects!.favorites.list(project.project.id));
            const active = client;
            const sources = profiles.filter(profile => profile.capabilities.history)
                .map(profile => ({id: 'remote:' + profile.id,
                    read: (cursor?: string) => this.timelinePage(active, project, root, profile, cursor, {...options, limit: hidden?.size ? 100 : limit, hidden})}));
            return {sources, close: () => active.close()};
        } catch (error) {
            await client?.close(); reportRemoteFailure(error, {stage: 'session-list', projectId: project.project.id});
            return {sources: [{id: 'remote', async read() {throw error;}}], async close() {}};
        }
    }
    private async timelinePage(client: HarnessClient, project: SessionFolder & {project: {id: string}},
        root: ProjectRemoteMount, profile: HarnessProfile, cursor: string | undefined,
        {limit, includeControls = true, signal, archived = false, hidden, groupFamilies}: TimelineOptions & {limit: number}) {
        try {
            const page = await client.list(profile.id, {cursor, limit, ...(archived ? {archived: true} : {})}, {timeoutMs: 3000, signal});
            const visible = page.sessions.filter(session => !hidden?.has(archivedSessionDeletionKey(profile.id, session.id)));
            const nodes = visible.map(session => this.sourced(this.sessionNode(remoteSessionPath(project.path, profile.id, session.id, archived), session,
                includeControls && this.favorite(project.project.id, root, profile.id, session.id),
                includeControls ? this.management(profile, root, session, archived) : undefined), profile));
            return {nodes: groupFamilies ? groupNativePage(visible, nodes) : nodes, nextCursor: page.nextCursor ?? undefined};
        } catch (error) {reportRemoteFailure(error, {stage: 'session-list', projectId: project.project.id, profileId: profile.id}); throw error;}
    }
    async list(path: string, target: Target): Promise<FSNode[]> {
        const project = await (this.reads?.project(target.folder) ?? this.projects?.forFolder(target.folder)), remote = this.projects?.remoteMounts;
        if (!remote || !project || project.path !== target.folder) throw new FSError('ENOENT', 'Remote project unavailable');
        if (target.nativeSessionId || target.draft) return [];
        let client: import('@nestos/cells-driver').HarnessClient | undefined;
        try {
            client = await remote.projectHarness(project.project.id, {timeoutMs: 3000});
            const profiles = (await client.profiles({timeoutMs: 3000})).profiles.filter(p => p.projectRuntime && (p.capabilities.history || p.capabilities.create));
            if (!target.profileId) return profiles.map(p => this.node(remoteSessionPath(target.folder, p.id), p.kind === p.id ? p.id : `${p.kind} · ${p.id}`, true));
            const profile = profiles.find(p => p.id === target.profileId || p.aliases?.includes(target.profileId!));
            if (!profile) throw new FSError('ENOENT', 'Remote profile unavailable');
            const [page, hidden] = await Promise.all([
                profile.capabilities.history ? client.list(profile.id, {cursor: target.cursor, ...(target.archived ? {archived: true} : {})}, {timeoutMs: 3000}) : {sessions: [], nextCursor: null},
                target.archived ? this.pendingDeletion?.(project.project.id) : undefined,
            ]);
            const visible = page.sessions.filter(session => !hidden?.has(archivedSessionDeletionKey(profile.id, session.id)));
            const root = remote.list(project.project.id).find(m => m.at === '/')!;
            if (root.serverId) await (this.reads?.loadFavorites(project.project.id) ?? this.projects?.favorites?.list(project.project.id));
            return [ ...(profile.capabilities.create && (profile.projectCapabilities?.sessionControl ?? root.access === 'rw') && !target.cursor && !target.archived ? [this.node(path + '/@new', t('harness.create'), false)] : []),
                ...(profile.capabilities.history && !target.cursor && !target.archived ? [this.node(path + '/@archived', t('harness.archivedSessions'), true)] : []),
                ...visible.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id))
                    .map(s => this.sourced(this.sessionNode(path + '/' + encodeURIComponent(s.id), s, [profile.id, ...(profile.aliases ?? [])].some(id => this.favorite(project.project.id, root, id, s.id)),
                        this.management(profile, root, s, target.archived)), profile)),
                ...(page.nextCursor ? [this.node(path + '/@page:' + encodeURIComponent(page.nextCursor), t('harness.more'), true)] : []) ];
        } catch (error) {
            reportRemoteFailure(error, {stage: 'session-list', projectId: project.project.id, profileId: target.profileId});
            const node = this.node(path + '/unavailable', t('harness.disconnected'), false);
            return [{...node, metadata: {...node.metadata, _disabled: true}}];
        } finally { await client?.close(); }
    }
    async stat(path: string, target: Target): Promise<FSNode | null> {
        if (!target.profileId) return (await this.root(target.folder))[0] ?? null;
        if (!target.nativeSessionId) return this.node(path, target.draft ? t('harness.create') : target.cursor ? t('harness.more') : target.archived ? t('harness.archivedSessions') : target.profileId, !target.draft);
        const project = await (this.reads?.project(target.folder) ?? this.projects?.forFolder(target.folder)), remote = this.projects?.remoteMounts;
        if (!remote || !project || project.path !== target.folder) return null;
        const client = await remote.projectHarness(project.project.id, {timeoutMs: 3000});
        try { const history = await (client.inspect ? client.inspect(target.profileId, target.nativeSessionId, {timeoutMs: 3000}) : client.read(target.profileId, target.nativeSessionId, {timeoutMs: 3000}));
            const root = remote.list(project.project.id).find(m => m.at === '/')!;
            if (root.serverId) await (this.reads?.loadFavorites(project.project.id) ?? this.projects?.favorites?.list(project.project.id));
            const profile = (await client.profiles({timeoutMs: 3000})).profiles.find(profile => profile.id === target.profileId || profile.aliases?.includes(target.profileId!));
            const node = this.sessionNode(path, history.session, this.favorite(project.project.id, root, target.profileId, target.nativeSessionId),
                profile && this.management(profile, root, history.session, target.archived));
            return profile ? this.sourced(node, profile) : node;
        } finally { await client.close(); }
    }
    private management(profile: HarnessProfile, root: ProjectRemoteMount, session: HarnessSession, archived = false) {
        const caps = profile.capabilities;
        if (!(profile.projectCapabilities?.sessionControl ?? root.access === 'rw') || !caps.rename && !caps.archive && !caps.unarchive && !caps.delete) return;
        const deletion = nativeSessionDeletion(profile.kind, {...session, archived: session.archived ?? archived});
        return {delete: !!caps.delete && deletion === 'available', deleteRequiresArchive: !!caps.delete && deletion === 'archive-required',
            rename: !!caps.rename, archive: !archived && !!caps.archive, archiveDisabled: !harnessArchiveAllowed(session), unarchive: archived && !!caps.unarchive};
    }
    private favorite(projectId: string, root: ProjectRemoteMount, profileId: string, sessionId: string): boolean {
        return !!root.serverId && !!root.connectionId && !!root.serverProjectId && !!this.projects?.favorites.has(projectId,
            {kind: 'remote-session', connectionId: root.connectionId, serverId: root.serverId, serverProjectId: root.serverProjectId, profileId, sessionId});
    }
}


/** Keep one authorized profile page together before merging it with other sources. */
function groupNativePage(sessions: HarnessSession[], nodes: FSNode[]): FSNode[] {
    const members = sessions.map((session, index) => ({id: session.id, node: nodes[index]!,
        parentSessionId: session.subagent?.parentSessionId || session.parentSessionId}));
    return [...sessionFamilies(members)].map(([id, family]) => {
        const root = family.find(member => member.id === id)!.node;
        if (family.length === 1) return root;
        const familyChildren = family.filter(member => member.id !== id).map(member => member.node);
        const modifiedAt = Math.max(root.modifiedAt, ...familyChildren.map(child => child.modifiedAt));
        return {...root, modifiedAt, metadata: {...root.metadata, familyChildren}};
    }).sort(compareConversations);
}
