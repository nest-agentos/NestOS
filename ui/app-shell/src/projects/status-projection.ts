import type {ApplicationViewSources} from '@nestos/app-contracts/services';

type Update = ApplicationViewSources['remoteStatus'];

/** Only stream snapshots can serve as a delta baseline, never a filtered navigation page. */
export function expandStatus(previous: Update | undefined, update: Update): Update | undefined {
    const {delta, projectId, revision} = update;
    if (!delta) return update;
    if (!previous || previous.projectId !== projectId || previous.revision !== delta.base || revision !== delta.base + 1)
        return;
    const rows: Update['rows'][number][] = [];
    for (const index of delta.order) {
        if (!Number.isSafeInteger(index)) return;
        const row = index < 0 ? update.rows[-index - 1] : previous.rows[index];
        if (!row) return;
        rows.push(row);
    }
    for (const [index, observedAt] of delta.observedAt) {
        const row = rows[index];
        if (!Number.isSafeInteger(index) || !row || !Number.isFinite(observedAt)) return;
        rows[index] = {...row, observation: {...row.observation, observedAt}};
    }
    return {projectId, revision, rows};
}
