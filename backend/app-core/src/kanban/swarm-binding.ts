import {swarmContract} from './swarm-contract';
import type {SwarmTaskChoice,SwarmTaskScope,WorkflowPlaybook,HandoffPort} from '@nestos/app-contracts/services';
import {target,type HandoffHost} from './handoff-proposal';
import {ProposalConfirmationService,proposalDigest} from './proposal-confirmation';
import {bindingKey,readBinding,taskDigest,projectSwarm,swarmSystem,type Binding} from './swarm-executor';
import {workProjectId} from './task-projects';
import {requireValue} from './validation';

const gate=new ProposalConfirmationService();
const previewKey=(id:string)=>'swarm-preview:'+id;
const policy={maxDepth:1,maxConcurrency:1,rootTokenBudget:32000,wallClockTimeoutMs:3600000,approvalTimeoutMs:1800000};

async function task(host:HandoffHost,{boardId,itemId}:SwarmTaskScope){
    const [board,{item}]=await Promise.all([target(host.client,boardId),host.client.item(boardId,itemId)]);
    const projectId=workProjectId(item)??(await host.projects.personal()).project.id;
    await host.authorizeWorkflow(projectId);
    requireValue(host.workflows,'SWARM_EXECUTION_UNAVAILABLE');
    return {item,board,projectId,api:host.workflows};
}
async function freeze(host:HandoffHost,input:SwarmTaskChoice){
    const {item,board,projectId,api}=await task(host,input);
    requireValue(['backlog','open'].includes(item.status)&&!item.owner&&!item.launch?.admittedAt&&item.taskType==='execution'
        &&!item.externalRefs?.some(ref=>ref.system===swarmSystem),'SWARM_TASK_UNAVAILABLE');
    const {source,operationId,purpose,boardId,itemId}=input;
    requireValue(['group','template'].includes(source.kind)&&['research','review','planning'].includes(purpose),'SWARM_TEMPLATE_INVALID');
    const playbook:WorkflowPlaybook={title:item.title,policy,stages:[{source,outputContract:swarmContract(purpose)}]};
    const initialInput=JSON.stringify({purpose,title:item.title,responsibility:item.responsibility,acceptance:item.acceptance});
    const {resolvedPlan,confirmDigest}=await api.preview({projectId,operationId,playbook,initialInput,evidenceEntryIds:[]});
    const executor=resolvedPlan.nodes[0]?.executor;
    requireValue(resolvedPlan.nodes.length===1&&executor?.nodeKind==='swarm_room','SWARM_TEMPLATE_INVALID');
    const {title:group,members}=executor.settings;
    const requestId=proposalDigest([host.actor,boardId,itemId,operationId]);
    const models=members.map(m=>[m.alias,m.target.id,m.modelId].join(' · '));
    return gate.freeze({boardId,itemId,projectId,playbook,initialInput,group,models,confirmDigest,
        boardRevision:board.boardRevision,itemDigest:taskDigest(item)},host.actor,requestId);
}
type Frozen=Awaited<ReturnType<typeof freeze>>;

export function swarmBindings(host:HandoffHost):Pick<HandoffPort,'previewSwarmTask'|'bindSwarmTask'|'swarmTask'>{
    return {
        previewSwarmTask:async input=>{
            const p=await freeze(host,input);
            await host.journal.update<Frozen>(previewKey(p.requestId),()=>p);
            return {requestId:p.requestId,digest:p.digest,expiresAt:p.expiresAt,projectId:p.projectId,title:p.playbook.title,
                group:p.group,input:p.initialInput,models:p.models,tokenBudget:p.playbook.policy.rootTokenBudget};
        },
        bindSwarmTask:async(scope,requestId,digest)=>{
            const p=await host.journal.get<Frozen>(previewKey(requestId));
            requireValue(p&&p.itemId===scope.itemId&&p.boardId===scope.boardId,'SWARM_BINDING_INVALID');
            gate.check(p,host.actor,digest);
            const {item,projectId,board}=await task(host,scope);
            if(item.externalRefs?.some(r=>r.system===swarmSystem&&r.id===requestId&&r.revision===digest))return;
            requireValue(board.boardRevision===p.boardRevision&&p.projectId===projectId&&taskDigest(item)===p.itemDigest,'SWARM_TASK_CHANGED');
            await host.journal.update<Binding>(bindingKey(requestId),previous=>{
                requireValue(!previous||previous.digest===digest,'SWARM_BINDING_CHANGED');
                return p;
            });
            await host.client.execute(p.boardId,{operationId:'bind-'+requestId,expectedRevision:p.boardRevision,
                command:{type:'link-reference',itemId:item.id,reference:{system:swarmSystem,id:requestId,revision:digest}}});
        },
        swarmTask:async scope=>{
            const {item,api}=await task(host,scope);
            return projectSwarm(api,host.journal,await readBinding(host.journal,scope.boardId,item));
        },
    };
}
