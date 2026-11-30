import {randomUUID} from 'node:crypto';
import {diagnosticContext} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';
import {userModuleChange, type UserModulePermissions} from '../storage/user-module-permissions';
import type {AuditPort} from '../logging/audit-log';
import type {UserPermissionsApi} from './user-permissions-api';
import {json, readJson} from './http-response';
import {userErrorCode} from './user-application';
import {validUserId} from './certificates';

export function userModulesApi(permissions: UserModulePermissions, audit: AuditPort, enrolled: () => Promise<string[]>,
    stopInactive: (id: string) => Promise<void>): UserPermissionsApi {
    return async (request, response, actor, authorize) => {
        const operation = request.method === 'GET' ? 'user.modules.read' : 'user.modules.change', operationId = randomUUID(), start = Date.now();
        let stage = 'authorize';
        const scope: Pick<import('../logging/audit-log').AuditEvent, 'policyTargetId' | 'policyRevisionBefore' | 'policyRevisionAfter'> = {};
        const report = (result: string, code?: string) => audit.write({...diagnosticContext(), event: operation, operation, userId: actor,
            operationId, stage, result, code, ...scope, durationMs: Date.now() - start});
        try {
            if (!await authorize()) throw new FSError('EACCES', 'Account changed; reload');
            if (request.method === 'GET') {
                stage = 'read'; const target = new URL(request.url ?? '/', 'https://localhost').searchParams.get('userId') ?? actor;
                const users = actor === 'admin' ? await enrolled() : undefined;
                if (!validUserId(target) || (users ? !users.includes(target) : target !== actor))
                    throw new FSError('EACCES', 'User permissions are unavailable');
                report('success'); json(response, 200, {policy: permissions.read(target), users});
                return;
            }
            if (request.method !== 'POST') throw new FSError('EINVAL', 'User permissions require GET or POST');
            if (actor !== 'admin') throw new FSError('EACCES', 'User permission changes require a NestOS administrator');
            stage = 'validate'; const parsed = userModuleChange.safeParse(await readJson(request));
            if (!parsed.success) throw new FSError('EINVAL', 'Invalid user module permissions');
            if (!(await enrolled()).includes(parsed.data.userId)) throw new FSError('ENOENT', 'Enrolled user not found');
            stage = 'commit';
            scope.policyTargetId = parsed.data.userId; scope.policyRevisionBefore = parsed.data.expectedRevision;
            const policy = await permissions.save(parsed.data, authorize);
            scope.policyRevisionAfter = policy.revision;
            if (!policy.active) await stopWithReceipt(stopInactive, policy.userId, report);
            report('success'); json(response, 200, policy);
        } catch (error) {report('failure', userErrorCode(error, 'USER_MODULE_POLICY_FAILED')); throw error;}
    };
}

async function stopWithReceipt(stop: (id: string) => Promise<void>, userId: string, report: (result: string, code?: string) => void) {
    try {await stop(userId);}
    catch (error) {
        report('cleanup-pending', userErrorCode(error, 'USER_RUNTIME_STOP_UNCONFIRMED'));
        throw Object.assign(new FSError('EIO', 'Account disabled; runtime shutdown could not be confirmed'), {outcome: 'committed'});
    }
}
