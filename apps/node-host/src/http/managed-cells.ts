import {randomUUID} from 'node:crypto';
import {createCellsDriver, type ProjectClient, type RemoteProject} from '@nestos/cells-driver';
import type {ApplicationRuntime, ManagedCellsAccess, ProjectRemoteMount} from '@nestos/app-core';
import type {ProjectRemoteMountService, RemoteFileSystemConfig} from '@nestos/app-contracts/services';
import {FSError, normalizeVirtualPath} from '@nestos/vfs-core';
import {z} from 'zod';
import type {CellsHarnessOptions, CellsProjectAssignment, CellsProjectChoice, OwnCellsProjectsOverview} from '@nestos/app-contracts/user-permissions';
import type {AuditPort} from '../logging/audit-log';
import {tracedCellsFetch} from '../logging/request-trace';
import type {CellsIdentities} from './cells-identities';
import {restrictProjectClient} from './managed-cells-harness';

const target = z.object({userId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    projectId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)});
const change = z.union([
    target.extend({access: z.literal('none')}).strict(),
    target.extend({access: z.enum(['ro', 'rw']), serverId: z.string().min(1).max(256),
        serverProjectId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
        harnessProfileIds: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)).max(32).optional()}).strict(),
]);

export class ManagedCells {
    constructor(private readonly identities: CellsIdentities, private readonly enrolled: () => Promise<string[]>,
        private readonly adminCells: () => Promise<ProjectRemoteMountService | undefined>,
        private readonly admitHarness?: (userId: string, serverId: string, profileId: string) => void,
        private readonly assignedVmm?: (userId: string) => string | undefined,
        private readonly vmmOwner?: (serverId: string) => string | undefined) {}

    forUser(userId: string, audit: AuditPort): ManagedCellsAccess {
        const authorize = async (mount: ProjectRemoteMount) => {
            if (!(await this.enrolled()).includes(userId)) throw new FSError('EACCES', 'Cells project owner is no longer enrolled');
            await this.connection(userId, mount);
        };
        return {authorize, allowsServer: serverId => this.serverAllowed(userId, serverId), projects: (mount, revalidate) => this.openSessions(userId, mount, revalidate, audit), open: async (mount, revalidate, options) => {
            const source = await this.connection(userId, mount);
            const fetch = tracedCellsFetch(undefined, event => audit.write({...event, cellsServerId: mount.serverId,
                cellsPrincipalId: mount.authorization?.principalId, cellsProjectId: mount.serverProjectId}));
            const driver = createCellsDriver(async () => {
                const current = await this.connection(userId, mount);
                if (current.connection.endpoint !== source.connection.endpoint || current.connection.username !== source.connection.username)
                    throw new FSError('ECONFLICT', 'Cells connection changed; reopen the project');
                return current.remote.managedCredential!(current.connection.credentialRef);
            }, async (input, init) => {
                await revalidate();
                assertProjectRequest(input, init, mount, source.connection.endpoint);
                return fetch(input, {...init, redirect: 'error'});
            });
            try {
                const owner = await driver.open({...mount, endpoint: source.connection.endpoint, username: source.connection.username}, options);
                return {fs: owner.fs, dispose: async () => {try {await owner.dispose();} finally {await driver.dispose();}}};
            } catch (error) {await driver.dispose(); throw error;}
        }};
    }

    private async openSessions(userId: string, mount: ProjectRemoteMount, revalidate: () => Promise<void>, audit: AuditPort): Promise<ProjectClient> {
        const connection = (await this.connection(userId, mount)).connection;
        const fetch = tracedCellsFetch(undefined, event => audit.write({...event, cellsServerId:mount.serverId, cellsProjectId:mount.serverProjectId}));
        const driver = createCellsDriver(async () => {
            const current = await this.connection(userId, mount);
            if (current.connection.endpoint !== connection.endpoint) throw new FSError('ECONFLICT', 'Cells connection changed');
            return current.remote.managedCredential!(current.connection.credentialRef);
        }, revalidatedSessionFetch(connection.endpoint, fetch, revalidate));
        const client = driver.projects(connection);
        try {
            const roots = await client.roots({timeoutMs:5000});
            if (roots.backend !== 'bubblewrap' || !roots.execution) throw new FSError('EACCES','Cells Harnesses require a sandbox');
        } catch (error) {
            await driver.dispose();
            throw error;
        }
        const close = client.close.bind(client);
        client.close = async () => {try {await close();} finally {await driver.dispose();}};
        return restrictProjectClient(client, mount, profileId => this.admitHarness?.(userId, mount.serverId!, profileId));
    }

    serverAllowed(userId: string, serverId: string): boolean {
        const assigned = userId === 'admin' ? undefined : this.assignedVmm?.(userId);
        const owner = this.vmmOwner?.(serverId);
        return (!owner || owner === userId) && (!assigned || assigned === serverId);
    }

    private ownScope(userId: string) {
        const serverId = userId === 'admin' ? undefined : this.assignedVmm?.(userId);
        if (!serverId) return undefined;
        const identity = this.identities.list(userId).find(node => node.serverId === serverId);
        if (!identity) return undefined;
        const mapping = this.identities.mapping(userId, serverId);
        return mapping.dedicated ? {serverId, mapping} : undefined;
    }

    async ownList(userId: string, openUser: (id: string) => Promise<ApplicationRuntime['projects']>): Promise<OwnCellsProjectsOverview> {
        const scope = this.ownScope(userId);
        if (!scope || !(await this.enrolled()).includes(userId)) return {projects:[]};
        const {serverId, mapping} = scope;
        const remote = await this.adminCells();
        if (!remote?.listManagedProjects) throw new FSError('ECAPABILITY', 'Registered Cells project inspection unavailable');
        const [projects, rows] = await Promise.all([openUser(userId), remote.listManagedProjects(mapping.connectionId, serverId)]);
        return {serverId, projects:rows.flatMap(project => {
            if (!ownedProject(project, userId)) return [];
            const policy = projects.remoteMounts?.managedAttachment?.(serverId, project.id);
            if (policy?.state === 'revoked') return [];
            return [{id:project.id, name:project.name, access:policy?.access === 'ro' ? 'ro' : writableProject(project),
                mounted:policy?.state === 'active', detachedAt:policy?.detachedAt}];
        })};
    }

    async ownMount(userId: string, serverProjectId: string, openUser: (id: string) => Promise<ApplicationRuntime['projects']>,
        authorize: () => Promise<boolean>, loginStarted?: number) {
        const scope = this.ownScope(userId);
        if (!scope || !(await this.enrolled()).includes(userId)) throw new FSError('EACCES', 'A dedicated identity on the assigned VMM is required');
        const {serverId, mapping} = scope, remote = await this.adminCells();
        if (!remote?.readManagedProject) throw new FSError('ECAPABILITY', 'Registered Cells project inspection unavailable');
        const {connection, project} = await remote.readManagedProject(mapping.connectionId, serverId, serverProjectId);
        if (!ownedProject(project, userId)) throw new FSError('EACCES', 'Only the current Cells principal can attach this project');
        const projects = await openUser(userId);
        const prior = projects.remoteMounts?.managedAttachment?.(serverId, project.id) ?? null;
        if (prior?.state === 'revoked') throw new FSError('EACCES', 'Administrator revoked this project');
        if (loginStarted !== undefined && (prior?.detachedAt ?? 0) >= loginStarted)
            throw new FSError('ECONFLICT', 'Project was detached after login');
        const access = prior?.access === 'ro' ? 'ro' : writableProject(project);
        const configured = access === 'rw' && prior?.bindingId === mapping.bindingId ? prior.harnessProfileIds : [];
        const profiles = configured.length && remote.managedProjectHarnesses
            ? (await remote.managedProjectHarnesses(mapping.connectionId, serverId, project.id)).profiles : [];
        const grants = projectMounts(connection, project, access, mapping.bindingId, configured.filter(id => profiles.some(profile => profile.id === id)));
        if (!await authorize()) throw new FSError('EACCES', 'User authorization changed during project verification');
        const attached = await projects.attachOwnCellsProject(project.name, grants.map(mount => ({...mount, selfManaged:true})), prior);
        return {projectId:attached.project.id, path:attached.path};
    }

    async harnessOptions(userId: string, serverId: string, serverProjectId: string): Promise<CellsHarnessOptions> {
        if (!(await this.enrolled()).includes(userId)) throw new FSError('EACCES', 'An enrolled user is required');
        const mapping = this.identities.mapping(userId, serverId);
        if (!mapping.dedicated) return {profiles: [], reason: 'dedicatedIdentity'};
        const remote = await this.adminCells();
        if (!remote?.readManagedProject || !remote.managedProjectHarnesses) return {profiles: [], reason: 'unsupportedNode'};
        return remote.managedProjectHarnesses(mapping.connectionId, serverId, serverProjectId);
    }

    async list(userId: string, serverId: string): Promise<CellsProjectChoice[]> {
        if (!(await this.enrolled()).includes(userId)) throw new FSError('EACCES', 'An enrolled user is required');
        const mapping = this.identities.mapping(userId, serverId), remote = await this.adminCells();
        if (!remote?.listManagedProjects) throw new FSError('ECAPABILITY', 'Registered Cells project inspection unavailable');
        return (await remote.listManagedProjects(mapping.connectionId, serverId)).map(project => ({
            id: project.id, name: project.name, access: project.access === 'rw' && project.capabilities?.fileWrite ? 'rw' : 'ro',
        }));
    }

    async listAssigned(userId: string, serverId: string, openUser: (id: string) => Promise<ApplicationRuntime['projects']>): Promise<CellsProjectAssignment[]> {
        if (!(await this.enrolled()).includes(userId)) throw new FSError('EACCES', 'An enrolled user is required');
        const projects = await openUser(userId);
        return (await projects.storedProjectSummaries()).flatMap(({id, name}) => {
            const root = projects.remoteMounts?.list(id).find(mount => mount.at === '/');
            return root?.managed === 'active' && root.serverId === serverId && root.serverProjectId
                ? [{id, name, serverProjectId: root.serverProjectId, access: root.access, ...(root.harnessProfileIds?.length && {harnessProfileIds: root.harnessProfileIds})}] : [];
        });
    }

    async apply(input: unknown, openUser: (id: string) => Promise<ApplicationRuntime['projects']>, authorize: () => Promise<boolean>) {
        const parsed = change.safeParse(input);
        if (!parsed.success) throw new FSError('EINVAL', 'Invalid managed Cells project assignment');
        const request = parsed.data;
        if (!await authorize() || !(await this.enrolled()).includes(request.userId))
            throw new FSError('EACCES', 'Verified administrator and enrolled user required');
        if (request.access === 'none') return this.revoke(request, openUser);
        if (!this.serverAllowed(request.userId, request.serverId)) throw new FSError('EACCES', 'Cells project is outside the assigned VMM');
        if (request.access === 'ro' && request.harnessProfileIds?.length)
            throw new FSError('EINVAL', 'Read-only file grants cannot start native sessions');
        const mapping = this.identities.mapping(request.userId, request.serverId), remote = await this.adminCells();
        if (!remote?.readManagedProject) throw new FSError('ECAPABILITY', 'Registered Cells project inspection unavailable');
        const {connection, project} = await remote.readManagedProject(mapping.connectionId, request.serverId, request.serverProjectId);
        const projects = await openUser(request.userId);
        const previous = projects.remoteMounts?.list(request.projectId).find(mount => mount.at === '/' && mount.managed);
        const harnessProfileIds = request.access === 'rw'
            ? [...new Set(request.harnessProfileIds ?? previous?.harnessProfileIds)].sort() : [];
        if (harnessProfileIds.length) {
            if (!mapping.dedicated)
                throw new FSError('EACCES', 'Harness sessions require a dedicated Cells identity and writable project');
            if (!remote.managedProjectHarnesses) throw new FSError('ECAPABILITY', 'Cells Harness catalog unavailable');
            const available = await remote.managedProjectHarnesses(mapping.connectionId, request.serverId, request.serverProjectId);
            if (harnessProfileIds.some(id => !available.profiles.some(profile => profile.id === id)))
                throw new FSError('EACCES', 'A selected Harness profile is unavailable for the project');
        }
        const mounts = projectMounts(connection, project, request.access, mapping.bindingId, harnessProfileIds);
        if (!await authorize()) throw new FSError('EACCES', 'Administrator enrollment changed during verification');
        const result = await projects.assignManagedCellsProject(request.projectId, project.name, mounts);
        return {userId: request.userId, projectId: result.project.id, name: result.name, access: request.access};
    }

    private async revoke(request: z.infer<typeof target>, openUser: (id: string) => Promise<ApplicationRuntime['projects']>) {
        const remote = (await openUser(request.userId)).remoteMounts;
        if (!remote?.revokeManagedProject) throw new FSError('ECAPABILITY', 'Managed Cells access unavailable');
        await remote.revokeManagedProject(request.projectId);
        return {...request, access: 'none' as const};
    }

    async proxySource(userId:string, localId:string, mounts:ProjectRemoteMountService, nativeProfileId?:string) {
        const current=()=>mounts.list(localId).find(m=>m.at==='/'&&m.managed==='active');
        const root=current();
        if (!root?.serverId || !root.serverProjectId || root.serverProjectRevision===undefined
            || nativeProfileId && (!root.capabilities?.sessionControl || !root.harnessProfileIds?.includes(nativeProfileId)))
            throw new FSError('EACCES','Managed Cells project required');
        const {serverId,serverProjectId:projectId,serverProjectRevision:revision}=root;
        if(nativeProfileId)this.admitHarness?.(userId,serverId,nativeProfileId);
        const mapping=this.identities.mapping(userId,serverId);
        const {remote,connection}=await this.connection(userId,root);
        if(!mapping.dedicated||!remote.readManagedProject||connection.anonymous)throw new FSError('EACCES','Dedicated mapping required');
        const {project}=await remote.readManagedProject(mapping.connectionId,serverId,projectId);
        if(project.id!==projectId||project.revision!==revision||project.authorization?.principalId!==mapping.principalId
            ||project.authorization?.revision!==mapping.authorizationRevision)
            throw new FSError('EACCES','Cells project changed');
        const verify=async()=>{
            if(nativeProfileId)this.admitHarness?.(userId,serverId,nativeProfileId);
            const candidate=current();
            if(!candidate||JSON.stringify(candidate)!==JSON.stringify(root)||!this.identities.mapping(userId,serverId).dedicated)
                throw new FSError('EACCES','Proxy mapping changed');
            const active=await this.connection(userId,candidate);
            if(active.connection.endpoint!==connection.endpoint||active.connection.credentialRef!==connection.credentialRef)
                throw new FSError('EACCES','Proxy connection changed');
        };
        return {serverId,projectId,revision,principalId:mapping.principalId,authorizationRevision:mapping.authorizationRevision,
            username:connection.username,endpoint:connection.endpoint,verify,
            watch:(close:()=>void)=>watchProxy(this.identities,serverId,mounts,remote,verify,close),
            credential:()=>remote.managedCredential!(connection.credentialRef)};
    }

    private async connection(userId: string, mount: ProjectRemoteMount) {
        if (!this.serverAllowed(userId, mount.serverId!)) throw new FSError('EACCES', 'Cells project is outside the assigned VMM');
        const mapping = this.identities.mapping(userId, mount.serverId!);
        if ((mount.selfManaged || mount.harnessProfileIds?.length) && !mapping.dedicated) throw new FSError('EACCES', 'Cells session identity is no longer dedicated');
        if (mapping.bindingId !== mount.managedIdentity || mapping.principalId !== mount.authorization?.principalId
            || mapping.authorizationRevision !== mount.authorization.revision)
            throw new FSError('EACCES', 'Cells identity mapping changed; assign the project again');
        const remote = await this.adminCells();
        if (!remote?.managedConnection || !remote.managedCredential) throw new FSError('ECAPABILITY', 'Managed Cells connection unavailable');
        const connection = remote.managedConnection(mapping.connectionId, mount.serverId!, mapping.principalId, mapping.authorizationRevision);
        return {remote, connection};
    }
}

function watchProxy(identities:CellsIdentities,serverId:string,mounts:ProjectRemoteMountService,
    admin:ProjectRemoteMountService,verify:()=>Promise<void>,close:()=>void) {
    let active=true;
    const check=()=>{void verify().catch(()=>{if(active)close();});};
    const stop=identities.onChange(id=>{if(serverId===id)check();});
    const sources=[...new Set([mounts,admin])];
    const unsubscribe=sources.map(service=>service.onChange(change=>{if(change?.kind!=='status')check();}));
    return ()=>{active=false;stop();for(const off of unsubscribe)off();};
}

function ownedProject(project: RemoteProject, userId: string): boolean {
    return (project as RemoteProject & {owner?: unknown}).owner === userId && project.authorization?.principalId === userId;
}

function writableProject(project: RemoteProject): 'ro' | 'rw' {
    return project.access === 'rw' && project.capabilities?.fileWrite ? 'rw' : 'ro';
}

function projectMounts(connection: RemoteFileSystemConfig, project: RemoteProject, access: 'ro' | 'rw', managedIdentity: string, harnessProfileIds: string[]): ProjectRemoteMount[] {
    if (access === 'rw' && (project.access !== 'rw' || !project.capabilities?.fileWrite))
        throw new FSError('EROFS', 'The mapped Cells account has read-only access to this project');
    const declarations = [{alias: project.alias, path: project.path, at: '/workspace', access: project.access}, ...project.mounts];
    return declarations.map(item => {
        if (item.at !== '/workspace' && !item.at.startsWith('/workspace/'))
            throw new FSError('EACCES', 'Cells mount is outside the registered project');
        return {managed: 'active', managedIdentity, endpoint: connection.endpoint, serverId: connection.serverId, authorization: connection.authorization,
            credentialRef: randomUUID(), mountId: randomUUID(), alias: item.alias, root: normalizeVirtualPath('/' + item.path),
            at: item.at.slice('/workspace'.length) || '/', access: access === 'ro' ? 'ro' : item.access,
            serverProjectId: project.id, serverProjectRevision: project.revision,
            ...(item.at === '/workspace' && harnessProfileIds.length && {harnessProfileIds}),
            capabilities: {fileRead: true, fileWrite: access === 'rw' && item.access === 'rw', run: false,
                sessionRead: item.at === '/workspace' && harnessProfileIds.length > 0,
                sessionControl: item.at === '/workspace' && harnessProfileIds.length > 0}};
    });
}

function assertProjectRequest(input: Parameters<typeof fetch>[0], init: RequestInit | undefined, mount: ProjectRemoteMount, endpoint: string) {
    const target = new URL(input instanceof Request ? input.url : String(input)), base = new URL(endpoint.replace(/\/$/, '') + '/');
    const route = target.pathname.slice(base.pathname.length), headers = new Headers(init?.headers);
    if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)
        || (route !== 'v1/exports' && !route.startsWith(`v1/fs/${mount.alias}/`))
        || headers.get('x-fsagent-project') !== mount.serverProjectId
        || headers.get('x-fsagent-project-revision') !== String(mount.serverProjectRevision)
        || headers.get('x-fsagent-project-readonly') !== String(mount.access === 'ro'))
        throw new FSError('EACCES', 'Request is outside the assigned Cells project');
}


function revalidatedSessionFetch(endpoint: string, fetch: typeof globalThis.fetch, revalidate: () => Promise<void>): typeof globalThis.fetch {
    const base = new URL(endpoint.replace(/\/$/, '') + '/');
    return async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname))
            throw new FSError('EACCES', 'Cells session transport left the assigned server');
        await revalidate();
        const response = await fetch(input, {...init, redirect:'error'});
        if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) return response;
        const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
            async transform(chunk, stream) {await revalidate(); stream.enqueue(chunk);},
        }));
        return new Response(body, {status:response.status, headers:response.headers});
    };
}
