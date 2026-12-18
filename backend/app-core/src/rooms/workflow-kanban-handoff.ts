import type {BlackboardEntry,HandoffProposal,HandoffSource,SwarmHandoff} from '@nestos/app-contracts/services';
import {linkFor,commit,target,validateMaterial,type HandoffHost} from '../kanban/handoff-proposal';
import {ProposalConfirmationService,proposalDigest} from '../kanban/proposal-confirmation';
import {requireValue} from '../kanban/validation';

const gate=new ProposalConfirmationService();

export function snapshotMaterial(entries:readonly BlackboardEntry[]){
    const active=entries.filter(entry=>entry.status==='active');
    const selected=['human_override','decision','claim','open_question'].flatMap(kind=>active.filter(entry=>entry.kind===kind));
    requireValue(selected.some(e=>e.kind!=='open_question'),'HANDOFF_NO_CONCLUSION');
    const content=selected.map(e=>JSON.stringify({entryId:e.entryId,kind:e.kind,title:e.title,body:e.body,
        citations:e.citations,lines:e.citationLines})).join('\n');
    return {content,selected:selected.map(e=>e.entryId)};
}

async function preview(host:HandoffHost,input:SwarmHandoff){
    const {projectId,runId,branchId,snapshotId,invocationId,confirmDigest,boardId}=input;
    await host.authorizeWorkflow(projectId);
    const api=host.workflows;
    requireValue(api,'HANDOFF_SWARM_UNAVAILABLE');
    const [view,review,board]=await Promise.all([api.readBranch(input),api.readSnapshot(input),target(host.client,boardId)]);
    const row=view.invocations.find(i=>i.invocationId===invocationId);
    requireValue(row?.status==='waiting_approval'&&row.reviewSnapshotId===snapshotId&&view.confirmDigest===confirmDigest
        &&!row.proposedPlan&&row.errorCode!=='REDUCER_CONFLICT','HANDOFF_CHECKPOINT_CHANGED');
    const {content,selected}=snapshotMaterial(review.entries);
    const source:HandoffSource={system:'nestos-swarm-snapshot',id:runId,projectId,branch:branchId,snapshotId,selected,revision:row.attemptSeq,sha256:proposalDigest(content)};
    requireValue(JSON.stringify(source).length<=8000,'HANDOFF_SCOPE_INVALID');
    const title=review.entries.find(e=>selected.includes(e.entryId)&&e.kind==='decision')?.title??row.nodeId;
    const acceptance='Review the approved snapshot and resolve outstanding open_question entries before execution.';
    validateMaterial(title,content,acceptance);
    const requestId=proposalDigest([host.actor,projectId,runId,branchId,snapshotId,invocationId,boardId]);
    return gate.freeze({...board,origin:'swarm' as const,deliveryMode:'source' as const,projectId,source,title,content,acceptance,targetKind:'decision' as const},host.actor,requestId);
}

interface Transfer {input:string;proposal:HandoffProposal;phase:'review'|'approving'|'approved'|'done'}

async function approve(host:HandoffHost,key:string,input:SwarmHandoff,stored:Transfer) {
    const p=stored.proposal;
    if(stored.phase==='review'){
        gate.check(p,host.actor,p.digest);
        const latest=await preview(host,input);
        requireValue(latest.source.sha256===p.source.sha256&&latest.boardRevision===p.boardRevision,'HANDOFF_CHANGED');
        await host.journal.update<Transfer>(key,current=>{
            requireValue(current?.proposal.digest===p.digest,'HANDOFF_CHANGED');
            return current.phase==='review'?{...stored,phase:'approving'}:current;
        });
    }
    const {operationId,projectId,runId,branchId,invocationId,snapshotId,confirmDigest}=input;
    const receipt=await host.workflows!.change({operationId,projectId,runId,branchId,invocationId,snapshotId,confirmDigest,kind:'approve'});
    requireValue(receipt.runId===runId&&receipt.branchId===branchId&&receipt.operationId===operationId,'HANDOFF_APPROVAL_UNCONFIRMED');
    await host.journal.update<Transfer>(key,current=>current?.phase==='done'?current:{...stored,phase:'approved'});
}

export function swarmHandoffs(host:HandoffHost){
    async function previewSwarmHandoff(input:SwarmHandoff){
        const proposal=await preview(host,input),key='swarm-handoff:'+proposal.requestId;
        const transfer=await host.journal.update<Transfer>(key,prior=>prior&&prior.phase!=='review'?prior:
            {input:proposalDigest(input),proposal,phase:'review'});
        requireValue(transfer.input===proposalDigest(input),'HANDOFF_COMMITTING');
        return transfer.proposal;
    }
    async function confirmSwarmHandoff(input:SwarmHandoff,proposal:Pick<HandoffProposal,'requestId'|'digest'>){
        await host.authorizeWorkflow(input.projectId);
        const key='swarm-handoff:'+proposal.requestId,stored=await host.journal.get<Transfer>(key);
        requireValue(stored&&stored.input===proposalDigest(input)&&stored.proposal.digest===proposal.digest,'HANDOFF_CHANGED');
        const p=stored.proposal;
        requireValue(host.actor===p.actor&&host.workflows,'HANDOFF_UNAUTHORIZED');
        await target(host.client,p.boardId);
        if(stored.phase==='done')return linkFor(p);
        if(stored.phase!=='approved')await approve(host,key,input,stored);
        const receipt=await commit(host,p);
        await host.journal.update<Transfer>(key,()=>({...stored,phase:'done'}));
        return receipt;
    }
    return {previewSwarmHandoff,confirmSwarmHandoff};
}
