import {createModuleLogger, randomUUID} from '@nestos/common';
import type {HourlyUsageRow, HarnessTokens} from '@nestos/cells-driver';
import {FSError, operationScope} from '@nestos/vfs-core';
import {mapConcurrent} from '../utils/map-concurrent';
import type {ProjectRemoteMountService} from './remote-mounts';

const log = createModuleLogger('project-hours');
type Host = Pick<ProjectRemoteMountService, 'estimateUsage' | 'projectHarness' | 'list'>;
const hour = 3600000;

function price(rows: HourlyUsageRow[], host: Host, observedAt: number) {
    const entries = rows.map((r,i) => ({id: String(i), turnId: null, modelId: r.modelId || null,
        providerId: r.providerId || null, tokens: r.tokens}));
    const totals: HarnessTokens = {inputTokens:0, outputTokens:0, cacheReadTokens:0, cacheWriteTokens:0, reasoningTokens:0};
    for (const row of rows) for (const key of Object.keys(totals) as (keyof HarnessTokens)[]) totals[key] += row.tokens[key];
    const quote = host.estimateUsage?.({sessionId:'hourly-report', revision:randomUUID(), scope:'transcript',
        source:'native-history', complete:true, observedAt, totals, entries});
    const prices = new Map(quote?.entries.map(entry => [entry.id,entry.costUsd]));
    return rows.map((row,i) => ({...row, costUsd:prices.get(String(i)) ?? null}));
}
function errorCode(error: unknown) {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'HARNESS_HOURLY_UNAVAILABLE';
}
export async function readProjectHours(host: Host, projectId: string, from: number, until: number) {
    if (![from,until].every(t => Number.isSafeInteger(t) && t >= 0 && t % hour === 0) || until <= from || until-from > 768*hour)
        throw new FSError('EINVAL', 'Invalid hourly usage range');
    const request = operationScope({timeoutMs: 15000});
    try {
        const client = await host.projectHarness(projectId, {...request.options, requireRegistered:true});
        try {
            const fingerprint = JSON.stringify(host.list(projectId));
            const {profiles} = await client.profiles(request.options);
            const results = await mapConcurrent(profiles.filter(p => p.projectRuntime), 2, async profile => {
                const profileId = profile.id;
                if (!profile.capabilities.hourlyUsage || !client.hourlyUsage) return {profileId, rows:[], code:'ECAPABILITY'};
                return readProfile(profileId, host, () => client.hourlyUsage!(profileId,from,until,request.options));
            });
            if (fingerprint !== JSON.stringify(host.list(projectId))) throw new FSError('ECONFLICT', 'Project authorization changed');
            return results;
        } finally {await client.close();}
    } finally {request.dispose();}
}
async function readProfile(profileId: string, host: Host, read: () => Promise<import('@nestos/cells-driver').HourlyUsage>) {
    const operationId = randomUUID(), started = Date.now();
    const fields = () => ({operationId, profileId, stage:'query', durationMs:Date.now()-started});
    try {
        const data = await read();
        const rows = price(data.rows, host, data.observedAt);
        log.info('harness.hourly', {...fields(), result:'success', count:rows.length, incomplete:data.incomplete});
        return {...data, profileId, rows, code:data.code ?? undefined};
    } catch (error) {
        const code = errorCode(error);
        log.warn('harness.hourly', {...fields(), result:'failure', code});
        return {profileId, rows:[], code};
    }
}
