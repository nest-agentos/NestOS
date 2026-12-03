import {createModuleLogger, randomUUID, translatedValues} from '@nestos/common';
import {parseSessionRoute, resolveBrowserTarget} from '@nestos/app-contracts';
import type {SessionBrowserPort} from '@nestos/app-contracts/services';

type ReadTitles = NonNullable<SessionBrowserPort['readRemoteSessionTitles']>;
interface Tab {id: string; title: string}
const log = createModuleLogger('workbench-remote-tab');

export async function restoreRemoteTabTitles(tabs: readonly Tab[], read: ReadTitles,
    apply: (tab: Tab, prior: string, title: string) => void, signal: AbortSignal, knownTitle: (id: string) => string | undefined): Promise<void> {
    const remoteTabs = tabs.filter(tab => {
        try {
            const target = resolveBrowserTarget(parseSessionRoute(tab.id).path);
            return target.kind === 'remote' && !!target.nativeSessionId;
        } catch {return false;}
    });
    if (!remoteTabs.length) return;
    const placeholders = new Set(await translatedValues('harness.remoteSessions'));
    const pending = new Map<string, {tab: Tab; prior: string}>();
    for (const tab of remoteTabs) {
        if (signal.aborted) return;
        const prior = tab.title;
        if (prior && !placeholders.has(prior)) continue;
        const known = knownTitle(tab.id);
        if (known && !placeholders.has(known)) apply(tab, prior, known);
        else pending.set(tab.id, {tab, prior});
    }
    const paths = [...pending.keys()];
    for (let offset = 0; offset < paths.length && !signal.aborted; offset += 32) {
        const titles = await readBatch(read, paths.slice(offset, offset + 32), signal);
        if (signal.aborted) return;
        for (const {path, title} of titles) {
            const original = pending.get(path);
            if (original && title) apply(original.tab, original.prior, title);
        }
    }
}

async function readBatch(read: ReadTitles, paths: string[], signal: AbortSignal) {
    const operationId = randomUUID(), started = performance.now();
    try {
        const titles = await read(paths, {signal, operationId});
        log.debug('workbench.remote-tab.titles', {operationId, stage: 'read', result: 'success',
            requested: paths.length, resolved: titles.length, durationMs: Math.round(performance.now() - started)});
        return titles;
    } catch (error) {
        const code = (error as {code?: unknown})?.code;
        if (!signal.aborted) log.warn('workbench.remote-tab.titles', {operationId, stage: 'read', result: 'failure',
            code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'REMOTE_SESSION_TITLE_FAILED',
            durationMs: Math.round(performance.now() - started)});
        return [];
    }
}
