import {createModuleLogger, randomUUID} from '@nestos/common';
import {readWorkbenchSnapshot, type WorkbenchStatePort} from '@nestos/workbench';

import {workbenchStorageKey, workbenchStoragePrefix as prefix} from './workbench-storage-key';
const retentionMs = 3 * 24 * 60 * 60 * 1000;
const log = createModuleLogger('workbench-state');

export class ClientWorkbenchState {
    constructor(private readonly owner: string, private readonly beginNavigation?: () => () => void) {
        this.local('cleanup', storage => {
            for (let index = storage.length - 1; index >= 0; index--) {
                const key = storage.key(index);
                if (!key?.startsWith(prefix)) continue;
                const raw = storage.getItem(key);
                if (raw && this.expired(raw)) storage.removeItem(key);
            }
        });
    }

    port(scope: string): WorkbenchStatePort {
        const key = workbenchStorageKey(this.owner, scope);
        let snapshot = this.local('restore', storage => {
            const raw = storage.getItem(key);
            return raw && !this.expired(raw) ? readWorkbenchSnapshot(JSON.parse(raw).snapshot) : undefined;
        });
        let depth = 0;
        let pending = false;
        const persist = () => {
            if (depth) { pending = true; return; }
            pending = false;
            this.local('save', storage => {
                storage.setItem(key, JSON.stringify({accessedAt: Date.now(), snapshot}));
            });
        };
        return {
            load: () => { if (snapshot) persist(); return snapshot; },
            save: value => { snapshot = value; persist(); },
            begin: () => {
                const endNavigation = this.beginNavigation?.();
                depth++;
                let ended = false;
                return () => {
                    if (ended) return;
                    ended = true;
                    depth--;
                    if (!depth && pending) persist();
                    endNavigation?.();
                };
            },
        };
    }

    private expired(raw: string): boolean {
        try {
            const record = JSON.parse(raw);
            return !Number.isFinite(record?.accessedAt) || Date.now() - record.accessedAt >= retentionMs;
        } catch { return true; }
    }

    private local<T>(stage: string, run: (storage: Storage) => T): T | undefined {
        const started = performance.now();
        try {
            return run(globalThis.sessionStorage);
        } catch (error) {
            log.warn('windows.local-state', {operationId: randomUUID(), stage, result: 'failure',
                code: error instanceof Error ? error.name : 'STORAGE_FAILED', durationMs: Math.round(performance.now() - started)});
        }
    }
}
