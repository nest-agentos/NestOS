import {CELLS_PROJECT_ACCESS_ENDPOINT} from '@nestos/app-contracts/user-permissions';
import type {IncomingMessage, ServerResponse} from './message-types';
import {randomUUID} from 'node:crypto';
import {FSError} from '@nestos/vfs-core';
import {diagnosticContext} from '@nestos/common';
import type {ProjectRemoteMountService} from '@nestos/app-contracts/services';
import type {AuditPort} from '../logging/audit-log';
import type {CellsIdentities} from './cells-identities';
import {json, readJson} from './http-response';
import {userErrorCode} from './user-application';

export type UserPermissionsApi = (request: IncomingMessage, response: ServerResponse, actor: string, authorize: () => Promise<boolean>) => Promise<void>;

interface ProjectPermissions {
    assign(input: unknown, authorize: () => Promise<boolean>): Promise<unknown>;
    list(userId: string, serverId: string): Promise<unknown>;
    listAssigned(userId: string, serverId: string): Promise<unknown>;
    harnessOptions(userId: string, serverId: string, projectId: string): Promise<unknown>;
}
export function cellsIdentityApi(identities: CellsIdentities, audit: AuditPort, enrolled: () => Promise<string[]>,
    adminCells: () => Promise<ProjectRemoteMountService | undefined>,
    projectPermissions: ProjectPermissions): UserPermissionsApi {
    const projects = projectAccessApi(audit, projectPermissions);
    return async (request, response, actor, authorize) => {
        if (new URL(request.url ?? '/', 'https://localhost').pathname === CELLS_PROJECT_ACCESS_ENDPOINT)
            return projects(request, response, actor, authorize);
        const operationId = randomUUID(), started = Date.now(), operation = request.method === 'GET' ? 'cells.identity.read' : 'cells.identity.replace';
        let stage = 'authorize';
        const event = (result: string, code?: string) => audit.write({...diagnosticContext(), event: operation, userId: actor,
            operation, operationId, stage, result, code, durationMs: Date.now() - started});
        try {
            if (request.method === 'GET') {
                stage = 'read'; const overview = await readOverview(identities, actor, enrolled, adminCells);
                event('success'); json(response, 200, overview);
                return;
            }
            if (request.method !== 'POST') throw new FSError('EINVAL', 'Cells identity mapping requires GET or POST');
            if (actor !== 'admin' || !await authorize()) throw new FSError('EACCES', 'Cells identity mapping requires a NestOS administrator');
            stage = 'read'; const input = await readJson(request), remote = await adminCells();
            if (!remote?.verifyCellsIdentity) throw new FSError('ECAPABILITY', 'Cells identity verification unavailable');
            stage = 'verify-and-commit';
            const receipt = await identities.replace(input, new Set(await enrolled()), (id, serverId) => remote.verifyCellsIdentity!(id, serverId), authorize);
            event('success'); json(response, 200, receipt);
        } catch (error) {event('failure', userErrorCode(error, 'CELLS_IDENTITY_UPDATE_FAILED')); throw error;}
    };
}

async function readOverview(identities: CellsIdentities, actor: string, enrolled: () => Promise<string[]>,
    adminCells: () => Promise<ProjectRemoteMountService | undefined>) {
    const admin = actor === 'admin';
    const [connections, users] = admin ? await Promise.all([adminCells().then(candidateConnections), enrolled()]) : [];
    return {account: {id: actor, home: '/home/' + actor, canConfigureCellsMounts: admin}, nodes: identities.list(actor), connections, users};
}

function candidateConnections(remote: ProjectRemoteMountService | undefined) {
    return (remote?.connections() ?? []).flatMap(connection => {
        const {id, name, serverId, protocol, anonymous, authorization} = connection;
        return serverId && protocol !== 'webdav' && !anonymous && authorization
            ? [{id, name, serverId, principalId: authorization.principalId, authorizationRevision: authorization.revision}]
            : [];
    });
}

function projectAccessApi(audit: AuditPort, projects: ProjectPermissions): UserPermissionsApi {
    return async (request, response, actor, authorize) => {
        const operationId = randomUUID(), started = Date.now(), operation = 'cells.project.access';
        let stage = 'authorize';
        const event = (result: string, code?: string) => audit.write({...diagnosticContext(), event: operation, userId: actor,
            operation, operationId, stage, result, code, durationMs: Date.now() - started});
        try {
            if (actor !== 'admin' || !await authorize()) throw new FSError('EACCES', 'Cells project assignment requires a NestOS administrator');
            if (request.method === 'GET') {
                const query = new URL(request.url ?? '/', 'https://localhost').searchParams;
                const user = query.get('userId') ?? '', node = query.get('serverId') ?? '';
                const view = query.get('view');
                stage = view === 'assigned' ? 'list-assigned' : view === 'harnesses' ? 'list-harnesses' : 'list';
                const choices = await readProjectAccess(projects, user, node, view, query.get('serverProjectId'));
                event('success'); json(response, 200, choices);
                return;
            }
            if (request.method !== 'POST') throw new FSError('EINVAL', 'Cells project permissions require GET or POST');
            stage = 'read'; const input = await readJson(request);
            stage = 'apply'; const receipt = await projects.assign(input, authorize);
            event('success'); json(response, 200, receipt);
        } catch (error) {event('failure', userErrorCode(error, 'CELLS_PROJECT_ACCESS_FAILED')); throw error;}
    };
}


function readProjectAccess(projects: ProjectPermissions, userId: string, serverId: string, view: string | null, projectId: string | null) {
    if (view === 'harnesses') {
        if (!projectId || !/^[a-zA-Z0-9_-]{1,128}$/.test(projectId)) throw new FSError('EINVAL', 'Invalid Cells project ID');
        return projects.harnessOptions(userId, serverId, projectId);
    }
    return view === 'assigned' ? projects.listAssigned(userId, serverId) : projects.list(userId, serverId);
}
