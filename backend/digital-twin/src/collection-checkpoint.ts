import type {ToolVFSContext} from '@nestos/tools/contracts';
import type {TwinScanStore} from './scan-store';
import type {TwinScanRun} from './scan-domain';
import {write} from './records';
import {collectionProgress} from './collection-progress';

type Cursor = {cursor: string; planRevision: string};

// A continuation can cross runs of the same rule, never a change of target or authority.
export function checkpointPort(store: TwinScanStore, id: string, planId: string, revision: string,
    authorize: () => Promise<void>, notify: () => void): Pick<ToolVFSContext, 'readCollectionCheckpoint' | 'saveCollectionCheckpoint'> {
    const key = 'collector:' + (planId || id);
    const load = () => store.records.get<Cursor>('checkpoint', key);
    return {
        async readCollectionCheckpoint() {
            await authorize();
            const saved = await load();
            return saved?.data.planRevision === revision ? saved.data.cursor : undefined;
        },
        async saveCollectionCheckpoint(cursor, value) {
            const progress = collectionProgress({collection: value});
            if (!progress || typeof cursor !== 'string' || cursor.length > 32000) throw new Error('TWIN_COLLECTION_RESULT_INVALID');
            await authorize();
            const [saved, run] = await Promise.all([load(), store.records.get<TwinScanRun>('scan-run', id)]);
            if (!run || run.data.state !== 'running' || run.data.planRevision !== revision) throw new Error('TWIN_SCAN_PLAN_STALE');
            const conditions = [await store.fence(run.data.fence)];
            if (planId) conditions.push({family:'scan-plan', id:planId, expectedRevision:revision});
            await store.commit([write('checkpoint', key, {cursor, planRevision:revision}, saved?.revision ?? null),
                write('scan-run', id, {...run.data, collectionProgress:progress}, run.revision)], conditions);
            notify();
        },
    };
}
