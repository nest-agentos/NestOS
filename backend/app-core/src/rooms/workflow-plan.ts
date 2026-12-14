import type {LocalApplicationServices,PendingPlanRevision,RoomWorkflowOperatorPort,RunnableNode,RoomTarget,SubPlanSpec} from '@nestos/app-contracts/services';
import {expandSavedSubplans} from './swarm-policy';
import {validateCoordinator} from './workflow-coordinator';
import {validateWorkflowTools} from './workflow-tools';
import {validateWorkflowGate} from './swarm-policy';
import {pinRoomChainMember,resolveChainStages} from './chain-plan';
import {digestText} from './chain-store';
import {listTargets} from './targets';
import {normalizeSettings,fail} from './rules';
import {compileToolInput} from '@nestos/tools/contracts';
import {validateWorkflowGraph} from '@nestos/llm-swarm';
import type {WorkflowRepository,WorkflowRepositoryFactory} from './workflow-repository';
import {RoomStore} from './store';

type Services=Pick<LocalApplicationServices,'vfs'|'projects'|'agentService'>;
type Preview=Parameters<RoomWorkflowOperatorPort['preview']>[0];
type Revision=Parameters<RoomWorkflowOperatorPort['previewRevision']>[0];

export async function previewWorkflowPlan(services:Services,request:Preview,db?:WorkflowRepository,external?:import('./workflow-external').WorkflowExternalPort,rooms?:WorkflowRepositoryFactory,sealed?:RunnableNode) {
    if (!Array.isArray(request.evidenceEntryIds) || request.initialInput!==undefined &&
        (typeof request.initialInput!=='string' || !request.initialInput.trim() || request.initialInput.length>120000)) fail('INVALID_WORKFLOW_INPUT');
    const expanded=request.plan?.nodes?.some(n=>n?.executor?.nodeKind==='sub_chain')
        ?expandSavedSubplans(request.plan,key=>db?.confirmedPlan(key) ?? fail('PLAYBOOK_REVISION_NOT_FOUND')):request.plan;
    const needsCatalog=request.playbook || expanded?.nodes?.some(n=>n?.executor?.nodeKind==='swarm_room');
    const targets=needsCatalog?await listTargets(services,request.projectId,true):[];
    const plan=request.playbook ? await expandPlaybook(services,request,targets,rooms) : expanded;
    if (!Array.isArray(plan?.nodes) || !plan.nodes.length || typeof plan.title!=='string' || !plan.title.trim() || plan.title.length>160 || !plan.policy) return fail('INVALID_WORKFLOW_PLAN');
    if (plan.nodes.some(n=>n.nestingDepth!==undefined && (!Number.isSafeInteger(n.nestingDepth) || n.nestingDepth<0 || n.nestingDepth>plan.policy.maxDepth))) return fail('SUBPLAN_DEPTH_EXCEEDED');
    validateWorkflowGraph(sealed?{...plan,nodes:[sealed,...plan.nodes]}:plan);
    if (plan.nodes.some(node=>node.lifecycleMode==='interactive') && plan.nodes.length!==1) return fail('INVALID_INTERACTIVE_NODE');
    const resolved=plan.nodes.map(node=>{
        for (const slot of node.outputContract?.slots ?? []) {
            try {if (slot.schema) compileToolInput(slot.schema);} catch {fail('INVALID_SLOT_SCHEMA');}
        }
        if (node.executor?.nodeKind!=='external_agent') return resolveNode(node,targets);
        const bound=external?.describe(request.projectId,node.executor) ?? fail('EXTERNAL_BINDING_NOT_FOUND');
        return {node:{...node,executor:{...node.executor,bindingRevision:bound.revision,budgetCap:bound.budgetCap}},providers:[]};
    }),resolvedPlan={...plan,nodes:resolved.map(item=>item.node)};
    const identity:unknown[]=[request.projectId,resolvedPlan,resolved.map(item=>item.providers),request.evidenceEntryIds];
    if (request.playbook) identity.push(request.playbook);
    if (request.initialInput!==undefined) identity.push(digestText(request.initialInput));
    return {resolvedPlan,confirmDigest:digestText(JSON.stringify(identity))};
}

async function expandPlaybook(services:Services,request:Preview,targets:RoomTarget[],rooms?:WorkflowRepositoryFactory):Promise<SubPlanSpec> {
    const playbook=request.playbook!;
    if (request.plan || !Array.isArray(playbook.stages) || !playbook.stages.length)
        return fail('INVALID_WORKFLOW_PLAYBOOK');
    const store=rooms?new RoomStore(await services.vfs.openFileSystem('/'),rooms):undefined;
    const stages=await resolveChainStages(services,request,playbook.stages,targets,store);
    if (playbook.lifecycleMode==='interactive' && stages.length!==1) return fail('INVALID_INTERACTIVE_NODE');
    return {title:playbook.title,policy:playbook.policy,nodes:stages.map((stage,index)=>({
        inputContract:playbook.stages[index]!.inputContract,outputContract:playbook.stages[index]!.outputContract,
        priority:playbook.stages[index]!.priority,nodeId:'stage-'+(index+1),dependsOn:index?['stage-'+index]:[],checkpointBeforeStart:stage.checkpoint,onSignal:[],
        ...(playbook.lifecycleMode?{lifecycleMode:playbook.lifecycleMode}:{}),
        executor:{nodeKind:'swarm_room',settings:playbook.lifecycleMode==='interactive'?{...stage.settings,title:playbook.title,tokenBudget:playbook.policy.rootTokenBudget}:stage.settings,fallbackModels:playbook.stages[index]!.fallbackModels ?? []},
    }))};
}

function resolveNode(node:RunnableNode,targets:RoomTarget[]) {
    if (node.executor?.nodeKind==='deterministic_gate') {validateWorkflowGate(node.executor);return {node,providers:[]};}
    if (node.executor?.nodeKind!=='swarm_room')
        return fail('UNSUPPORTED_EXECUTOR');
    validateCoordinator(node);
    validateWorkflowTools(node.executor.allowedTools);
    if (node.executor.participantReads!==undefined && typeof node.executor.participantReads!=='boolean') fail('INVALID_WORKFLOW_TOOL_POLICY');
    const settings=normalizeSettings(node.executor.settings);
    const pinned=settings.members.map(member=>pinRoomChainMember(member,targets));
    for (const {member} of pinned) {
        const target=targets.find(t=>t.kind===member.target.kind && t.id===member.target.id);
        if (target?.kind==='harness' && target.models?.length && !target.models.some(model=>model.id===member.modelId))
            return fail('ROOM_CHAIN_MODEL_UNAVAILABLE');
    }
    const closer=pinned.find(p=>p.member.role==='moderator') ?? pinned.at(-1)!;
    if (node.lifecycleMode!=='interactive' && closer.member.target.kind!=='connection') return fail('CLOSER_REQUIRES_TOOL_CALLS');
    const alternatives=node.executor.fallbackModels;
    if (!Array.isArray(alternatives) || new Set(alternatives).size!==alternatives.length) fail('INVALID_FALLBACK_MODELS');
    for (const {member} of pinned.filter(p=>p.member.target.kind==='connection')) {
        const available=targets.find(t=>t.kind===member.target.kind && t.id===member.target.id)?.models;
        if (alternatives.some(id=>!available?.some(model=>model.id===id))) fail('WORKFLOW_FALLBACK_UNAVAILABLE');
    }
    return {node:{...node,executor:{...node.executor,settings:{...settings,members:pinned.map(p=>p.member)}}},
        providers:pinned.map(p=>p.display.providerId ?? null)};
}

export function checkRevision(view:ReturnType<WorkflowRepository['readWorkflow']>,invocation:string,revision:PendingPlanRevision) {
    if (!Array.isArray(revision?.replacements) || revision.replacements.some(r=>!r?.nodeId || !r.executor)) return fail('INVALID_PLAN_REVISION');
    const row=view.invocations.find(item=>item.invocationId===invocation);
    if (row?.status!=='waiting_approval' || ['REVISION_LIMIT','MAX_ITERATIONS_REACHED','REDUCER_CONFLICT'].includes(row.errorCode ?? '') || row.proposedPlan) return fail('CHECKPOINT_CHANGED');
    if (view.confirmDigest!==revision.expectedConfirmDigest) return fail('CONFIRM_DIGEST_DRIFT');
    const replacements=new Map(revision.replacements.map(item=>[item.nodeId,item.executor]));
    if (!replacements.size || replacements.size!==revision.replacements.length) return fail('INVALID_PLAN_REVISION');
    for (const id of replacements.keys()) {
        if (!view.plan.nodes.some(n=>n.nodeId===id) || view.invocations.some(n=>!n.inherited && n.nodeId===id &&
            (n.status!=='waiting_approval' || ['REVISION_LIMIT','MAX_ITERATIONS_REACHED'].includes(n.errorCode ?? '')))) return fail('WORKFLOW_NODE_ALREADY_STARTED');
    }
    return replacements;
}

export async function previewWorkflowRevision(services:Services,db:WorkflowRepository,request:Revision) {
    const view=db.readWorkflow(request.runId,request.branchId),replacements=checkRevision(view,request.invocationId,request.revision);
    const targets=await listTargets(services,request.projectId,true),bindings:unknown[]=[];
    const nodes=view.plan.nodes.map(node=>{
        const executor=replacements.get(node.nodeId);
        if (!executor) return node;
        const resolved=resolveNode({...node,executor},targets);
        bindings.push(resolved.providers);
        return resolved.node;
    });
    const resolvedPlan={...view.plan,nodes};
    return {resolvedPlan,confirmDigest:digestText(JSON.stringify([request.projectId,request.runId,request.branchId,
        request.invocationId,view.confirmDigest,resolvedPlan,bindings]))};
}
