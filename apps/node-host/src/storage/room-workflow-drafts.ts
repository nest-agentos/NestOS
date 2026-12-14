import type {AgentBoardDraft,BlackboardEntry} from '@nestos/app-contracts/services';

function fail(code:string,issues?:unknown):never {throw Object.assign(new Error(code),{code,issues});}

/** Author-local references can describe one atomic publication. Claims still require an upstream read. */
export function localDraftReferences(drafts:readonly AgentBoardDraft[],visible:Map<string,BlackboardEntry>) {
    const byId=new Map(drafts.map(d=>[d.entryId,d]));
    if (byId.size!==drafts.length) fail('DUPLICATE_ENTRY_ID');
    const issues=drafts.flatMap(draft=>{
        if (draft.kind!=='claim') return [];
        if (!draft.citations.length) return fail('EVIDENCE_NOT_VERIFIED');
        const localIds=draft.citations.filter(id=>!visible.has(id) && byId.has(id));
        if (!localIds.length) return [];
        const upstreamEvidenceIds=[...new Set(localIds.flatMap(id=>byId.get(id)!.citations))].filter(id=>{
            const entry=visible.get(id);
            return entry?.kind==='evidence' && entry.status==='active';
        });
        return [{field:'citations',entryId:draft.entryId,unpublishedIds:localIds,upstreamEvidenceIds}];
    });
    if (issues.length) fail('EVIDENCE_NOT_VERIFIED',issues);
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
        verify(ref);
    }
    return checked;
}
