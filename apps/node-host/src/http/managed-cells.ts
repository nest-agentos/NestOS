import {randomUUID} from 'node:crypto';
import {createCellsDriver, type RemoteProject} from '@nestos/cells-driver';
import type {ApplicationRuntime, ManagedCellsAccess, ProjectRemoteMount} from '@nestos/app-core';
import type {ProjectRemoteMountService, RemoteFileSystemConfig} from '@nestos/app-contracts/services';
import {FSError, normalizeVirtualPath} from '@nestos/vfs-core';
import {z} from 'zod';
import type {CellsProjectAssignment, CellsProjectChoice} from '@nestos/app-contracts/user-permissions';
import type {AuditPort} from '../logging/audit-log';
import {tracedCellsFetch} from '../logging/request-trace';
import type {CellsIdentities} from './cells-identities';

const target = z.object({userId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    projectId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)});
const change = z.union([
    target.extend({access: z.literal('none')}).strict(),
    target.extend({access: z.enum(['ro', 'rw']), serverId: z.string().min(1).max(256),
        serverProjectId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)}).strict(),
]);

export class ManagedCells {
    constructor(private readonly identities: CellsIdentities, private readonly enrolled: () => Promise<string[]>,
        private readonly adminCells: () => Promise<ProjectRemoteMountService | undefined>) {}

    forUser(userId: string, audit: AuditPort): ManagedCellsAccess {
        const authorize = async (mount: ProjectRemoteMount) => {
            if (!(await this.enrolled()).includes(userId)) throw new FSError('EACCES', 'Cells project owner is no longer enrolled');
            await this.connection(userId, mount);
        };
        return {authorize, open: async (mount, revalidate, options) => {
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
                ? [{id, name, serverProjectId: root.serverProjectId, access: root.access}] : [];
        });
    }

    async apply(input: unknown, openUser: (id: string) => Promise<ApplicationRuntime['projects']>, authorize: () => Promise<boolean>) {
        const parsed = change.safeParse(input);
        if (!parsed.success) throw new FSError('EINVAL', 'Invalid managed Cells project assignment');
        const request = parsed.data;
        if (!await authorize() || !(await this.enrolled()).includes(request.userId))
            throw new FSError('EACCES', 'Verified administrator and enrolled user required');
        if (request.access === 'none') return this.revoke(request, openUser);
        const mapping = this.identities.mapping(request.userId, request.serverId), remote = await this.adminCells();
        if (!remote?.readManagedProject) throw new FSError('ECAPABILITY', 'Registered Cells project inspection unavailable');
        const {connection, project} = await remote.readManagedProject(mapping.connectionId, request.serverId, request.serverProjectId);
        const mounts = projectMounts(connection, project, request.access, mapping.bindingId);
        const projects = await openUser(request.userId);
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

    private async connection(userId: string, mount: ProjectRemoteMount) {
        const mapping = this.identities.mapping(userId, mount.serverId!);
        if (mapping.bindingId !== mount.managedIdentity || mapping.principalId !== mount.authorization?.principalId
            || mapping.authorizationRevision !== mount.authorization.revision)
            throw new FSError('EACCES', 'Cells identity mapping changed; assign the project again');
        const remote = await this.adminCells();
        if (!remote?.managedConnection || !remote.managedCredential) throw new FSError('ECAPABILITY', 'Managed Cells connection unavailable');
        const connection = remote.managedConnection(mapping.connectionId, mount.serverId!, mapping.principalId, mapping.authorizationRevision);
        return {remote, connection};
    }
}

function projectMounts(connection: RemoteFileSystemConfig, project: RemoteProject, access: 'ro' | 'rw', managedIdentity: string): ProjectRemoteMount[] {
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
            capabilities: {fileRead: true, fileWrite: access === 'rw' && item.access === 'rw', run: false, sessionRead: false, sessionControl: false}};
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
