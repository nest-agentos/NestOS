import {createModuleLogger, randomUUID, t} from '@nestos/common';
import {resolveBrowserTarget, type BrowserTarget} from '@nestos/app-contracts';
import {showNameDialog} from '../files/project-dialog';

type Target = Extract<BrowserTarget, {kind: 'remote'}>;
export interface RemoteRemovalItem {
    id: string; target: Target;
    capability?: {delete?: boolean; archive?: boolean; archiveDisabled?: boolean};
}
const log = createModuleLogger('remote-session-removal');
function removalErrorCode(error: unknown): string {
    const code = (error as {code?: unknown} | null)?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'REMOTE_REMOVAL_FAILED';
}

export function remoteRemovalTarget(id: string): Target | undefined {
    if (!id.startsWith('/') || !(id.includes('/@harness/') || id.includes('/@entry:'))) return;
    try {
        const target = resolveBrowserTarget(id);
        if (target.kind === 'remote' && target.profileId && target.nativeSessionId) return target;
    } catch { /* An unavailable route has no remote removal action. */ }
}

export function remoteRemovalItems(items: readonly {id: string; metadata: {custom: Record<string, unknown>}}[]): RemoteRemovalItem[] | undefined {
    const result: RemoteRemovalItem[] = [];
    for (const item of items) {
        const target = remoteRemovalTarget(item.id);
        if (!target) return;
        result.push({id: item.id, target, capability: item.metadata.custom.nativeManagement as RemoteRemovalItem['capability']});
    }
    return result.length ? result : undefined;
}

export function canArchiveRemoteSessions(items: readonly RemoteRemovalItem[]): boolean {
    return items.length > 0 && items.every(item => !item.target.archived && item.capability?.archive && !item.capability.archiveDisabled);
}

export function canRemoveRemoteSessions(items: readonly RemoteRemovalItem[]): boolean {
    return items.length > 0 && (items.every(item => item.capability?.delete) || canArchiveRemoteSessions(items));
}

export function remoteSessionActionCapabilities(node: {id: string; metadata: {custom: Record<string, unknown>}}): string[] | undefined {
    const items = remoteRemovalItems([node]);
    if (!items) return;
    return [...items[0].capability?.delete ? ['delete'] : [], ...canArchiveRemoteSessions(items) ? ['archive'] : []];
}

const BATCH_CONCURRENCY = 4;

async function runBounded<T>(items: readonly T[], concurrency: number, signal: AbortSignal,
    worker: (item: T) => Promise<void>): Promise<void> {
    let cursor = 0;
    let firstError: unknown;
    const runners = Array.from({length: Math.min(concurrency, items.length)}, async () => {
        while (!signal.aborted && firstError === undefined) {
            const index = cursor++;
            if (index >= items.length) break;
            try {
                await worker(items[index]);
            } catch (error) {
                if (firstError === undefined) firstError = error;
                break;
            }
        }
    });
    await Promise.all(runners);
    if (firstError !== undefined) throw firstError;
}

/** Never replace deletion with archiving without the user's explicit confirmation. */
export async function confirmRemoteRemoval(items: readonly RemoteRemovalItem[], signal: AbortSignal,
    apply: (item: RemoteRemovalItem, command: {kind: 'delete' | 'archive'}) => Promise<void>): Promise<void> {
    if (!items.length || signal.aborted) return;
    const archive = items.some(item => !item.capability?.delete);
    if (archive && !canArchiveRemoteSessions(items))
        throw new Error(t('harness.removalUnavailable'));
    const detail = document.createElement('p');
    detail.textContent = t(archive ? 'harness.deleteToArchivePrompt' : 'harness.bulkDeletePrompt', {count: String(items.length)});
    const operationId = randomUUID(), completed = new Set<string>();
    await showNameDialog(t(archive ? 'harness.archive' : 'harness.delete'), '', signal, async () => {
        const started = Date.now();
        try {
            const pending = items.filter(item => !completed.has(item.id));
            await runBounded(pending, BATCH_CONCURRENCY, signal, async item => {
                await apply(item, {kind: archive ? 'archive' : 'delete'});
                completed.add(item.id);
            });
            log.info('remote.sessions.remove', {operationId, stage: archive ? 'archive' : 'delete', result: 'success', count: completed.size, durationMs: Date.now() - started});
        } catch (error) {
            log.warn('remote.sessions.remove', {operationId, stage: archive ? 'archive' : 'delete', result: 'failure', completed: completed.size,
                code: removalErrorCode(error), durationMs: Date.now() - started});
            throw error;
        }
    }, detail, {hideName: true, confirmLabel: t(archive ? 'harness.archive' : 'harness.delete')});
}

/** Archive selected remote sessions explicitly after verifying every item supports archiving. */
export async function confirmRemoteArchive(items: readonly RemoteRemovalItem[], signal: AbortSignal,
    apply: (item: RemoteRemovalItem, command: {kind: 'archive'}) => Promise<void>): Promise<void> {
    if (!items.length || signal.aborted) return;
    if (!canArchiveRemoteSessions(items))
        throw new Error(t('harness.removalUnavailable'));
    const detail = document.createElement('p');
    detail.textContent = t('harness.bulkArchivePrompt', {count: String(items.length)});
    const operationId = randomUUID(), completed = new Set<string>();
    await showNameDialog(t('harness.archive'), '', signal, async () => {
        const started = Date.now();
        try {
            const pending = items.filter(item => !completed.has(item.id));
            await runBounded(pending, BATCH_CONCURRENCY, signal, async item => {
                await apply(item, {kind: 'archive'});
                completed.add(item.id);
            });
            log.info('remote.sessions.archive', {operationId, stage: 'archive', result: 'success', count: completed.size, durationMs: Date.now() - started});
        } catch (error) {
            log.warn('remote.sessions.archive', {operationId, stage: 'archive', result: 'failure', completed: completed.size,
                code: removalErrorCode(error), durationMs: Date.now() - started});
            throw error;
        }
    }, detail, {hideName: true, confirmLabel: t('harness.archive')});
}
