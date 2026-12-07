import type {BlackboardEntry, BoardQuery, GuardedBoardEntry} from '@nestos/app-contracts/services';
import {fail} from './rules';

const priorities = {human_override: 0, decision: 1, claim: 2, open_question: 3, dead_end: 4, evidence: 5};
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const verification = 'Verify each cited evidence entry with read_entries before submitting its ID.';

function sorted(entries: readonly BlackboardEntry[]): BlackboardEntry[] {
    return [...entries].sort((a,b) => priorities[a.kind] - priorities[b.kind] || compare(a.entryId,b.entryId));
}

/** Budget uses the target model's injected token counter. Required context must fit as a whole. */
export function compileBoardContext(entries: readonly BlackboardEntry[], tokenBudget: number, tokens: (text: string) => number, revisions?:readonly unknown[], focus?:readonly string[], requiredLimit=tokenBudget) {
    const active = sorted(entries.filter(entry => entry.status === 'active' || entry.status === 'disputed'));
    const required = active.map(({entryId,kind,title,status,scopeTag,body,citations}) =>
        ({entryId,kind,title,status,scopeTag,citations,...(kind !== 'evidence' || status === 'disputed' ? {body} : {})}));
    const render = (details: Array<{entryId:string; body:string}>) => JSON.stringify({verification,...(focus?.length?{revisionFocusIds:focus.filter(id=>active.some(e=>e.entryId===id))}:{}),entries:required,details,...(revisions?.length?{revisionDiffs:revisions}:{})});
    const details: Array<{entryId:string; body:string}> = [];
    if (tokens(render(details)) > requiredLimit) return fail('CONTEXT_BUDGET_EXCEEDED');
    for (const {entryId,kind,status,body} of active) {
        if (kind !== 'evidence' || status === 'disputed') continue;
        details.push({entryId,body});
        if (tokens(render(details)) > tokenBudget) details.pop();
    }
    return render(details);
}

export function diffBlackboard(before: readonly BlackboardEntry[], after: readonly BlackboardEntry[]) {
    const prior = new Map(before.map(row => [row.entryId,row]));
    const added: string[] = [], modified: string[] = [], overturned: string[] = [], deadEnds: string[] = [];
    for (const row of sorted(after)) {
        const old = prior.get(row.entryId);
        if (!old) added.push(row.entryId);
        else if (!sameEntry(old,row)) modified.push(row.entryId);
        if (old?.status !== row.status && ['invalidated','superseded'].includes(row.status)) overturned.push(row.entryId);
        if (row.kind === 'dead_end' && old?.kind !== 'dead_end') deadEnds.push(row.entryId);
        prior.delete(row.entryId);
    }
    return {added, modified, removed:[...prior.keys()].sort(compare), overturned, deadEnds};
}

function sameEntry(a: BlackboardEntry, b: BlackboardEntry): boolean {
    return a.kind === b.kind && a.scopeTag === b.scopeTag && a.title === b.title && a.body === b.body
        && JSON.stringify(a.scatterItems)===JSON.stringify(b.scatterItems) && JSON.stringify(a.assertion)===JSON.stringify(b.assertion)
        && a.status === b.status && JSON.stringify(a.citations) === JSON.stringify(b.citations)
        && JSON.stringify(a.citationLines) === JSON.stringify(b.citationLines)
        && JSON.stringify(a.supersedes) === JSON.stringify(b.supersedes)
        && (['runId','branchId','nodeId','attemptSeq','invocationId','authorId','authorType','createdAt'] as const)
            .every(key => a.provenance[key] === b.provenance[key])
        && JSON.stringify(a.provenance.sourceBlobShas ?? []) === JSON.stringify(b.provenance.sourceBlobShas ?? []);
}

export function queryBlackboard(rows: readonly GuardedBoardEntry[], query: Exclude<BoardQuery,{kind:'fetch_blob_lines'}>) {
    if (query.kind === 'read_entries') {
        const byId = new Map(rows.map(row => [row.entry.entryId,row]));
        return query.entryIds.map(id => byId.get(id) ?? fail('ENTRY_NOT_IN_VIEW'));
    }
    const {kind,scopeTag,status} = query.filters, needle = query.query.normalize('NFKC').toLowerCase();
    return rows.filter(({entry}) => (status ? entry.status === status : entry.status !== 'invalidated')
        && (!kind || kind === entry.kind) && (scopeTag === undefined || scopeTag === entry.scopeTag)
        && (entry.title+'\n'+entry.body).normalize('NFKC').toLowerCase().includes(needle));
}
