import type {AgentBoardDraft,BlackboardEntry} from '@nestos/app-contracts/services';

function fail(code:string):never {throw Object.assign(new Error(code),{code});}

/** Author-local references can describe one atomic publication. Claims still require an upstream read. */
export function localDraftReferences(drafts:readonly AgentBoardDraft[],visible:Map<string,BlackboardEntry>) {
    const byId=new Map(drafts.map(d=>[d.entryId,d]));
    if (byId.size!==drafts.length) fail('DUPLICATE_ENTRY_ID');
    const checked=new Set<string>(),path=new Set<string>();
    function verify(id:string):void {
        if (checked.has(id)) return;
        if (path.has(id)) fail('CYCLIC_DRAFT_CITATION');
        const draft=byId.get(id);
        if (!draft?.citations.length) return fail('EVIDENCE_NOT_VERIFIED');
        path.add(id);
        for (const ref of draft.citations) {
            if (visible.has(ref)) continue;
            if (!byId.has(ref)) fail('ENTRY_NOT_IN_VIEW');
            verify(ref);
        }
        path.delete(id);checked.add(id);
    }
    for (const draft of drafts) for (const ref of draft.citations) {
        if (visible.has(ref) || !byId.has(ref)) continue;
        if (draft.kind==='claim') fail('EVIDENCE_NOT_VERIFIED');
        verify(ref);
    }
    return checked;
}
