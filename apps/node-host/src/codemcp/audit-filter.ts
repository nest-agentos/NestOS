import {isIP} from 'node:net';
import type {CodeMcpAuditFilter} from '@nestos/app-contracts';
import {projectId} from './config';
import {CodeMcpError} from './store';

export function auditFilter(params: URLSearchParams): CodeMcpAuditFilter {
    const ip = params.get('ip') || undefined, project = params.get('projectId') || undefined, result = params.get('result') || undefined;
    if (ip && ip !== 'unknown' && !isIP(ip)) throw new CodeMcpError(400, 'INVALID_IP');
    if (project && !projectId.safeParse(project).success) throw new CodeMcpError(400, 'INVALID_PROJECT');
    if (result && !['success', 'error', 'unknown', 'accepted', 'aborted'].includes(result)) throw new CodeMcpError(400, 'INVALID_AUDIT_RESULT');
    const from = numberParam(params, 'from'), to = numberParam(params, 'to');
    if (from !== undefined && to !== undefined && from > to) throw new CodeMcpError(400, 'INVALID_AUDIT_TIME_RANGE');
    return {ip: ip && normalizeIp(ip), projectId: project, result, from, to, before: numberParam(params, 'before'), water: numberParam(params, 'water')};
}

export function normalizeIp(raw: string) {
    raw = raw.split('%', 1)[0];
    const address = raw.replace(/^::ffff:/i, '');
    if (isIP(address) === 4) return address;
    if (isIP(raw) !== 6) return 'unknown';
    const canonical = new URL(`http://[${raw}]`).hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
    if (!mapped) return canonical;
    return mapped.slice(1).flatMap(v => {const number = parseInt(v, 16); return [number >> 8, number & 255];}).join('.');
}

function numberParam(params: URLSearchParams, key: string) {
    const value = params.get(key);
    if (value === null) return undefined;
    const number = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(number)) throw new CodeMcpError(400, 'INVALID_AUDIT_CURSOR');
    return number;
}
