import type {OwnCellsProjectsOverview} from '@nestos/app-contracts/user-permissions';
import {z} from 'zod';
import {FSError} from '@nestos/vfs-core';
import type {AuditPort} from '../logging/audit-log';
import type {UserPermissionsApi} from './user-permissions-api';
import {json, readJson} from './http-response';
import type {OwnVmmPreparation} from '@nestos/vmmmanager';

interface OwnProjectHost {
    ownCellsProjects(userId: string): Promise<OwnCellsProjectsOverview>;
    mountOwnCellsProject(userId: string, project: string, authorize: () => Promise<boolean>): Promise<{projectId: string; path: string}>;
}
const command = z.discriminatedUnion('action', [
    z.strictObject({action:z.literal('prepare'), operationId:z.string().uuid()}),
    z.strictObject({action:z.literal('mount'), operationId:z.string().uuid(),
        serverProjectId:z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)}),
]);

export function ownVmmProjectsApi(projects: OwnProjectHost, preparation: OwnVmmPreparation, audit: AuditPort): UserPermissionsApi {
    return async (request, response, userId, authorize) => {
        if (userId === 'admin' || !await authorize()) throw new FSError('EACCES', 'A verified ordinary account is required');
        if (request.method === 'GET') {json(response, 200, await projects.ownCellsProjects(userId)); return;}
        if (request.method !== 'POST') throw new FSError('EINVAL', 'User VMM projects require GET or POST');
        const parsed = command.safeParse(await readJson(request));
        if (!parsed.success) throw new FSError('EINVAL', 'Invalid user VMM project command');
        const input = parsed.data, started = Date.now();
        if (input.action === 'prepare') {
            if (!await authorize()) throw new FSError('EACCES', 'User authorization changed');
            json(response, 202, {operationId:preparation.start(userId, input.operationId)});
            return;
        }
        const event = {event:'cells.project.self-mount', operation:'cells.project.self-mount', operationId:input.operationId, userId, stage:'attach'};
        try {
            const result = await projects.mountOwnCellsProject(userId, input.serverProjectId, authorize);
            audit.write({...event, result:'success', durationMs:Date.now()-started});
            json(response, 200, result);
        } catch (error) {
            audit.write({...event, result:'failure', code:code(error), durationMs:Date.now()-started});
            throw error;
        }
    };
}

function code(error: unknown): string {
    const failure = error as {remoteCode?: string; code?: string};
    return failure?.remoteCode ?? failure?.code ?? 'OWN_VMM_PREPARATION_FAILED';
}
