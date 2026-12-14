import {sha256HexSync} from '@nestos/common';
import type {RoomMember,RunnableNode,SubPlanSpec,WorkflowBenchmark} from '@nestos/app-contracts/services';
import data from '../resources/swarm-benchmark/ic-due-diligence.json';

const {files,guide: _guide,...blueprint}=data;
type Group=keyof typeof blueprint.groups;
type Blueprint=typeof blueprint;
const investigations: readonly Group[]=['Swarm_Fin_Audit','Swarm_Legal_DD','Swarm_Tech_DD'];
const compactDiscussion='讨论成员依据当前黑板直接发言，简述本角色的新发现和待核验事项。核验引用由交接主持人统一完成。';
const compactHandoff='主持人仅用一次 read_entries 批量核验必须引用的 ID，黑板每项只写结论、必要数字或条款和引用。';
const sourceAnchors='取证 claim 填写 slotId 为 finding，必须同时提供 citations 和原始文件 citationLines。行号锚点的 entryId 取原始材料 ID，blobSha 取同一条目的来源哈希。';
const upstreamReferences='下游方案、评审和总结用 citations 引用上游黑板条目，沿用已有溯源。下游省略 citationLines；该字段只用于取证组直接锚定原始材料。';
export function readIcDemo(request:WorkflowBenchmark) {
    const materials=Object.entries(files).map(([title,content])=>({key:'ic-demo:'+title,title,
        bytes:new TextEncoder().encode(content),body:title+' ('+content.split('\n').length+' lines)',sha:sha256HexSync(content)}));
    return {plan:investigationPlan(blueprint,request),materials,
        instructions:'使用已恢复的星云智造合成材料完成投委会尽调。核验原始行号，区分已证实事实、测算与待核验假设。'};
}

function room(spec:Blueprint,request:WorkflowBenchmark,nodeId:Group,dependsOn:string[]):RunnableNode {
    const group=spec.groups[nodeId];
    const investigate=investigations.includes(nodeId);
    const tools=investigate?['read_repo_file']:[];
    const members:RoomMember[]=group.roles.map((displayName,index)=>({alias:index?'specialist-'+index:'lead',displayName,
        role:index?'participant':'moderator',instructions:group.instructions,target:{kind:'connection',id:request.connectionId},
        tier:'fast',modelId:request.modelId,reasoningEffort:'off',temperature:0.2}));
    const outputContract:RunnableNode['outputContract']=investigate?{contractId:'investigation',version:1,
        slots:[{slotId:'finding',kind:'claim',minimumCount:1,evidence:'original_lines'}]}:undefined;
    return {nodeId,dependsOn,onSignal:[],outputContract,executor:{nodeKind:'swarm_room',fallbackModels:[],participantReads:investigate,
        allowedTools:[...tools,'read_entries','commit_blackboard_snapshot','submit_control_signal'],
        settings:{title:group.roles[0]!,members,speakingMode:'parallel',conclusionPolicy:'moderator-only',
            maxTurns:Math.max(1,members.length-1),tokenBudget:32000,
            rules:[group.instructions,investigate?'按角色分工查证，只讨论新发现。':compactDiscussion,
                compactHandoff,investigate?sourceAnchors:upstreamReferences,
                '用结构化工具发布并提交信号。人工覆盖优先。'].join(' ')}}};
}

function investigationPlan(spec:Blueprint,request:WorkflowBenchmark):SubPlanSpec {
    const revise={signal:'REVISE' as const,targetNodeId:'Swarm_Deal_Structuring',maxIterations:2,iterationBasis:'attempts' as const};
    return {title:spec.title,policy:{maxDepth:0,maxConcurrency:3,rootTokenBudget:450000,wallClockTimeoutMs:1800000,approvalTimeoutMs:900000},nodes:[
        ...investigations.map(id=>room(spec,request,id,[])),
        {nodeId:'Gate_Evidence_Audit',dependsOn:investigations,onSignal:[],
            executor:{nodeKind:'deterministic_gate',registeredGateId:'source-backed-claims'}},
        room(spec,request,'Reducer_CrossCheck',['Gate_Evidence_Audit']),
        {...room(spec,request,'Swarm_Deal_Structuring',['Reducer_CrossCheck']),checkpointBeforeStart:true},
        {...room(spec,request,'Swarm_IC_RedTeam',['Swarm_Deal_Structuring']),onSignal:[revise]},
        room(spec,request,'Swarm_IC_Memo',['Swarm_IC_RedTeam']),
    ]};
}
