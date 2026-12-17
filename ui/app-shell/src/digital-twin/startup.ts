import type {TwinStartupSelector} from '@nestos/app-contracts/services';

/** Explicit workspace routes require their own authorized service binding. */
export function initialTwinRequest(resource = '/'): TwinStartupSelector | undefined {
    const [, name, detail] = resource.split('/');
    const page = name || 'overview';
    if (page === 'overview' || page === 'profile' || page === 'goals' || page === 'memories') return {page};
    if (page !== 'runs') return;
    if (!detail) return {page};
    try {
        const runId = decodeURIComponent(detail);
        if (runId.length <= 256) return {page, runId};
    } catch { /* The workspace handles malformed navigation. */ }
}
