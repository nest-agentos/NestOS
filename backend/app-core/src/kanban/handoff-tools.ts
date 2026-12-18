import type {KernelAdaptersRuntimeOptions} from '@nestos/kernel-adapters';
import type {ISessionRepository} from '@nestos/llm-session';
import type {HandoffSelection} from '@nestos/app-contracts/services';
import {sessionGate,type HandoffHost} from './handoff-proposal';
import {swarmBindings} from './swarm-binding';
import {swarmHandoffs} from '../rooms/workflow-kanban-handoff';
import {proposalDigest} from './proposal-confirmation';
import {randomUUID} from '@nestos/common';
import {discussionGroups} from '../rooms/discussion-groups';
import {defaultDiscussionGroups,SESSION_HANDOFF_TOOL_IDS} from '@nestos/app-contracts';
type Tool=NonNullable<KernelAdaptersRuntimeOptions['effectTools']>[number];
const [targets,propose,linked]=SESSION_HANDOFF_TOOL_IDS;
const properties={suggestedExecution:{type:'object',additionalProperties:false,required:['kind'],properties:{
    kind:{type:'string',enum:['single-harness','swarm-playbook']},playbookId:{type:'string'}}},deliveryMode:{type:'string',enum:['source','build','release']},boardId:{type:'string'},datasetId:{type:'string'},revision:{type:'integer'},title:{type:'string'},acceptance:{type:'string'},
    targetKind:{enum:['decision','task'],type:'string'},selectedTaskIndices:{type:'array',items:{type:'integer'}},itemIds:{type:'array',items:{type:'string'}}};

function tool(id:string,description:string,invoke:Tool['invoke']):Tool {
    return {meta:{id,name:id,description,sideEffect:id===propose?'local':'none',timeoutMs:15000,type:'builtin',enabled:true},
        definition:{type:'function',function:{name:id,description,parameters:{type:'object',additionalProperties:false,
            properties:id===propose?properties:{},required:id===propose?['datasetId','revision']:[]}}},invoke};
}
export function handoffTools(get:()=>ReturnType<typeof sessionHandoffs>,sessions:ISessionRepository):Tool[]{
    const scope=async(sessionId:string)=>({sessionId,branch:(await sessions.getManifest(sessionId)).currentBranch});
    return [
        tool(targets,'List writable Kanban boards and available swarm templates.',async(_args,ctx)=>{
            const [boards,playbooks]=await Promise.all([get().handoffTargets(),get().templates(ctx.sessionId)]);
            return JSON.stringify({boards:boards.slice(0,30),playbooks:playbooks.slice(0,30)});
        }),
        tool(propose,'Propose tracking an aligned blackboard selection across sessions or worktrees. Only an explicit UI confirmation creates a manual draft or backlog task.',async(args,ctx)=>{
            const {sessionId,taskId,effectId}=ctx;
            const {requestId}=await get().suggest({...args as unknown as HandoffSelection,...await scope(sessionId),
                operationId:proposalDigest([sessionId,taskId,effectId])});
            return JSON.stringify({status:'pending_confirmation',requestId});
        }),
        tool(linked,'Read current status of confirmed links for this branch.',async(_args,ctx)=>JSON.stringify(await get().linkedStatus(await scope(ctx.sessionId)))),
    ];
}

export async function swarmTemplates(vfs:import('@nestos/vfs-core').IVFSManager){
    const catalog=await discussionGroups(vfs,{kind:'catalog',operationId:randomUUID()});
    const groups=new Map(defaultDiscussionGroups().map(row=>[row.id,row.group.name]));
    if(catalog.kind==='catalog')for(const row of catalog.entries)if(row.group)groups.set(row.id,row.group.name);
    return [...groups].map(([id,title])=>({id,title:title.slice(0,100)}));
}

export function sessionHandoffs(host:HandoffHost){
    return {...sessionGate(host),...swarmBindings(host),...swarmHandoffs(host)};
}
