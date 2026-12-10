import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {FSError} from '@nestos/vfs-core';
import type {AuditPort} from '../logging/audit-log';
import type {UserPermissionsApi} from './user-permissions-api';
import {json, readJson} from './http-response';

export const USER_VMM_HELPER = '/usr/local/libexec/nestos-firecracker/user-vmm.py';
export const userVmmAvailable = () => process.platform === 'linux' && existsSync(USER_VMM_HELPER);
export const vmmUserId = z.string().regex(/^[a-z][a-z0-9-]{0,42}$/).refine(id => id !== 'admin');
const operationId = z.string().uuid();
const version = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
const plan = z.object({userId:vmmUserId, operationId, revision:z.string().regex(/^[a-f0-9]{64}$/)});
const command = z.discriminatedUnion('action', [
    plan.extend({action:z.enum(['create', 'delete', 'rollback', 'verify'])}).strict(),
    plan.extend({action:z.enum(['reset', 'upgrade']), imageVersion:version}).strict(),
]);

function helper(request: object): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const child = execFile('/usr/bin/sudo', ['-n', '--', USER_VMM_HELPER], {timeout:20_000, maxBuffer:512*1024}, (error, stdout) => {
            try {
                const result = JSON.parse(stdout);
                if (!error) return resolve(result);
                const reason = typeof result.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(result.code)
                    ? result.code : 'VMM_HELPER_FAILED';
                reject(Object.assign(new FSError('EIO', reason), {remoteCode:reason}));
            } catch {reject(new FSError('ECAPABILITY', 'VMM_HELPER_UNAVAILABLE'));}
        });
        child.stdin?.on('error', () => {});
        child.stdin?.end(JSON.stringify(request));
    });
}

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
                const result = target ? await readReceipt(target) : await helper({mode:'list', users:(await enrolled()).filter(user => user !== 'admin')});
                report('success'); json(response, 200, result); return;
            }
            if (request.method !== 'POST') throw new FSError('EINVAL', 'User VMM management requires GET or POST');
            const input = command.safeParse(await readJson(request));
            if (!input.success) throw new FSError('EINVAL', 'VMM_COMMAND_INVALID');
            id = input.data.operationId;
            if (!(await enrolled()).includes(input.data.userId) || !await authorize()) throw new FSError('EACCES', 'VMM_ACTION_NOT_AUTHORIZED');
            stage = 'submit'; const result = await helper({mode:'start', command: input.data});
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
    return helper({mode:'status', operationId:value});
}
