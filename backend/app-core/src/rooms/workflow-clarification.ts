import type {Kernel} from '@nestos/durable-kernel';
import type {DurableChatOutput,DurableProgramInput} from '@nestos/llm-tasks';
import type {ToolCall} from '@nestos/llm-context';
import {workflowModelExit} from './workflow-model';
import {roomExecutionSession} from './execution-session';
import {fail} from './rules';
import {estimateRoomInput} from './token-estimate';
import type {WorkflowTurn} from './workflow-tools';
import {clarificationSources,groundedFinding} from './workflow-clarification-sources';
import type {WorkflowModelBinding} from './workflow-repository';
import {parseClarification} from './workflow-tools';

function sourceRecords(turn:WorkflowTurn,{targetNodeId,question,budgetCap,source:selection}:ReturnType<typeof parseClarification>) {
    const {db,row}=turn,state=db.readWorkflow(row.runId,row.branchId);
    const source=state.plan.nodes.find(n=>n.nodeId===targetNodeId);
    const pinned=state.snapshots.filter(s=>row.pinnedSnapshotIds.includes(s.snapshotId) && s.producer.nodeId===targetNodeId);
    if (!pinned.length || source?.executor.nodeKind!=='swarm_room' || targetNodeId===row.nodeId) return fail('CLARIFICATION_UPSTREAM_REQUIRED');
    const ids=new Set(pinned.flatMap(s=>s.entryIds));
    const upstreamInputs=new Set(state.invocations.filter(i=>pinned.some(s=>s.producer.invocationId===i.invocationId)).flatMap(i=>i.pinnedEntryIds));
    const entries=db.board.read(row.invocationId).map(r=>r.entry).filter(e=>e.status==='active' && (ids.has(e.entryId) || upstreamInputs.has(e.entryId) && e.provenance.nodeId==='$input'));
    const records=clarificationSources(turn,entries,ids,question,budgetCap,selection);
    const closer=source.executor.settings.members.find(m=>m.role==='moderator') ?? source.executor.settings.members.at(-1)!;
    return {records,closer};
}

export async function clarify(kernel:Kernel,project:string,turn:WorkflowTurn,call:ToolCall,op:string,
    authorize:()=>Promise<void>,provider:WorkflowModelBinding) {
    const request=parseClarification(call),{db,row}=turn;
    const {question,budgetCap}=request,{records,closer}=sourceRecords(turn,request);
    if (closer.target.kind!=='connection' || !closer.modelId) return fail('ROOM_CHAIN_MODEL_UNAVAILABLE');
    const messages:DurableProgramInput['messages']=[{role:'system',content:'Answer the question using only the supplied upstream records. Return JSON {entryId,quote} with a verbatim source excerpt that answers the question, or {} if the answer is missing.'},
        {role:'user',content:JSON.stringify({question,records})}];
    const binding=await provider(closer.target.id,closer.modelId);
    const available=Math.min(budgetCap,binding.contextWindow ?? budgetCap)-estimateRoomInput({messages});
    if (available<1) return fail('CLARIFICATION_BUDGET_EXCEEDED');
    const sessionId=roomExecutionSession({projectId:project,roomId:row.roomId!}),session=await kernel.openSession(sessionId);
    const input=await db.prepareExchange(op,{sessionId,roundId:op,model:closer.modelId,temperature:closer.temperature,...(closer.reasoningEffort==='off'?{thinking:false}:{}),connectionId:closer.target.id,messages,
        maxTokens:Math.min(available,binding.maxOutput ?? available),stream:false,webSearch:false,timeoutMs:120000,llmRetry:{retries:0,backoffMs:0}},row.invocationId);
    const exit=await workflowModelExit(session,{db,row,provider:binding.provider},input,budgetCap,authorize,'clarification');
    if (!exit) return;
    const answer=settleClarification(turn,op,budgetCap,exit);
    const finding=groundedFinding(answer,records,question),sha=await db.blobs.write(new TextEncoder().encode(finding.body));
    await authorize();
    return db.addSupplement(op+'-evidence',row,question,finding.body,sha,[...row.pinnedSnapshotIds],finding.ids,closer.alias,finding.kind,finding.lines);
}

function settleClarification({db,row}:WorkflowTurn,op:string,budgetCap:number,exit:NonNullable<Awaited<ReturnType<typeof workflowModelExit>>>) {
    const output=exit.output as DurableChatOutput|undefined,usage=output?.usage;
    const used=usage?.total_tokens ?? (usage?((usage.prompt_tokens ?? 0)+(usage.completion_tokens ?? 0)):budgetCap);
    db.settleBudget(op+'-usage',op,used);
    db.releaseModel(op,used);db.audit.record(row,op+'-response','model',{modelOutput:output ?? {status:exit.status}},op);
    if (exit.status!=='succeeded' || typeof output?.message.content!=='string' || !output.message.content.trim()) return fail('CLARIFICATION_FAILED');
    return output.message.content;
}
