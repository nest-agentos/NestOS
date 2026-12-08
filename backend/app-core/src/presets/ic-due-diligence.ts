import {sha256HexSync} from '@nestos/common';
import type {IFileSystem} from '@nestos/vfs-core';
import type {RoomMember,RunnableNode,SubPlanSpec,WorkflowBenchmark} from '@nestos/app-contracts/services';
import {fail} from '../rooms/rules';
import data from '../resources/swarm-benchmark/ic-due-diligence.json';

const folder='ic-due-diligence/';
const {files,guide,...blueprint}=data;
const rolesFile='roles.json';
type Group=keyof typeof blueprint.groups;
type Blueprint=typeof blueprint;
const materials=Object.entries({...files,[rolesFile]:JSON.stringify(blueprint,null,2)}).map(([name,content])=>({
    id:'ic-demo:'+name,name:folder+name,content,
}));
export const icDemoFiles=[...materials,{id:'ic-demo:guide',name:'demo/蜂群编排.md',content:guide}];

async function readMaterial(notes:IFileSystem,file:typeof icDemoFiles[number]) {
    const path='/'+file.name,title=file.name.slice(folder.length);
    if (!await notes.driver.exists(path)) return fail('IC_DEMO_RESTORE_REQUIRED');
    const content=String(await notes.driver.readContent(path,{encoding:'utf-8'}));
    const bytes=new TextEncoder().encode(content);
    if (bytes.length>256*1024) return fail('BENCHMARK_FILE_TOO_LARGE');
    return {key:file.id,title,bytes,body:title+' ('+content.split('\n').length+' lines)',sha:sha256HexSync(content),content};
}

function readBlueprint(content:string):Blueprint {
    let value:Blueprint;
    try {value=JSON.parse(content);} catch {return fail('INVALID_BENCHMARK_BLUEPRINT');}
    if (typeof value?.title!=='string' || Object.keys(blueprint.groups).some(name=>{
        const group=value.groups?.[name as Group];
        return typeof group?.instructions!=='string' || !Array.isArray(group.roles) || !group.roles.length ||
            group.roles.length>3 || group.roles.some(role=>typeof role!=='string' || !role.trim());
    })) return fail('INVALID_BENCHMARK_BLUEPRINT');
    return value;
}

export async function readIcDemo(notes:IFileSystem,request:WorkflowBenchmark) {
    const restored=await Promise.all(materials.map(file=>readMaterial(notes,file)));
    const spec=readBlueprint(restored.at(-1)!.content);
    return {plan:investigationPlan(spec,request),materials:restored.slice(0,-1),
        instructions:'使用已恢复的星云智造合成材料完成投委会尽调。核验原始行号，区分已证实事实、测算与待核验假设。'};
}

function room(spec:Blueprint,request:WorkflowBenchmark,nodeId:Group,dependsOn:string[]):RunnableNode {
    const group=spec.groups[nodeId];
    const members:RoomMember[]=group.roles.map((displayName,index)=>({alias:index?'specialist-'+index:'lead',displayName,
        role:index?'participant':'moderator',instructions:group.instructions,target:{kind:'connection',id:request.connectionId},
        tier:'fast',modelId:request.modelId,reasoningEffort:'off',temperature:0.2}));
    return {nodeId,dependsOn,onSignal:[],executor:{nodeKind:'swarm_room',fallbackModels:[],
        allowedTools:['read_repo_file','read_entries','fetch_blob_lines','search_blackboard','commit_blackboard_snapshot','submit_control_signal'],
        settings:{title:group.roles[0]!,members,speakingMode:'parallel',conclusionPolicy:'moderator-only',maxTurns:4,tokenBudget:32000,
            rules:group.instructions+' 必须先读和核验来源。用 citations 和 citationLines 记录原始文件锚点；用结构化工具发布并提交信号。人工覆盖优先。'}}};
}

function investigationPlan(spec:Blueprint,request:WorkflowBenchmark):SubPlanSpec {
    const investigations=['Swarm_Fin_Audit','Swarm_Legal_DD','Swarm_Tech_DD'] as const;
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
