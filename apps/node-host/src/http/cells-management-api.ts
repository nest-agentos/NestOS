import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {FSError} from '@nestos/vfs-core';
import type {CellReceipt, ManagedCellRow} from '@nestos/app-contracts';
import type {AuditPort} from '../logging/audit-log';
import {json, readJson} from './http-response';
import type {UserPermissionsApi} from './user-permissions-api';

const helper = '/usr/local/libexec/nestos-firecracker/cells-manager.py';
const id = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/);
const operationId = z.string().uuid();
const safeSegment = (value: string) => value.split('/').slice(1).every(part => part.length > 0 && part !== '.' && part !== '..');
const hostPath = z.string().min(2).max(512).refine(v => v.startsWith('/') && !v.includes('\0') && !/[\r\n]/.test(v) && safeSegment(v));
const guestPath = z.string().min(6).max(256).refine(v => (v.startsWith('/workspace/') || v.startsWith('/home/')) && !v.includes('\0') && !/[\r\n]/.test(v) && safeSegment(v));
const subpath = z.string().min(1).max(256).refine(v => v.split('/').every(part => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== '.' && part !== '..'));
const subdirectory = z.object({path: subpath, readOnly: z.boolean()}).strict();
const base = z.object({id, operationId, revision: z.string().regex(/^[a-f0-9]{64}$/)});
const commands = z.union([
    base.extend({action: z.literal('start-host'), id: z.literal('firecracker-server')}).strict(),
    base.extend({action: z.enum(['enable','disable','start','stop'])}).strict(),
    base.extend({action: z.literal('upgrade'), upgrade: id}).strict(),
    base.extend({action: z.literal('layout'), layout: id}).strict(),
    base.extend({action: z.literal('resources'), vcpus: z.number().int().min(1).max(32),
        memoryMiB: z.number().int().min(128).max(65536)}).strict(),
    base.extend({action: z.literal('directory'), clear: z.literal(true)}).strict(),
    base.extend({action: z.literal('directory'), hostPath, guestPath, readOnly: z.boolean(),
        subdirectories: z.array(subdirectory).max(32).optional()}).strict(),
]);
class DriverError extends Error {}

export function cellsManagementApi(audit: AuditPort): UserPermissionsApi {
    return async (request, response, actor, authorize) => {
        if (actor !== 'admin' || !await authorize()) throw new FSError('EACCES', 'Administrator certificate required');
        const started = Date.now();
        let correlation: string = randomUUID(), action = 'read', target: string | undefined;
        const report = (stage: string, result: string, code: string, durationMs = Date.now() - started) => audit.write({
            event: 'cells.management', operation: 'cells.' + action, stage, result, code, durationMs,
            operationId: correlation, userId: actor, targetId: target, remoteAddress: request.socket.remoteAddress,
        });
        try {
            if (request.method === 'GET') {
                const receiptId = new URL(request.url ?? '/', 'https://localhost').searchParams.get('operationId');
                if (!receiptId) return json(response, 200, await call<ManagedCellRow[]>({mode:'list'}));
                correlation = operationId.parse(receiptId);
                const receipt = await call<CellReceipt>({mode:'receipt', operationId:correlation});
                action = receipt.action; target = receipt.id;
                if (receipt.state !== 'running' && receipt.state !== 'queued') report('receipt', receipt.state, receipt.code, receipt.durationMs);
                return json(response, 200, receipt);
            }
            if (request.method !== 'POST') return json(response, 405, {code:'CELLS_METHOD_NOT_ALLOWED'});
            const command = commands.parse(await readJson(request, undefined, 8192));
            correlation = command.operationId; action = command.action; target = command.id;
            if (!await authorize()) throw new FSError('EACCES', 'Administrator certificate required');
            const receipt = await call<CellReceipt>({mode:'submit', command});
            report('submit', receipt.state, receipt.code);
            json(response, 202, receipt);
        } catch (error) {
            if (error instanceof FSError) throw error;
            const code = error instanceof DriverError ? error.message : error instanceof z.ZodError ? 'CELLS_COMMAND_INVALID' : 'CELLS_HOST_UNAVAILABLE';
            report('request', 'failed', code);
            json(response, error instanceof z.ZodError ? 400 : status(code), {code});
        }
    };
}

function status(code: string) {
    if (code === 'CELLS_OPERATION_NOT_FOUND') return 404;
    if (code === 'CELLS_HOST_UNAVAILABLE') return 503;
    if (code.endsWith('_NOT_AUTHORIZED')) return 403;
    return 409;
}

function call<T>(input: object) {
    return new Promise<T>((resolve, reject) => {
        const child = execFile('/usr/bin/sudo', ['-n', '--', helper], {timeout: 15_000, maxBuffer: 512 * 1024}, (error, output) => {
            try {
                const value = JSON.parse(output);
                if (!error) return resolve(value as T);
                if (typeof value.code === 'string' && /^[A-Z_]{3,80}$/.test(value.code)) return reject(new DriverError(value.code));
            } catch { /* The helper is missing or did not produce a receipt. */ }
            reject(new DriverError('CELLS_HOST_UNAVAILABLE'));
        });
        child.stdin?.on('error', () => {});
        child.stdin?.end(JSON.stringify(input));
    });
}
