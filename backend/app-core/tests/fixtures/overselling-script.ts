import {ScriptedMockLLM,type MockTurnScript} from './mock-llm-script';

const evidence='Swarm_Evidence', architect='Swarm_Architect', critic='Swarm_Critic';
const entry=(entryId:string,kind:string,body:string,citations:string[]=[])=>({entryId,kind,title:body,body,citations});
const items:MockTurnScript[]=[];
function call(nodeId:string,attemptSeq:number,turn:number,name:string,args:NonNullable<MockTurnScript['emitToolCalls']>[number]['args'],contains:string[]=[]) {
    items.push({match:{nodeId,attemptSeq,turn},emitToolCalls:[{name,args}],assertInputContains:contains});
}
function signal(node:string,attempt:number,turn:number,extra:object={}) {
    call(node,attempt,turn,'submit_control_signal',packet=>({...JSON.parse(packet.messages.at(-1)!.content),signal:'PASS',...extra}));
}
for (const [i,path] of ['repo/inventory_repo.ts','repo/order_service.ts'].entries())
    call(evidence,1,i+1,'read_repo_file',{path,startLine:12,endLine:30});
call(evidence,1,3,'search_logs',{query:'QPS'});
call(evidence,1,4,'commit_blackboard_snapshot',packet=>{
    const refs=packet.messages.filter(m=>m.role==='tool').slice(0,2).map(m=>JSON.parse(m.content));
    return {entries:refs.map((r,i)=>({...entry('evd_0'+(i+1),'evidence',i?'下单无幂等键':'库存缺少条件扣减',[r.entryId]),
        citationLines:[{entryId:r.entryId,blobSha:r.blobSha,startLine:12,endLine:30}]}))};
});
signal(evidence,1,5);
for(const attempt of [1,2]) {
    call(architect,attempt,1,'read_entries',{entryIds:['evd_01','evd_02']},attempt===2?['revisionFocusIds','dd_01','oq_01','evd_01']:['evd_01']);
    call(architect,attempt,2,'commit_blackboard_snapshot',{entries:[entry('clm_0'+attempt,'claim',attempt===1?'纯 Redis 内存预扣':'DB 条件扣减与幂等键',['evd_01','evd_02'])]});
    signal(architect,attempt,3);
    call(critic,attempt,1,'commit_blackboard_snapshot',{entries:[entry('oq_01','open_question','Redis宕机丢单风险'),entry('oq_02','open_question','独立的维护窗口问题'),entry('dd_01','dead_end','纯Redis无持久化兜底被否决')]},attempt===2?['revisionDiffs','clm_02']:['clm_01']);
    signal(critic,attempt,2,{signal:'REVISE',targetNodeId:architect,revisionFocusIds:['oq_01']});
}
export function oversellingScript() {return new ScriptedMockLLM(items);}
