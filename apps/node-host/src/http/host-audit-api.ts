import {isIP} from 'node:net';
import type {HostAuditRecord} from '@nestos/app-contracts';
import {FSError} from '@nestos/vfs-core';
import {readRecentAudit} from '../logging/auth-activity';
import {json} from './http-response';
import type {UserPermissionsApi} from './user-permissions-api';

const sources = {
    authentication: ['auth.accepted', 'auth.rejected', 'auth.account.change'],
    cells: ['cells.management', 'user.vmm'],
    extensions: ['extension.lifecycle'],
};
const all = Object.values(sources).flat();
const text = (value: unknown) => typeof value === 'string' && value.length <= 128 ? value : undefined;

export function hostAuditApi(file: string): UserPermissionsApi {
    return async (request, response, actor, authorize) => {
        if (actor !== 'admin' || !await authorize()) throw new FSError('EACCES', 'Administrator certificate required');
        if (request.method !== 'GET') return json(response, 405, {code:'AUDIT_METHOD_NOT_ALLOWED'});
        const query = new URL(request.url ?? '/', 'https://localhost').searchParams;
        const address = query.get('ip'), source = query.get('source');
        if (address && !isIP(address) || source && !Object.hasOwn(sources, source))
            return json(response, 400, {code:'AUDIT_FILTER_INVALID'});
        const selected = source ? sources[source as keyof typeof sources] : all;
        json(response, 200, await readRecentAudit(file, line => project(line, selected, address), 100));
    };
}

function project(line: string, kinds: string[], expectedIp: string | null): HostAuditRecord | undefined {
    if (!line || line.length > 8192) return;
    try {
        const data = JSON.parse(line);
        const time = text(data?.time), event = text(data?.event);
        if (!time || !event || !kinds.includes(event)) return;
        const ip = text(data.remoteAddress)?.replace(/^::ffff:/i, '');
        if (expectedIp && ip !== expectedIp.replace(/^::ffff:/i, '')) return;
        return {time, event, ip, account:text(data.userId), target:text(data.targetId ?? data.policyTargetId),
            operation:text(data.operation), stage:text(data.stage), result:text(data.result), code:text(data.code),
            operationId:text(data.operationId), durationMs:Number.isFinite(data.durationMs) ? data.durationMs : undefined};
    } catch {return undefined;}
}
