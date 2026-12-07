import type {RunnableNode,SubPlanSpec} from '@nestos/app-contracts/services';
import type {WorkflowTurn} from './workflow-tools';
import {fail} from './rules';
import {validateWorkflowGraph} from './workflow-routing';

export const coordinatorTools=['list_swarms','list_playbooks','propose_chain_plan'] as const;
type Option={id:string;plan:SubPlanSpec};

export function validateCoordinator(node:RunnableNode) {
    if(node.executor.nodeKind!=='swarm_room') return;
    const {proposalOptions:options,allowedTools}=node.executor;
    if (!options && !allowedTools?.some(t=>coordinatorTools.some(name=>name===t))) return;
    if (!Array.isArray(options) || !options.length || options.length>8 || new Set(options.map(o=>o.id)).size!==options.length ||
        !options.every(o=>/^[\w-]{1,64}$/.test(o.id) && o.plan?.nodes?.length>0 && o.plan.nodes.length<=32) ||
        allowedTools?.length!==3 || !coordinatorTools.every(t=>allowedTools.includes(t))) fail('INVALID_COORDINATOR_CATALOG');
}

export function listProposals(options:readonly Option[],members:boolean) {
    if(!members) return options.map(o=>({id:o.id,title:o.plan.title,nodes:o.plan.nodes.map(n=>n.nodeId)}));
    const groups=new Map<string,unknown>();
    for(const {plan} of options) for(const n of plan.nodes) if(n.executor.nodeKind==='swarm_room')
        groups.set(n.nodeId,{id:n.nodeId,members:n.executor.settings.members.map(m=>({alias:m.alias,role:m.role,instructions:m.instructions}))});
    return [...groups.values()];
}

export function proposeWorkflow(turn:WorkflowTurn,op:string,options:readonly Option[],id:string,reason:string,stages?:{nodeId:string;dependsOn:string[]}[]) {
    const option=options.find(item=>item.id===id) ?? fail('WORKFLOW_PLAYBOOK_NOT_FOUND');
    const catalog=new Map(option.plan.nodes.map(n=>[n.nodeId,n]));
    const plan=stages?{...option.plan,nodes:stages.map(stage=>{
        const template=catalog.get(stage.nodeId) ?? fail('WORKFLOW_SWARM_NOT_IN_CATALOG');
        return {...template,dependsOn:stage.dependsOn};
    })}:option.plan;
    validateWorkflowGraph(plan);
    const receipt=turn.db.publishDrafts(op+'-proposal',turn.row,turn.author,[{entryId:'proposal-'+turn.row.invocationId,
        kind:'decision',title:option.plan.title,body:reason,citations:[]}],[turn.transcriptSha]);
    return turn.db.submitControlSignal(op+'-hold',turn.row,{signal:'PROPOSE_SUBPLAN',blackboardCommitId:receipt.snapshotId,subPlanDraft:plan});
}
