import {sha256HexSync} from '@nestos/common';
import type {BlackboardEntry, FanInPolicy, NodeInvocation, RunnableNode} from '@nestos/app-contracts/services';
import {fail} from './rules';

export function scatterItems(node:RunnableNode,entries:readonly BlackboardEntry[]) {
    const spec=node.scatterBy!,source=entries.find(e=>e.entryId===spec.entryId && e.provenance.nodeId===spec.sourceNodeId && e.status==='active');
    const items=source?.scatterItems;
    if (!items?.length || items.length>128 || new Set(items.map(item=>item.scopeTag)).size!==items.length) return fail('INVALID_SCATTER_INPUT');
    if (items.some(item=>!item || typeof item.scopeTag!=='string' || !item.scopeTag.trim() || item.scopeTag.length>128 ||
        typeof item.task!=='string' || !item.task.trim() || item.task.length>4096)) return fail('INVALID_SCATTER_INPUT');
    if (spec.failurePolicy.kind==='quorum' && spec.failurePolicy.minimumSucceeded>items.length) return fail('INVALID_SCATTER_QUORUM');
    return items;
}

export function scatterOutcome(policy:FanInPolicy,total:number,passed:number) {
    if (passed===total) return 'completed';
    const minimum=policy.kind==='all_must_succeed'?total:policy.kind==='quorum'?policy.minimumSucceeded:1;
    return passed>=minimum?'partial_completed':'blocked';
}

const norm=(s:string)=>s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');

export function reduceWorkflowBoards(rows:readonly BlackboardEntry[],invocation:NodeInvocation) {
    const result:BlackboardEntry[]=[],evidence=new Set<string>(),groups=new Map<string,BlackboardEntry[]>();
    for (const entry of rows.filter(r=>r.status==='active' || r.status==='disputed')) {
        if (entry.kind==='evidence') {
            const fingerprint=sha256HexSync(JSON.stringify([entry.body,entry.provenance.sourceBlobShas?.slice().sort(),entry.citations.slice().sort()]));
            if (evidence.has(fingerprint)) continue;
            evidence.add(fingerprint);
        }
        const copy={...entry};
        result.push(copy);
        if (entry.kind!=='claim' && entry.kind!=='decision') continue;
        const key=norm(entry.assertion?.subject ?? entry.title),group=groups.get(key) ?? [];
        group.push(copy);groups.set(key,group);
    }
    for (const [subject,group] of groups) {
        if (new Set(group.map(e=>e.scopeTag)).size<2 || new Set(group.map(e=>norm(e.assertion?.value ?? e.body))).size<2) continue;
        const disputed=group.map(entry=>entry.entryId);
        for (const entry of group) Object.assign(entry,{status:'disputed'});
        result.push({entryId:sha256HexSync(invocation.invocationId+subject),kind:'open_question',status:'active',title:subject,
            body:'Resolve conflicting scoped assertions.',citations:disputed,provenance:{runId:invocation.runId,branchId:invocation.branchId,nodeId:invocation.nodeId,invocationId:invocation.invocationId,attemptSeq:invocation.attemptSeq,authorType:'system_reducer',authorId:'fan-in',createdAt:new Date().toISOString()}});
    }
    return result;
}
