import type {ApplicationViewSources} from '@nestos/app-contracts/services';

type Update = ApplicationViewSources['remoteStatus'];
type Row = Update['rows'][number];

type Entry = {position: number; content: string; observedAt: number};

function identity(row: Row): string {
    return JSON.stringify([row.profileId, row.sessionId]);
}

function signature(row: Row): string {
    return JSON.stringify({...row, observation: {...row.observation, observedAt: undefined}});
}

/** Keep immutable comparison data even when the driver mutates a previously returned observation. */
export class StatusProjection {
    private revision = 0;
    private baseline?: Map<string, Entry>;
    reset(): void {this.baseline = undefined;}

    next(projectId: string, rows: Update['rows']): Update | undefined {
        const previous = this.baseline, current = new Map<string, Entry>();
        const order: number[] = [], changed: Row[] = [], observedAt: [number, number][] = [];
        for (const [position, row] of rows.entries()) {
            const key = identity(row), prior = previous?.get(key), content = signature(row);
            if (current.has(key)) {this.reset(); return {projectId, rows, revision: ++this.revision};}
            current.set(key, {position, content, observedAt: row.observation.observedAt});
            if (!prior || prior.content !== content) order.push(-changed.push(row));
            else {
                order.push(prior.position);
                if (prior.observedAt !== row.observation.observedAt) observedAt.push([position, row.observation.observedAt]);
            }
        }
        this.baseline = current;
        if (!previous || changed.length === rows.length && rows.length > 0)
            return {projectId, rows, revision: ++this.revision};
        if (!observedAt.length && previous.size === rows.length && order.every((index, i) => index === i)) return;
        const base = this.revision;
        return {projectId, rows: changed, revision: ++this.revision, delta: {base, order, observedAt}};
    }
}
