import {SeqProjectTagStore} from './tags/store';
import {chooseSystemPath} from './system-path-opening';
import {CellsProjectDraftStore} from './drafts/cells-store';
import {navigationFolders, ProjectFolderIndex, RETIRED_PROJECT_PREFIX} from './navigation-folders';
import {LEGACY_LOCAL_PROJECT_NAMES} from '@nestos/app-contracts';
import {SUPERADMIN_PROJECT_ID, SUPERADMIN_PROJECT_PATH} from '@nestos/app-contracts/superadmin';
import {ProjectEnvironmentStore} from './project-environment';
import {PersonalProject} from './personal-project';
import { projectFileSource, projectWorkspaceAccess, projectNavigation } from '@nestos/app-contracts';
import { trackFavoriteFiles } from './favorites/lifecycle';
import { overlappingProjectRoots, projectFileLocation, type ProjectFileRoot } from './file-location';
import { ProjectSessionMoves } from './session-moves';
import { recoverProjectDirectories } from './project-directory-recovery';
import { ProjectRepository, type StoredProject } from './project-repository';
import { ProjectDefaults } from './project-defaults';
import { ProjectFavorites, SeqProjectFavoriteStore } from './favorites';
import {readFavoriteSessionTitles} from './favorites/routes';
import { WORKSPACE_PATH } from '../vfs/workspace-namespace';
import type { ProjectExecutionService } from './execution/service';
import { ProjectDraftStore } from './drafts/store';
import { ProjectDraftService } from './drafts/service';
import {RemoteDraftRecovery} from './drafts/remote-submission';
import type { ManagedProjectAttachment, ProjectNavigationFavorites, ProjectRemoteMountService } from '@nestos/app-contracts/services';
import { ProjectSessions } from './project-sessions';
import { readProjectNavigation } from './navigation-view';
import { createModuleLogger, randomUUID, t } from '@nestos/common';
import { FSError, createFileSystemView, normalizeVirtualPath, type IFileSystem, type OperationOptions } from '@nestos/vfs-core';
import type { ISessionRepository, SessionFolder } from '@nestos/llm-session';
import type { DirectoryMountService } from '@nestos/app-contracts/services';
import type { SessionFilesService } from '@nestos/app-contracts/services';

export type ProjectFolder = SessionFolder & { displayName?: string; protected?: boolean } & { project: NonNullable<SessionFolder['project']> };
interface FolderResolution { project?: ProjectFolder; catalog?: readonly ProjectFolder[] }
export type ProjectFileSource = { kind: 'local'; directory: string } | { kind: 'remote'; reference: string };
const favoritesLog = createModuleLogger('project-favorites');

/** Project identity and file roots survive navigation-folder renames and moves. */
export class ProjectService {
    private fileChangeSink?: (fact: import('@nestos/app-contracts/services').ApplicationEventFact) => Promise<void>;

    setFileChangeSink(sink: NonNullable<ProjectService['fileChangeSink']>): void {this.fileChangeSink = sink;}

    async recordBrowserFileChange(projectId: string | undefined, resourceId: string, action: 'renamed' | 'deleted', nextPath?: string): Promise<void> {
        if (!projectId || !this.fileChangeSink) return;
        const operationId = randomUUID(), started = performance.now();
        try {await this.fileChangeSink({type: 'project.file.changed', resourceId, operationId, projectFile: {projectId, action, nextPath}});}
        catch (error) {
            createModuleLogger('project-file').warn('project.file.change', {operation: 'project.file.' + action, operationId,
                stage: 'journal', result: 'failure', code: (error as {code?: string})?.code ?? 'EVENT_APPEND_FAILED',
                durationMs: performance.now() - started});
        }
    }
    async navigation(request: import('@nestos/app-contracts/services').ProjectNavigationRequest) {
        return readProjectNavigation(this, this.repository, request, await this.defaultProjects.getId());
    }
    async navigationFavorites(): Promise<ProjectNavigationFavorites[]> {
        const operationId = randomUUID(), started = performance.now();
        const projects = this.navigationFromIndex ? this.listNavigation(await this.repository.listFolders()) : await this.list();
        return Promise.all(projects.map(async ({project, path, name, displayName}): Promise<ProjectNavigationFavorites> => {
            const fields = {projectId: project.id, projectName: displayName ?? name, folder: path};
            try {
                const items = await this.favorites.readShortcuts(project.id);
                return {...fields, favorites: await readFavoriteSessionTitles(items, path, this.repository)};
            } catch (error) {
                favoritesLog.warn('favorites.list', {operationId, stage: 'read-favorites', result: 'failure', projectId: project.id,
                    durationMs: performance.now() - started, errorType: error instanceof Error ? error.name : typeof error,
                    code: error instanceof FSError ? error.code : 'FAVORITES_READ_FAILED'});
                return {...fields, error: 'read-failed'};
            }
        }));
    }
    harnessDraftConnection?: (projectId: string, target: import('./harness-draft-connection').DraftHarnessTarget) => Promise<string>;
    execution?: ProjectExecutionService;
    private remote?: ProjectRemoteMountService;
    get remoteMounts(): ProjectRemoteMountService | undefined { return this.remote; }
    set remoteMounts(remote: ProjectRemoteMountService | undefined) {
        this.remote = remote;
        if (remote) remote.rootValidator = async (id, mount) => {
            if (mount.access === 'rw' && !mount.managed && (!mount.connectionId || !remote.connection(mount.connectionId).projects))
                throw new FSError('ECAPABILITY', 'Writable remote projects require the server project protocol');
            await this.assertIndependent(this.remoteCreationCandidates.get(id) ?? await this.get(id), [mount]);
        };
    }
    private startupId?: string;
    private readonly personalProject: PersonalProject;
    private readonly defaultProjects: ProjectDefaults;
    private localCreation: Promise<unknown> = Promise.resolve();
    canViewManagementProject?: () => boolean;
    canOperateManagementProject?: () => boolean;
    private readonly remoteCreationCandidates = new Map<string, ProjectFolder>();
    readonly sessions: ProjectSessions;
    readonly drafts: ProjectDraftService;
    readonly favorites: ProjectFavorites;
    readonly sessionMoves: ProjectSessionMoves;
    private readonly projectRepository: ProjectRepository;
    constructor(private readonly root: IFileSystem, private readonly repository: ISessionRepository,
        private readonly directories: DirectoryMountService, private readonly files: SessionFilesService, initializeDraftExecution?: (sessionId: string) => Promise<void>) {
        this.index = new ProjectFolderIndex(repository);
        this.sessions = new ProjectSessions(repository, folders => this.navigationFolders(folders));
        this.favorites = new ProjectFavorites(new SeqProjectFavoriteStore(root), async projectId => {
            const [sessions, folders] = await Promise.all([(repository.listSummaries?.() ?? repository.list()), repository.listFolders()]);
            const project = folders.find(folder => folder.project?.id === projectId);
            return new Map(sessions.filter(session => project && (session.folder === project.path || session.folder?.startsWith(project.path + '/')))
                .map(session => [session.id, session.title]));
        });
        const remoteDrafts = new RemoteDraftRecovery(root, id => this.remoteMounts?.list(id) ?? [], async (id, target, draftId) => {
            if (!this.remoteMounts?.readConversationRecovery) throw new FSError('ECAPABILITY', 'Remote draft recovery is unavailable');
            return this.remoteMounts.readConversationRecovery(id, target, draftId);
        });
        this.drafts = new ProjectDraftService(id => this.draftStore(id), repository, async () => (await this.list()).filter(item => !this.remoteMounts?.list(item.project.id).some(m => m.at === '/' && m.access !== 'rw')).map(item => item.project.id), async (id, request) => {
            const project = await this.get(id);
            if (project.path === SUPERADMIN_PROJECT_PATH) throw new FSError('EACCES', 'Use management session creation');
            if (request?.harness) {
                if (!this.harnessDraftConnection) throw new FSError('ECAPABILITY', 'Project harness preparation is unavailable');
                return this.harnessDraftConnection(id, request.harness);
            }
            if (project.project.source?.kind === 'remote' || this.remoteMounts?.list(id).some(mount => mount.at === '/'))
                throw new FSError('EACCES', 'Remote project drafts require a remote executor');
        }, (id, record) => remoteDrafts.receipt(id, record), initializeDraftExecution,
            (id, record) => remoteDrafts.assertResettable(id, record));
        this.sessionMoves = new ProjectSessionMoves(root, repository, directories, files, this);
        this.projectRepository = new ProjectRepository(root, directories);
        this.defaultProjects = new ProjectDefaults(root, () => this.list(), replacement => this.createUnique(t(replacement ? 'project.default.replacementName' : 'project.defaultName')),
            project => this.fileSource(project).kind === 'local');
        this.personalProject = new PersonalProject(root, () => this.list(), () => this.create(t('project.defaultName'), null, undefined, 'local'), t('project.defaultName'));
        repository.setFolderDeletionGuard?.(async path => {
            if (path === SUPERADMIN_PROJECT_PATH) throw new FSError('EACCES', t('project.personalProtected'));
            const personal = await this.personal();
            if (personal.path === path || personal.path.startsWith(path.replace(/\/$/, '') + '/'))
                throw new FSError('EACCES', t('project.personalProtected'));
        });
        repository.setStorageDirectoryResolver?.(async folder => {
            const project = folder === null ? await this.current() : await this.forFolder(folder);
            if (!project || project.path === SUPERADMIN_PROJECT_PATH) return undefined;
            const stored = (await this.projectRepository.list()).find(item => item.id === project.project.id)!;
            return this.projectRepository.sessionDirectory(stored);
        });
        this.configureGuards(); this.configureWorkspaceSources();
    }
    private draftStore(id: string): ProjectDraftStore | CellsProjectDraftStore {
        const remote = this.remoteMounts, mount = remote?.projectDraft && remote.list(id).find(m => m.at === '/');
        if (!remote?.projectDraft || !mount) return new ProjectDraftStore(this.root, id);
        return new CellsProjectDraftStore(this.root, id, input => remote.projectDraft!(id, input),
            mount.access === 'rw' && mount.capabilities?.sessionControl !== false);
    }
    private configureGuards(): void {
        const { files, directories } = this;
        const acquireGuard = files.beforeAcquire;
        files.beforeAcquire = async (id, hasGrants) => {
            await acquireGuard?.(id, hasGrants);
            if (!await this.sessionMoves.ready(id)) throw new FSError('EBUSY', 'Session project move requires recovery');
            // Intrinsic attachments never grant access to a project root. Unknown scopes require full validation.
            if (hasGrants !== false) await this.checkedSessionProject(id);
        };
        directories.workspaceGuard = async id => {
            const project = await this.checkedSessionProject(id);
            if (!project) return;
            if (this.fileSource(project).kind === 'remote') throw new FSError('EACCES', 'Remote projects cannot use local process directories');
            const grant = (await files.inspect(id))?.mounts.find(mount => mount.at === WORKSPACE_PATH);
            if (grant && directories.describe(grant) !== project.project.directory)
                throw new FSError('EACCES', 'Project workspace grant requires migration');
        };
    }
    private configureWorkspaceSources(): void {
        const { files } = this;
        const previousComposer = files.workspaceComposer;
        files.workspaceProvider = async (id, mount) => {
            const project = await this.checkedSessionProject(id);
            if (!project) return undefined;
            if (this.fileSource(project).kind === 'remote') return this.openFiles(project.path);
            if (this.directories.describe(mount) === project.project.directory) return undefined;
            if (!project.project.directory.startsWith('/home/admin/')) throw new FSError('EACCES', 'Project workspace grant requires migration');
            const fs = createFileSystemView({ viewId: `migrated-project:${id}`, mounts: [{ mountId: 'project', at: '/',
                fs: this.root, root: project.project.directory, access: mount.access }] });
            return { fs, dispose: () => fs.dispose() };
        };
        files.workspaceComposer = async (id, mount) => {
            const {project} = await this.sessionProject(id);
            if (!project || this.fileSource(project).kind === 'remote' || !this.remote?.list(project.project.id).length) return previousComposer?.(id, mount);
            const fs = createFileSystemView({ viewId: `project-base:${id}`, mounts: [{ ...mount, at: '/' }] });
            return this.remote.compose(project.project.id, { fs, dispose: () => fs.dispose() });
        };
    }

    get canSelectDirectory(): boolean { return this.directories.canSelectHost; }
    private async sessionProject(id: string): Promise<FolderResolution> {
        try { return this.resolveFolder((await this.repository.getManifest(id)).folder); }
        catch (error) { if (error instanceof FSError && error.code === 'ENOENT') return {}; throw error; }
    }
    private async checkedSessionProject(id: string): Promise<ProjectFolder | undefined> {
        const {project, catalog} = await this.sessionProject(id);
        if (project) await this.assertIndependent(project, undefined, catalog);
        return project;
    }
    dispose(): void { this.projectRepository.dispose(); }
    chooseDirectory() { return this.directories.chooseDirectory(); }
    listReadContext?:{getStore():object|undefined;run<T>(token:object,read:()=>Promise<T>):Promise<T>};
    async withNavigationSnapshot<T>(read:()=>Promise<T>):Promise<T>{
        const context=this.listReadContext;
        if(!context)return read();
        const repository=this.repository as {withNavigationSnapshot?<R>(read:()=>Promise<R>):Promise<R>};
        if (repository.withNavigationSnapshot) return repository.withNavigationSnapshot(async()=>{
            const current=context.getStore();
            try {return await read();}
            finally {if (current) this.scopedFolders.delete(current);}
        });
        const token={};
        try{return await context.run(token,read);}
        finally{this.scopedFolders.delete(token);}
    }
    private readonly scopedFolders=new WeakMap<object,Promise<SessionFolder[]>>();
    private scopedListFolders(){
        const token=this.listReadContext?.getStore();
        if(!token)return this.repository.listFolders();
        let pending=this.scopedFolders.get(token);
        if(!pending){
            pending=this.repository.listFolders();
            this.scopedFolders.set(token,pending);
        }
        return pending;
    }
    // Labels only. Opening a project and validating references still use the identity catalog.
    async listBoardProjects():Promise<ProjectFolder[]> {
        if (!this.listReadContext?.getStore()) return this.list();
        const [folders,projects]=await Promise.all([this.scopedListFolders(),this.projectRepository.displayCatalog()]);
        return this.projectLabels(folders,projects);
    }
    /** When the caller already read the folder catalog, reuse it instead of re-reading. */
    async list(folders?: readonly SessionFolder[]): Promise<ProjectFolder[]> {
        const [navigation, projects] = await Promise.all([folders ?? this.scopedListFolders(), this.projectRepository.list()]);
        return this.projectLabels(navigation,projects);
    }
    private projectLabels(navigation:readonly SessionFolder[],projects:StoredProject[]):ProjectFolder[] {
        const byId = new Map<string,SessionFolder>();
        for (const folder of navigation) if (folder.project && !byId.has(folder.project.id)) byId.set(folder.project.id, folder);
        const roots = projects.map(project => this.projectFolder(project, byId.get(project.id)));
        return projectNavigation(roots, this.remoteMounts)
            .filter(project => this.remoteMounts?.projectVisible?.(project.project.id) !== false
                && (project.project.id !== SUPERADMIN_PROJECT_ID || this.canViewManagementProject?.()));
    }
    async boardProjectNames(ids:readonly string[]) {
        const visible=new Set(ids);
        const projects=await this.projectRepository.displayCatalog();
        return new Map(projects.filter(p=>visible.has(p.id) && this.remoteMounts?.projectVisible?.(p.id)!==false)
            .map(p=>[p.id,p.name]));
    }
    async storedProjectSummaries(): Promise<Array<{id: string; name: string; remote: boolean}>> {
        return (await this.projectRepository.list()).filter(project => this.remoteMounts?.projectVisible?.(project.id) !== false)
            .map(({id,name,kind}) => ({id,name,remote:kind === 'remote'}));
    }
    private projectFolder(project: StoredProject, cached?: SessionFolder): ProjectFolder {
        const path = `${cached?.parentPath ?? ''}/${project.navigationName ?? project.name}`;
        const name = path === SUPERADMIN_PROJECT_PATH ? t('superadmin.title') : project.name;
        return { protected: project.id === this.personalProject.id || path === SUPERADMIN_PROJECT_PATH, path, name, displayName:name, parentPath: cached?.parentPath ?? null, updatedAt: project.createdAt,
            project: { id: path === SUPERADMIN_PROJECT_PATH ? SUPERADMIN_PROJECT_ID : project.id, directory: project.directory, source: { kind: project.kind } } };
    }
    navigationFromIndex = false;
    listNavigation(folders: readonly SessionFolder[]): ProjectFolder[] {
        const remote = this.remoteMounts;
        const name = folders.length === 1 ? remote?.connectionName?.bind(remote) : undefined;
        return projectNavigation(folders, remote, name).flatMap(project => {
            if (this.remoteMounts?.projectVisible?.(project.project.id) === false) return [];
            if (project.path !== SUPERADMIN_PROJECT_PATH) return [{...project, protected: project.project.id === this.personalProject.id}];
            return this.canViewManagementProject?.() ? [{...project, name: t('superadmin.title'), displayName: t('superadmin.title'), protected: true, project: {...project.project, id: SUPERADMIN_PROJECT_ID}}] : [];
        });
    }
    async navigationFolders(folders?: readonly SessionFolder[]): Promise<SessionFolder[]> {
        const cached = folders ?? await this.repository.listFolders();
        const projects = this.navigationFromIndex ? this.listNavigation(cached) : await this.list(cached);
        return navigationFolders(projects, cached);
    }
    private legacyRecovery?: Promise<void>;
    private legacyFailures = new Map<string, unknown>();
    private recoverLegacyDirectories(): Promise<void> {
        if (this.legacyRecovery) return this.legacyRecovery;
        const work = recoverProjectDirectories({ root: this.root, repository: this.repository,
            identities: this.projectRepository, directories: this.directories,
            check: (path, project) => this.assertIndependent({ path, name: path.split('/').pop()!, parentPath: null, updatedAt: Date.now(), project }),
        }).then(failures => { this.legacyFailures = failures; });
        this.legacyRecovery = work;
        return work.finally(() => { if (this.legacyRecovery === work) this.legacyRecovery = undefined; });
    }
    async initializeSources(migrateTags = false): Promise<void> {
        await this.recoverLegacyDirectories();
        const storedProjects = await this.projectRepository.list();
        if (migrateTags) await new SeqProjectTagStore(this.root).migrateNavigation(storedProjects.map(project => project.id));
        let folders = await this.repository.listFolders();
        for (const stored of storedProjects) {
            const cached = folders.find(folder => folder.project?.id === stored.id);
            const project = this.projectFolder(stored, cached);
            if (!cached) {
                const slot = folders.find(folder => folder.path === project.path);
                const identity = {...project.project, id: stored.id};
                if (slot && !slot.project) await this.repository.promoteProjectFolder!(project.path, identity);
                else await this.repository.createFolder(project.path, identity);
            }
            else if (cached.path !== project.path) await this.repository.renameFolder(cached.path, project.path);
            if (!cached || cached.path !== project.path) folders = await this.repository.listFolders();
            await this.repository.indexProjectSessions?.(this.projectRepository.sessionDirectory(stored));
        }
    }
    subscribeChanges(listener: () => void): () => void { return this.root.onAny?.(() => listener()) ?? (() => {}); }
    async renameProject(from: string, to: string): Promise<void> {
        if (from === SUPERADMIN_PROJECT_PATH || to === SUPERADMIN_PROJECT_PATH) throw new FSError('EACCES', t('project.personalProtected'));
        const project = await this.forFolder(from);
        if (!project || project.path !== from) throw new FSError('ENOENT', 'Project not found');
        const stored = (await this.projectRepository.list()).find(item => item.id === project.project.id)!;
        const name = to.split('/').pop()!;
        if (!name.trim() || /[\\\0]/.test(to) || ['.', '..', '@sessions'].includes(name)) throw new FSError('EINVAL', t('project.error.name'));
        const sessions = await this.repository.list();
        await this.repository.assertStructuralWritable(sessions.filter(item => item.folder === from || item.folder?.startsWith(from + '/')).map(item => item.id));
        await this.projectRepository.rename(stored, name);
        try { await this.repository.renameFolder(from, to); }
        catch (error) {
            const current = (await this.projectRepository.list()).find(item => item.id === stored.id)!;
            await this.projectRepository.rename(current, stored.name,stored.navigationName); throw error;
        }
    }
    async removeProjectSource(project: ProjectFolder): Promise<void> {
        if (project.path === SUPERADMIN_PROJECT_PATH) throw new FSError('EACCES', t('project.personalProtected'));
        if (this.remoteMounts?.list(project.project.id).some(mount => mount.managed))
            this.remoteMounts.assertCellsConfiguration?.('cells.project.remove');
        if (project.project.id === (await this.personal()).project.id) throw new FSError('EACCES', t('project.personalProtected'));
        const next = await this.defaultProjects.remove(project.project.id, async () => {
            const stored = (await this.projectRepository.list()).find(item => item.id === project.project.id);
            if (stored) await this.projectRepository.remove(stored);
        });
        if (next) this.startupId = next.project.id;
    }
    async storedProjectIds(): Promise<string[]> {
        return (await this.projectRepository.list()).filter(project => this.remoteMounts?.projectVisible?.(project.id) !== false)
            .map(project => project.id);
    }
    async get(id: string): Promise<ProjectFolder> {
        const project = (await this.list()).find(item => item.project.id === id);
        if (!project) throw new FSError('ENOENT', 'Project not found');
        return project;
    }
    private readonly folderReads = new Map<string | null | undefined, Promise<FolderResolution>>();
    private readonly index: ProjectFolderIndex;
    async forFolder(path: string | null | undefined, folders?: readonly SessionFolder[]): Promise<ProjectFolder | undefined> {
        return (await this.resolveFolder(path, folders)).project;
    }
    private resolveFolder(path: string | null | undefined, folders?: readonly SessionFolder[]): Promise<FolderResolution> {
        if (this.navigationFromIndex) return this.indexedFolder(path, folders);
        if (folders) return this.lookupFolder(path, folders);
        const current = this.folderReads.get(path); if (current) return current;
        const work = this.lookupFolder(path); this.folderReads.set(path, work);
        void work.finally(() => {if (this.folderReads.get(path) === work) this.folderReads.delete(path);}).catch(() => {});
        return work;
    }
    private async indexedFolder(path: string | null | undefined, folders?: readonly SessionFolder[]): Promise<FolderResolution> {
        if (!path) return {};
        const candidates = await this.index.candidates(path, folders);
        // An index can omit conflicting roots. Never present it as a complete catalog for authorization.
        const project = this.listNavigation(candidates)[0];
        return {project: project && structuredClone(project)};
    }
    private async lookupFolder(path: string | null | undefined, folders?: readonly SessionFolder[]): Promise<FolderResolution> {
        const catalog = await this.list(folders);
        const project = catalog.filter(folder => path === folder.path || path?.startsWith(folder.path + '/'))
            .sort((a, b) => b.path.length - a.path.length)[0];
        return {project, catalog};
    }
    async current(): Promise<ProjectFolder | undefined> {
        const projects = this.navigationFromIndex ? this.listNavigation(await this.repository.listFolders()) : await this.list();
        return projects.find(folder => folder.project.id === this.startupId) ?? await this.getDefaultProject()
            ?? projects.find(project => this.fileSource(project).kind === 'local') ?? projects[0];
    }
    async localExecutionSettings(id: string) {
        const project = await this.get(id);
        if (this.fileSource(project).kind !== 'local') throw new FSError('EINVAL','Remote project settings belong to the execution node');
        return new ProjectEnvironmentStore(this.root).read(id);
    }
    async setLocalExecution(id: string, revision: number, variables: Record<string,string>): Promise<void> {
        if (id === SUPERADMIN_PROJECT_ID && !this.canOperateManagementProject?.()) throw new FSError('EACCES', 'Missing superadmin.operate permission');
        await this.localExecutionSettings(id);
        await new ProjectEnvironmentStore(this.root).save(id,revision,structuredClone(variables));
    }
    getDefaultProject(): Promise<ProjectFolder | undefined> { return this.defaultProjects.get(); }
    async setDefaultProject(id: string): Promise<void> {
        if ((await this.get(id)).path === SUPERADMIN_PROJECT_PATH) throw new FSError('EACCES', t('project.personalProtected'));
        await this.defaultProjects.set(id);
        this.startupId = id;
    }
    create(name: string, parent: string | null = null, directory?: string, projectId?: string): Promise<ProjectFolder> {
        const work = this.localCreation.catch(() => {}).then(() => this.createLocal(name, parent, directory, projectId));
        this.localCreation = work; return work;
    }
    ensureManagementProject(): Promise<ProjectFolder> {
        const work = this.localCreation.catch(() => {}).then(async () => {
            const folders = await this.repository.listFolders();
            const stored = (await this.projectRepository.list()).find(project => project.navigationName === SUPERADMIN_PROJECT_PATH.slice(1));
            const current = stored && this.projectFolder(stored, folders.find(folder => folder.project?.id === stored.id));
            return current ?? this.createLocal('nestos-superadmin', null, undefined, undefined, true);
        });
        this.localCreation = work;
        return work;
    }
    private async assertName(name: string, parent: string | null): Promise<string> {
        if (!name.trim() || /[/\\\0]/.test(name) || ['.', '..', '@sessions'].includes(name.trim())) throw new FSError('EINVAL', t('project.error.name'));
        if (await this.forFolder(parent)) throw new FSError('EINVAL', t('project.error.nested'));
        const path = normalizeVirtualPath(`${parent ?? ''}/${name.trim()}`);
        if (path === SUPERADMIN_PROJECT_PATH || path.startsWith(SUPERADMIN_PROJECT_PATH + '/'))
            throw new FSError('EACCES', t('project.personalProtected'));
        await this.prepareCreationPath(path);
        return path;
    }
    private async prepareCreationPath(path: string): Promise<void> {
        await this.recoverLegacyDirectories();
        const folders = await this.repository.listFolders(), projects = await this.list(folders);
        if (projects.some(project => project.path === path || project.path.startsWith(path + '/'))) throw new FSError('EEXIST', t('project.error.exists'));
        const cached = folders.find(folder => folder.path === path);
        if (!cached) return;
        if (cached.project && this.legacyFailures.has(cached.project.directory)) throw this.legacyFailures.get(cached.project.directory);
        const live = cached.project && projects.find(project => project.project.id === cached.project!.id);
        const target = live?.path ?? `${RETIRED_PROJECT_PREFIX}${cached.project?.id ?? 'folder'}-${randomUUID()}`;
        // Preserve Session ownership and original file roots; only free the stale navigation name.
        await this.repository.renameFolder(cached.path, target);
        console.warn('[Project index] Reconciled stale name', { path, projectId: cached.project?.id,
            directory: cached.project?.directory, relocatedIndex: target, reason: live ? 'identity-renamed' : 'identity-not-discovered' });
    }
    private async createLocal(name: string, parent: string | null, directory?: string, requestedId?: string, management = false): Promise<ProjectFolder> {
        const path = management ? SUPERADMIN_PROJECT_PATH : await this.assertName(name, parent);
        const id = await this.projectRepository.allocateId(name, requestedId);
        const target = directory?.trim() ?? `/home/admin/projects/${id}`;
        if (!target || target.startsWith('project:')) throw new FSError('EINVAL', 'Local projects require a file directory');
        await this.assertIndependent({ path, name: name.trim(), parentPath: parent, updatedAt: Date.now(),
            project: { id, directory: target, source: { kind: 'local' } } });
        if (!directory) await this.root.driver.createDirectory({ parentPath: '/home/admin/projects', name: id, recursive: true });
        let project: ProjectFolder | undefined;
        try {
            const source = await this.directories.openDirectory(target); await source.dispose();
            if (target.startsWith('/home/admin/')) await this.repository.validateProjectSessions?.(`${target}/.nestos/sessions`);
            if (management) return await this.installManagementProject(id, target, name);
            await this.projectRepository.createLocal(target, { version: 1, id, name: name.trim(), createdAt: Date.now() });
            project = await this.repository.createFolder(path, { id, directory: target, source: { kind: 'local' } }) as ProjectFolder;
            await this.sessionFolder(project);
            return project;
        } catch (error) {
            const failures: unknown[] = [error];
            try { if (project) await this.repository.deleteFolder(path, true); } catch (cleanup) { failures.push(cleanup); }
            try { if (!directory && failures.length === 1) await this.root.driver.delete([target], { recursive: true }); } catch (cleanup) { failures.push(cleanup); }
            if (failures.length > 1) throw new AggregateError(failures, 'Project creation and cleanup failed');
            throw error;
        }
    }

    private async installManagementProject(id: string, directory: string, name: string): Promise<ProjectFolder> {
        const path = SUPERADMIN_PROJECT_PATH;
        const current = await this.repository.createFolder(path);
        if (current.project || !this.repository.promoteProjectFolder) throw new FSError('ECONFLICT', 'Management project identity is unavailable');
        await this.repository.createFolder(path + '/@sessions');
        await this.projectRepository.createLocal(directory, {version: 1, id, name, navigationName: path.slice(1), createdAt: Date.now()});
        const project = {id, directory, source: {kind: 'local' as const}};
        await this.repository.promoteProjectFolder(path, project);
        return {...current, project: {...project, id: SUPERADMIN_PROJECT_ID}, name: t('superadmin.title'), displayName: t('superadmin.title'), protected: true};
    }

    createRemote(name: string, parent: string | null, connectionId: string, path: string,
        access: 'ro' | 'rw' = 'ro', options?: OperationOptions & {createDirectory?: boolean; projectId?: string}): Promise<ProjectFolder> {
        const work = this.localCreation.catch(() => {}).then(async () => {
            const remote = this.remoteMounts;
            if (!remote) throw new FSError('ECAPABILITY', 'Remote file systems unavailable');
            remote.assertCellsConfiguration?.('cells.project.create');
            const connection = remote.connection(connectionId);
            if (access==='rw' && !connection.projects) throw new FSError('ECAPABILITY','Writable remote projects require the server project protocol');
            const existing = await remote.findRemoteProject(connectionId, path);
            if (existing) {
                const project = (await this.list()).find(item => item.project.id === existing);
                if (project) return this.ensureRemoteNavigation(project,parent);
                await remote.forgetProject(existing);
            }
            return this.createRemoteCandidate(name, parent, options?.projectId, id =>
                remote.bindProject(id, connectionId, path, access, {...options, projectName: name.trim()}),
                {connectionId, serverId: connection.serverId});
        });
        this.localCreation = work; return work;
    }
    /** Host-only assignment, with the ordinary project identity and publication transaction. */
    assignManagedCellsProject(projectId: string, name: string, mounts: import('./remote-mounts').ProjectRemoteMount[]): Promise<ProjectFolder> {
        const work = this.localCreation.catch(() => {}).then(async () => {
            const remote = this.remoteMounts;
            if (!remote?.bindManagedProject || !remote.discardManagedProject) throw new FSError('ECAPABILITY', 'Managed Cells access unavailable');
            const existing = (await this.list()).find(project => project.project.id === projectId);
            const bind = (id: string) => remote.bindManagedProject!(id, mounts);
            if (existing) {
                if (!remote.list(projectId).some(mount => mount.at === '/'))
                    throw new FSError('ECONFLICT', 'Project identifier is already in use');
                await bind(projectId);
                return this.ensureRemoteNavigation(existing, null);
            }
            return this.createRemoteCandidate(name, null, projectId, bind, {discard: id => remote.discardManagedProject!(id)});
        });
        this.localCreation = work; return work;
    }
    attachOwnCellsProject(name: string, mounts: import('./remote-mounts').ProjectRemoteMount[], expected: ManagedProjectAttachment | null): Promise<ProjectFolder> {
        const work = this.localCreation.catch(() => {}).then(async () => {
            const remote = this.remoteMounts, root = mounts.find(mount => mount.at === '/');
            if (!remote?.bindManagedProject || !remote.discardManagedProject || !root?.serverId || !root.serverProjectId)
                throw new FSError('ECAPABILITY', 'Managed Cells access unavailable');
            const current = remote.managedAttachment?.(root.serverId, root.serverProjectId);
            if (current?.state === 'active') return this.get(current.projectId);
            return this.createRemoteCandidate(name, null, undefined, id => remote.bindManagedProject!(id, mounts, expected),
                {serverId: root.serverId, discard: id => remote.discardManagedProject!(id)});
        });
        this.localCreation = work;
        return work;
    }
    private async ensureRemoteNavigation(project: ProjectFolder, parent: string | null): Promise<ProjectFolder> {
        if (!(await this.repository.listFolders()).some(folder=>folder.project?.id===project.project.id)) {
            const path=normalizeVirtualPath(`${parent??''}/${project.path.split('/').pop()!}`);
            const folder=await this.repository.createFolder(path,project.project) as ProjectFolder;
            await this.sessionFolder(folder);
        }
        return this.get(project.project.id);
    }
    private async createRemoteCandidate(name: string, parent: string | null, projectId: string | undefined,
        bind: (id: string) => Promise<void>, options: {connectionId?: string; serverId?: string; discard?: (id: string) => Promise<void>}): Promise<ProjectFolder> {
        const {connectionId, serverId, discard} = options;
        const operationId=randomUUID(), started=Date.now(), log=createModuleLogger('project-creation');
        const id=await this.projectRepository.candidateId(name,projectId,serverId), projectPath=await this.remoteNavigationPath(name,parent,id);
        const candidate: ProjectFolder={path:projectPath,name:name.trim(),parentPath:parent,updatedAt:Date.now(),
            project:{id,directory:`project:${id}`,source:{kind:'remote'}}};
        let stage='remote-bind'; this.remoteCreationCandidates.set(id,candidate);
        log.info('project.remote.create',{operationId,projectId:id,connectionId,stage,result:'started',durationMs:0});
        try {
            await bind(id);
            stage='identity-commit';
            await this.projectRepository.commitRemoteCreation({version:1,id,name:name.trim(),createdAt:candidate.updatedAt,
                ...(projectPath.split('/').pop()!==name.trim()?{navigationName:projectPath.split('/').pop()!}:{})});
            stage='navigation-publish';
            const project=await this.repository.createFolder(projectPath,candidate.project) as ProjectFolder;
            await this.sessionFolder(project);
            const ready=await this.get(id);
            log.info('project.remote.create',{operationId,projectId:id,connectionId,stage,result:'success',durationMs:Date.now()-started});return ready;
        } catch(error) {
            log.error('project.remote.create',{operationId,projectId:id,connectionId,stage,result:'failure',
                code:error instanceof FSError?error.code:'PROJECT_CREATION_FAILED',durationMs:Date.now()-started});
            return this.rollbackRemoteCandidate(id, error, discard);
        } finally {this.remoteCreationCandidates.delete(id);}
    }
    private async rollbackRemoteCandidate(id: string, error: unknown, discard = (id: string) => this.remoteMounts!.forgetProject(id)): Promise<never> {
        try {
            const committed=(await this.projectRepository.list()).some(project=>project.id===id);
            if (!committed && this.remoteMounts!.list(id).length) await discard(id);
        } catch(cleanup) {throw new AggregateError([error,cleanup],'Remote project creation requires recovery');}
        throw error;
    }

    private async remoteNavigationPath(name: string, parent: string | null, id: string): Promise<string> {
        if ((await this.list()).some(project => project.project.source?.kind === 'remote' && project.name === name.trim()))
            return this.assertName(`${name.trim()}~${id}`,parent);
        try { return await this.assertName(name,parent); }
        catch (error) {
            if (!(error instanceof FSError) || error.code !== 'EEXIST') throw error;
            return this.assertName(`${name.trim()}~${id}`,parent);
        }
    }

    /** Rollback hook for a fresh managed project whose navigation records were removed. */
    async discardImportedProject(project: ProjectFolder): Promise<void> {
        const directory = `/home/admin/projects/${project.project.id}`;
        if (project.project.directory !== directory || (await this.repository.listFolders()).some(item => item.project?.id === project.project.id))
            throw new FSError('EACCES', 'Project is not eligible for import rollback');
        await this.root.driver.delete([directory], { recursive: true });
    }
    async ensureDirectory(directory: string, label?: string): Promise<ProjectFolder> {
        const existing = (await this.list()).find(folder => folder.project.directory === directory);
        if (existing) return existing;
        return this.createUnique(label || directory.replace(/\/$/, '').split(/[\\/]/).pop() || t('project.defaultName'), directory);
    }
    private async createUnique(base: string, directory?: string): Promise<ProjectFolder> {
        const folders = await this.navigationFolders();
        let name = base;
        for (let n = 2; folders.some(folder => folder.path === '/' + name); n++) name = `${base} (${n})`;
        return this.create(name, null, directory);
    }
    /** The reserved local project never follows the user's default-project preference. */
    async personal(): Promise<ProjectFolder> {return this.personalProject.ensure();}
    async ensureStartup(directory?: string): Promise<void> {
        const reserved = await this.personal();
        if (this.personalProject.migrateName && LEGACY_LOCAL_PROJECT_NAMES.includes(reserved.name)) {
            const paths = new Set((await this.list()).map(p => p.path)), base = t('project.defaultName');
            let name = base;
            for (let suffix = 2; paths.has('/' + name); suffix++) name = `${base} (${suffix})`;
            await this.renameProject(reserved.path, '/' + name);
        }
        this.personalProject.migrateName = false;
        const explicit = directory ? await this.ensureDirectory(directory) : undefined;
        const existing = explicit ?? await this.defaultProjects.ensure();
        if (explicit) await this.defaultProjects.ensure();
        this.startupId = existing?.project.id;
        if (existing) await this.sessionFolder(existing);
    }
    async initializeSession(id: string, managedFolder?: (folder?: string | null) => boolean): Promise<boolean> {
        const manifest = await this.repository.getManifest(id);
        if (managedFolder?.(manifest.folder)) return true;
        const explicit = await this.forFolder(manifest.folder);
        let project = explicit ?? await this.current();
        if (!project && this.startupId) { await this.ensureStartup(); project = await this.current(); }
        if (!project) return false;
        const folder = explicit && manifest.folder !== project.path ? manifest.folder! : await this.folderInProject(project, explicit ? null : manifest.folder);
        await this.directories.setWorkspace(id, project.project.directory, this.workspaceAccess(project));
        if (folder !== manifest.folder) await this.repository.updateManifest(id, { folder });
        return true;
    }
    /** Called only after the host has acquired this Session's write lease. */
    async adoptSession(id: string, reconcileFolder?: (folder: string) => Promise<void>, managedFolder?: (folder?: string | null) => boolean): Promise<void> {
        await this.sessionMoves.recoverLeased(id);
        const session = await this.repository.getManifest(id).catch(error => {
            if (error?.code === 'ENOENT') return undefined; throw error;
        });
        if (!session || managedFolder?.(session.folder)) return;
        await this.repository.relocateProjectStorage?.(id);
        const owned = await this.forFolder(session.folder);
        const grant = (await this.files.inspect(id))?.mounts.find(mount => mount.at === '/workspace');
        if (owned) {
            if (grant && (this.fileSource(owned).kind === 'remote' ? grant.sourceId !== owned.project.directory
                : this.directories.describe(grant) !== owned.project.directory))
                await this.directories.restoreWorkspace(id, owned.project.directory, this.workspaceAccess(owned, grant.access));
            return;
        }
        if (!grant) return;
        const directory = this.directories.describe(grant);
        const project = (await this.list()).find(item => item.project.directory.replace(/^host:/, '') === directory);
        if (!project) return;
        const folder = await this.folderInProject(project, session.folder);
        if (reconcileFolder) await reconcileFolder(folder);
        else await this.repository.updateManifest(id, { folder });
    }
    private async folderInProject(project: ProjectFolder, folder?: string | null): Promise<string> {
        let parent = await this.sessionFolder(project);
        for (const name of (folder ?? '').split('/').filter(Boolean)) {
            parent += '/' + name;
            await this.repository.createFolder(parent);
        }
        return parent;
    }
    async sessionFolder(project: ProjectFolder): Promise<string> {
        if (project.project.id !== SUPERADMIN_PROJECT_ID) await this.drafts.ensure(project.project.id);
        const path = project.path + '/@sessions';
        await this.repository.createFolder(path);
        return path;
    }
    async openFiles(folder: string) {
        const catalog = await this.list(), project = catalog.find(item => item.path === folder);
        if (!project) throw new FSError('ENOENT', 'Project not found');
        const owner = await this.openProjectFiles(project, catalog);
        return {...owner, projectId: project.project.id};
    }
    private async openProjectFiles(project: ProjectFolder, catalog: readonly ProjectFolder[]) {
        await this.assertIndependent(project, this.remoteMounts?.list(project.project.id) ?? [], catalog);
        if (this.fileSource(project).kind === 'remote' && !this.remoteMounts?.list(project.project.id).some(mount => mount.at === '/'))
            throw new FSError('EACCES', t('project.error.remoteSourceMissing'));
        const open = async () => {
            const owner = await this.directories.openDirectory(project.project.directory);
            if (project.project.id !== SUPERADMIN_PROJECT_ID || this.canOperateManagementProject?.()) return owner;
            const fs = createFileSystemView({viewId: 'root-project-readonly', mounts: [{mountId: 'root', at: '/', root: '/', fs: owner.fs, access: 'ro'}]});
            return {fs, async dispose() {try {await fs.dispose();} finally {await owner.dispose();}}};
        };
        return this.remoteMounts ? this.remoteMounts.compose(project.project.id, open) : open();
    }
    fileSource(project: ProjectFolder): ProjectFileSource {
        return projectFileSource(project, this.remoteMounts);
    }
    workspaceAccess(project: ProjectFolder, requested: 'ro' | 'rw' = 'rw'): 'ro' | 'rw' {
        return projectWorkspaceAccess(project, this.remoteMounts, requested);
    }
    async assertIndependent(project: ProjectFolder, mounts = this.remoteMounts?.list(project.project.id) ?? [], knownCatalog?: readonly ProjectFolder[]): Promise<void> {
        const catalog = knownCatalog ?? await this.list();
        const location = projectFileLocation(project, '/', mounts);
        const roots: ProjectFileRoot[] = catalog.filter(item => item.project.id !== project.project.id)
            .map(item => ({ projectId: item.project.id, name: item.name,
                location: projectFileLocation(item, '/', this.remoteMounts?.list(item.project.id) ?? []) }));
        const conflicts = overlappingProjectRoots(location, roots);
        if (!conflicts.length) return;
        throw Object.assign(new FSError('EACCES', t('project.error.rootOverlap', { project: project.name, projects: conflicts.map(item => item.name).join(', ') })),
            { reason: 'PROJECT_ROOT_OVERLAP', projectId: project.project.id, location, conflictingProjects: conflicts });
    }
    /**
     * Root capability of a project source view. The browser projection uses it for the
     * fixed Files entry without opening the canonical workspace view or its subscriptions.
     */
    async workspaceReadOnly(folder: string): Promise<boolean> {
        const source = await this.openFiles(folder);
        try { return (await source.fs.capabilitiesAt('/')).readonly; } finally { await source.dispose(); }
    }
    /** The document chat registry uses the same namespace identity as the editor. */
    async openWorkspaceFileScope(folder: string) {
        const source = await this.openFiles(folder);
        return this.workspaceFileScope(source);
    }
    private workspaceFileScope(source: Awaited<ReturnType<ProjectService['openFiles']>>) {
        const fs = createFileSystemView({viewId: `project-workspace:${source.fs.viewId}`, revision: source.fs.revision, mounts: [
            {mountId: 'workspace', at: WORKSPACE_PATH, fs: source.fs, access: 'rw'},
        ]});
        return {fs, async dispose() {try {await fs.dispose();} finally {await source.dispose();}}};
    }

    async openSystemPath(projectId: string, path: string, operationId: string) {
        return this.withSystemPath(projectId, path, operationId, async (selected, catalog) => {
            const workspace = await this.openWorkspaceFor(selected.project, catalog, {initialPath: WORKSPACE_PATH + '/' + selected.path});
            return {...selected, workspace};
        }, opening => opening.workspace.dispose());
    }
    async resolveSystemPath(projectId: string, path: string, operationId: string) {
        return this.withSystemPath(projectId, path, operationId, async selected => selected);
    }
    private async withSystemPath<T>(projectId: string, path: string, operationId: string,
        prepare: (selected: Awaited<ReturnType<typeof chooseSystemPath>>, catalog: readonly ProjectFolder[]) => Promise<T>,
        release?: (prepared: T) => Promise<void>): Promise<T> {
        const started = performance.now(), log = createModuleLogger('project-system-path');
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(operationId)) throw new FSError('EINVAL', 'INVALID_OPERATION_ID');
        try {
            const catalog = await this.list(), before = this.systemPathBindings(catalog);
            const selected = await chooseSystemPath(catalog, this.remote, projectId, path, operationId);
            const prepared = await prepare(selected, catalog);
            if (before !== this.systemPathBindings(catalog)) {await release?.(prepared); throw new FSError('ECONFLICT', 'PROJECT_AUTHORIZATION_CHANGED');}
            log.info('project.system-path.open', {operation:'project.system-path.open',operationId,stage:'resolve.prepare',result:'success',durationMs:performance.now()-started});
            return prepared;
        } catch (error) {
            const code = (error as {remoteCode?: string; code?: string}).remoteCode ?? (error as {code?: string}).code;
            log.warn('project.system-path.open', {operation:'project.system-path.open',operationId,stage:'resolve.prepare',result:'failure',code:typeof code === 'string' && /^[A-Z_]{1,80}$/.test(code) ? code : 'SYSTEM_PATH_OPEN_FAILED',durationMs:performance.now()-started});
            throw error;
        }
    }
    private systemPathBindings(catalog: readonly ProjectFolder[]): string {
        return JSON.stringify(catalog.map(project => [project.project.id, this.remote?.list(project.project.id) ?? []]));
    }
    async openWorkspace(folder: string, options?: {initialPath?: string; catalog?: readonly ProjectFolder[]}) {
        const catalog = options?.catalog ?? await this.list(), project = catalog.find(item => item.path === folder);
        if (!project) throw new FSError('ENOENT', 'Project not found');
        return this.openWorkspaceFor(project, catalog, options);
    }
    private async openWorkspaceFor(project: ProjectFolder, catalog: readonly ProjectFolder[], options?: {initialPath?: string}) {
        const source = await this.openProjectFiles(project, catalog);
        try {
            const workspace = this.workspaceFileScope({...source, projectId: project.project.id});
            const {fs} = workspace;
            let initialFile: {node: import('@nestos/vfs-core').FSNode | null; readonly: boolean} | undefined;
            try {
                if (options?.initialPath !== undefined) {
                    const [node, access] = await Promise.all([fs.driver.getNode(options.initialPath), fs.capabilitiesAt(options.initialPath)]);
                    initialFile = {node, readonly: access.readonly};
                }
            } catch (error) {await fs.dispose(); throw error;}
            const stop = trackFavoriteFiles(this.favorites, project.project.id, fs);
            return { fs, initialFile, async dispose() { try { await stop(); } finally { await workspace.dispose(); } } };
        } catch (error) { await source.dispose(); throw error; }
    }
    async assertMove(from: string | null, to: string | null, projectRoot = false): Promise<void> {
        const [source, target] = await Promise.all([this.forFolder(from), this.forFolder(to)]);
        if (projectRoot ? !!target : source?.project.id !== target?.project.id) {
            throw new FSError('EACCES', t('project.error.moveAcross'));
        }
    }
}
