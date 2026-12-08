import {sha256HexSync} from '@nestos/common';
import type {RunnableNode,SubPlanSpec,WorkflowBenchmark,RoomMember} from '@nestos/app-contracts/services';
import data from '../resources/swarm-benchmark/order-review.json';
import {fail} from '../rooms/rules';

const {files,...blueprint}=data;
type GroupId=keyof typeof blueprint.groups;
type Role=typeof blueprint.groups.Swarm_Evidence.roles[number] & {modelId?:string;connectionId?:string};
type Spec=Omit<typeof blueprint,'groups'> & {groups:Record<GroupId,{roles:Role[];allowedTools:string[]}>};
export function readBenchmark(request:WorkflowBenchmark) {
    if (!['proposal','revision','scatter','steering'].includes(request.scenario)) return fail('INVALID_BENCHMARK_SCENARIO');
    const materials=Object.entries(files).map(([title,content])=>({key:'benchmark:'+title,title,
        bytes:new TextEncoder().encode(content),body:title+' ('+content.split('\n').length+' lines)',sha:sha256HexSync(content)}));
    const graph=benchmarkProposal(blueprint,request);
    const plan=request.scenario==='proposal'?coordinatorPlan(blueprint,request,graph):graph;
    return {plan,materials,instructions:[blueprint.task,blueprint.constraint].join('\n')};
}

function room(spec:Spec,request:WorkflowBenchmark,id:GroupId,dependsOn:string[]):RunnableNode {
    const group=spec.groups[id];
    const roles=[...group.roles].sort((a,b)=>Number(a.role==='moderator')-Number(b.role==='moderator'));
    const members:RoomMember[]=roles.map(r=>({alias:r.alias,displayName:r.displayName,instructions:r.instructions,role:r.role==='moderator'?'moderator':'participant',
        target:{kind:'connection',id:r.connectionId ?? request.connectionId},tier:'fast',modelId:r.modelId ?? request.modelId,reasoningEffort:'off',temperature:0.2}));
    return {nodeId:id,dependsOn,onSignal:[],checkpointBeforeStart:request.scenario==='steering' && id==='Swarm_Architect',
        executor:{nodeKind:'swarm_room',fallbackModels:[],allowedTools:group.allowedTools,settings:{title:id,
            rules:[spec.task,spec.constraint,'只提交本阶段需要的条目，标题简短，附上可复查的证据。',direction(id,request.scenario)].join(' '),members,
            speakingMode:'round-robin',conclusionPolicy:'moderator-only',maxTurns:4,tokenBudget:32000}}};
}

function benchmarkProposal(spec:Spec,request:WorkflowBenchmark):SubPlanSpec {
    const evidence=room(spec,request,'Swarm_Evidence',[]),architect=room(spec,request,'Swarm_Architect',[evidence.nodeId]);
    const critic=room(spec,request,'Swarm_Critic',[architect.nodeId]);
    const edge={signal:'REVISE' as const,targetNodeId:architect.nodeId,maxIterations:2,iterationBasis:'attempts' as const};
    const gate:RunnableNode={nodeId:'Gate_CitationCheck',dependsOn:[request.scenario==='revision'?critic.nodeId:architect.nodeId],
        executor:{nodeKind:'deterministic_gate',registeredGateId:'valid-claim-citations'},onSignal:[edge]};
    const synth=room(spec,request,'Swarm_Synthesizer',[gate.nodeId]);
    if (request.scenario==='scatter') return {title:spec.task,policy:policy(),nodes:[evidence,{...architect,scatterBy:{
        sourceNodeId:evidence.nodeId,entryId:'modules',reducerNodeId:synth.nodeId,failurePolicy:{kind:'quorum',minimumSucceeded:2}}},{...synth,dependsOn:[architect.nodeId]}]};
    return {title:spec.task,policy:policy(),nodes:[evidence,architect,...(request.scenario==='revision'?[{...critic,onSignal:[edge]}]:[]),gate,synth]};
}

function policy() {return {maxDepth:0,maxConcurrency:3,rootTokenBudget:400000,wallClockTimeoutMs:1800000,approvalTimeoutMs:600000};}

function direction(id:GroupId,scenario:WorkflowBenchmark['scenario']) {
    if (id==='Swarm_Evidence') return '本阶段只交付取证结果。用 read_repo_file 查看三个源文件，用 search_logs 检索日志。每个模块写一条 evidence，引用输入文件的 entryId、blobSha 和行号。'+
        (scenario==='scatter'?'另将三个模块写入 modules 的 scatterItems。':'完成后提交 PASS。');
    if (id==='Swarm_Critic') return '首次评审找出一个具体的故障场景，将淘汰路线写成 dead_end，留下 open_question，以 REVISE 要求对照修订。第二次按新证据评审。';
    if (id==='Swarm_Architect') return '用 read_entries 读取上游证据。claim 的 citations 只填已核实的 evidence ID。比较 Redis 和数据库路线，修订时回应 dead_end。'+
        (scenario==='scatter'?'按当前 scopeTag 单独评估，用 assertion.subject 和 assertion.value 明确支付完成契约。':'');
    return '核对冲突并生成 decision，引用已核实依据。若缺少重放时间，用 request_clarification 定向向取证节点补查。';
}

function coordinatorPlan(spec:Spec,request:WorkflowBenchmark,plan:SubPlanSpec):SubPlanSpec {
    const unit=spec.coordinator;
    const member:RoomMember={alias:'planner',displayName:'任务规划师',role:'moderator',instructions:unit.instructions,
        target:{kind:'connection',id:request.connectionId},modelId:request.modelId,tier:'fast',reasoningEffort:'off',temperature:0.2};
    return {title:spec.task,policy:{...policy(),maxDepth:1},nodes:[{nodeId:'Coordinator_Main',dependsOn:[],onSignal:[],
        executor:{nodeKind:'swarm_room',allowedTools:unit.tools,proposalOptions:[{id:'evidence-design',plan}],
            fallbackModels:[],settings:{title:'Coordinator_Main',rules:'先用 list_swarms 和 list_playbooks 核对成员与阶段，再用 propose_chain_plan 提议，由人工确认。',
                members:[member],maxTurns:1,tokenBudget:12000}}}]};
}
