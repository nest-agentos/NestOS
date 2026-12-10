import {callUserVmmHelper, userVmmAvailable} from '@nestos/vmmmanager';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {FSError} from '@nestos/vfs-core';
import type {AuditPort} from '../logging/audit-log';
import type {UserPermissionsApi} from './user-permissions-api';
import {json, readJson} from './http-response';

export const vmmUserId = z.string().regex(/^[a-z][a-z0-9-]{0,42}$/).refine(id => id !== 'admin');
const operationId = z.string().uuid();
const version = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
const plan = z.object({userId:vmmUserId, operationId, revision:z.string().regex(/^[a-f0-9]{64}$/)});
const command = z.discriminatedUnion('action', [
    plan.extend({action:z.enum(['create', 'delete', 'rollback', 'verify'])}).strict(),
    plan.extend({action:z.enum(['reset', 'upgrade']), imageVersion:version}).strict(),
]);

export function userVmmApi(audit: AuditPort, enrolled: () => Promise<string[]>): UserPermissionsApi {
    return async (request, response, actor, authorize) => {
        const started = Date.now(), requestId = randomUUID();
        let stage = 'authorize';
        let id: string = requestId;
        const report = (result: string, code?: string) => audit.write({event:'user.vmm', operation:'user.vmm',
            operationId:id, userId:actor, stage, result, code, durationMs:Date.now()-started});
        try {
            if (actor !== 'admin' || !await authorize()) throw new FSError('EACCES', 'Administrator certificate required');
            if (!userVmmAvailable()) throw new FSError('ECAPABILITY', 'VMM_HELPER_UNAVAILABLE');
            stage = 'read'; const read = new URL(request.url ?? '/', 'https://localhost').searchParams;
            if (request.method === 'GET') {
                const target = read.get('operationId');
                const result = target ? await readReceipt(target) : await callUserVmmHelper({mode:'list', users:(await enrolled()).filter(user => user !== 'admin')});
                report('success'); json(response, 200, result); return;
            }
            if (request.method !== 'POST') throw new FSError('EINVAL', 'User VMM management requires GET or POST');
            const input = command.safeParse(await readJson(request));
            if (!input.success) throw new FSError('EINVAL', 'VMM_COMMAND_INVALID');
            id = input.data.operationId;
            if (!(await enrolled()).includes(input.data.userId) || !await authorize()) throw new FSError('EACCES', 'VMM_ACTION_NOT_AUTHORIZED');
            stage = 'submit'; const result = await callUserVmmHelper({mode:'start', command: input.data});
            report('success'); json(response, 202, result);
        } catch (error) {
            const reason = (error as {remoteCode?: string; code?: string});
            report('failure', reason.remoteCode ?? reason.code ?? 'VMM_ACTION_FAILED');
            throw error;
        }
    };
}

function readReceipt(value: string) {
    if (!operationId.safeParse(value).success) throw new FSError('EINVAL', 'VMM_OPERATION_ID_INVALID');
    return callUserVmmHelper({mode:'status', operationId:value});
}
