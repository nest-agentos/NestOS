import {bindCapabilities,type Kernel} from '@nestos/durable-kernel';
import type {DurableChatOutput,DurableProgramInput} from '@nestos/llm-tasks';
import type {ToolCall} from '@nestos/llm-context';
import {sha256HexSync} from '@nestos/common';
import {roomExecutionSession} from './execution-session';
import {fail,textSize} from './rules';
import type {WorkflowTurn} from './workflow-tools';
import {parseClarification} from './workflow-tools';

export async function clarify(kernel:Kernel,project:string,turn:WorkflowTurn,call:ToolCall,op:string,
    authorize:()=>Promise<void>,provider:(id:string)=>Promise<string>) {
    const {targetNodeId,question,budgetCap}=parseClarification(call);
    const {db,row}=turn,state=db.readWorkflow(row.runId,row.branchId);
    const source=state.plan.nodes.find(n=>n.nodeId===targetNodeId);
    const pinned=state.snapshots.filter(s=>row.pinnedSnapshotIds.includes(s.snapshotId) && s.producer.nodeId===targetNodeId);
    if (!pinned.length || source?.executor.nodeKind!=='swarm_room' || targetNodeId===row.nodeId) return fail('CLARIFICATION_UPSTREAM_REQUIRED');
    const ids=new Set(pinned.flatMap(s=>s.entryIds));
    const entries=db.board.read(row.invocationId).map(r=>r.entry).filter(e=>ids.has(e.entryId) && e.status==='active');
    const closer=source.executor.settings.members.find(m=>m.role==='moderator') ?? source.executor.settings.members.at(-1)!;
    if (closer.target.kind!=='connection' || !closer.modelId) return fail('ROOM_CHAIN_MODEL_UNAVAILABLE');
    const messages:DurableProgramInput['messages']=[{role:'system',content:'Answer the question using only the supplied upstream records. State any missing information.'},
        {role:'user',content:JSON.stringify({question,records:entries.map(e=>({id:e.entryId,title:e.title,body:e.body}))})}];
    const available=budgetCap-textSize(JSON.stringify(messages))-32;
    if (available<1) return fail('CLARIFICATION_BUDGET_EXCEEDED');
    const sessionId=roomExecutionSession({projectId:project,roomId:row.roomId!}),session=await kernel.openSession(sessionId);
    const input=await db.prepareExchange(op,{sessionId,roundId:op,model:closer.modelId,temperature:closer.temperature,connectionId:closer.target.id,messages,
        maxTokens:Math.min(available,closer.maxOutputTokens ?? 2048),stream:false,webSearch:false,timeoutMs:120000,llmRetry:{retries:0,backoffMs:0}});
    await authorize();
    if (!db.admitModel(op,row.invocationId,await provider(closer.target.id),closer.modelId,budgetCap)) return;
    try {db.reserveBudget(op,row.rootRunId,budgetCap,row);} catch (error) {db.releaseModel(op);throw error;}
    db.audit.record(row,op+'-request','model',{renderedPromptHash:sha256HexSync(JSON.stringify(input.messages)),renderedMessages:input.messages},op);
    const task=await session.submit<DurableProgramInput,DurableChatOutput>({program:{kind:'llm.chat',version:'1'},input,requestId:op,deferStart:true});
    const {task:result}=await task.status();
    if (!result.exit) {
        if (result.status==='created') await bindCapabilities(task,[{kind:'llm',uri:'llm://'+closer.target.id,rights:['execute','write'],signalKey:'llmHandleId'}],authorize);
        return;
    }
    if (Object.values(result.effects).some(e=>e.status==='indeterminate')) return fail('ROOM_MODEL_UNVERIFIED');
    const output=result.exit.output as DurableChatOutput|undefined,usage=output?.usage;
    db.settleBudget(op+'-usage',op,usage?.total_tokens ?? (usage?((usage.prompt_tokens ?? 0)+(usage.completion_tokens ?? 0)):budgetCap));
    db.releaseModel(op);db.audit.record(row,op+'-response','model',{modelOutput:output ?? {status:result.exit.status}},op);
    if (result.exit.status!=='succeeded' || typeof output?.message.content!=='string' || !output.message.content.trim()) return fail('CLARIFICATION_FAILED');
    const body=output.message.content,sha=await db.blobs.write(new TextEncoder().encode(body));
    await authorize();
    return db.addSupplement(op+'-evidence',row,question,body.slice(0,4096),sha,pinned.map(s=>s.snapshotId),entries.map(e=>e.entryId),closer.alias);
}
