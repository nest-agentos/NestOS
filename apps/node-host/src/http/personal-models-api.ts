import {randomUUID} from 'node:crypto';
import {FSError} from '@nestos/vfs-core';
import {diagnosticContext} from '@nestos/common';
import {z} from 'zod';
import type {LLMDeviceDriver} from '@nestos/kernel-adapters/llm/core';
import type {AuditPort} from '../logging/audit-log';
import {personalConnectionId, personalModelInput} from '../storage/personal-models';
import type {UserPermissionsApi} from './user-permissions-api';
import {json, readJson} from './http-response';
import {userErrorCode} from './user-application';

const input = z.discriminatedUnion('action', [
    z.strictObject({action: z.literal('save'), connection: personalModelInput}),
    z.strictObject({action: z.literal('remove'), id: personalConnectionId}),
]);

export function personalModelsApi(audit: AuditPort, get: (userId: string) => Promise<LLMDeviceDriver>): UserPermissionsApi {
    return async (request, response, ownerId, authorize) => {
        const operation = request.method === 'GET' ? 'model.personal.read' : 'model.personal.change';
        const operationId = randomUUID(), started = Date.now();
        let stage = 'authorize';
        const report = (result: string, code?: string) => audit.write({...diagnosticContext(), event: operation, operation,
            operationId, userId: ownerId, stage, result, code, durationMs: Date.now() - started});
        try {
            if (!await authorize()) throw new FSError('EACCES', 'Personal model account changed; reload');
            if (request.method === 'GET') {
                stage = 'overview'; const result = await (await get(ownerId)).personalModelOverview();
                report('success'); json(response, 200, result); return;
            }
            if (request.method !== 'POST') throw new FSError('EINVAL', 'Personal model settings require GET or POST');
            stage = 'validate'; const parsed = input.safeParse(await readJson(request));
            if (!parsed.success) throw new FSError('EINVAL', 'Invalid personal model connection');
            stage = 'commit'; const driver = await get(ownerId), change = parsed.data;
            if (!await authorize()) throw new FSError('EACCES', 'Personal model account changed; reload');
            const result = change.action === 'save' ? await driver.savePersonalModel(change.connection)
                : await driver.removePersonalModel(change.id).then(() => ({id: change.id}));
            report('success'); json(response, 200, result);
        } catch (error) {report('failure', userErrorCode(error, 'MODEL_PERSONAL_FAILED')); throw error;}
    };
}
