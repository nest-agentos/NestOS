import type {BlackboardEntry,InvocationIdentity,LocalApplicationServices,RoomSettings,RoomWorkflowOperatorPort,SubPlanSpec} from '@nestos/app-contracts/services';
import {sha256HexSync} from '@nestos/common';
import {roomArchiveSettled} from './archive';
import {resolveChainStages} from './chain-plan';
import {fail,normalizeSettings} from './rules';
import type {RoomDocument,RoomStore} from './store';
import {previewWorkflowPlan} from './workflow-plan';
import type {WorkflowRepository} from './workflow-repository';

type Services=Pick<LocalApplicationServices,'agentService'|'projects'|'vfs'>;
type Preview=Parameters<RoomWorkflowOperatorPort['previewAppend']>[0];

export function interactivePlan(settings:RoomSettings,nodeId='discussion'):SubPlanSpec {
    const normalized=normalizeSettings(settings);
    return {title:normalized.title,policy:{maxDepth:1,maxConcurrency:1,rootTokenBudget:normalized.tokenBudget,
        wallClockTimeoutMs:86400000,approvalTimeoutMs:3600000},nodes:[{
        nodeId,lifecycleMode:'interactive',dependsOn:[],onSignal:[],
        executor:{nodeKind:'swarm_room',settings:normalized,fallbackModels:[]},
    }]};
}

export async function previewAppend(services:Services,store:RoomStore,db:WorkflowRepository,request:Preview) {
    const {runId,branchId,roomId,revision,stages}=request;
    if (!Array.isArray(stages) || stages.length>7 || stages.some(stage=>!stage?.source)) return fail('INVALID_APPEND_STAGES');
    const room=await store.read({...request,roomId});
    const link=db.roomLink(roomId);
    if (room.revision!==revision || !roomArchiveSettled(room) || room.archive) return fail('ROOM_CUT_CHANGED');
    if (link ? link.runId!==runId || link.branchId!==branchId || link.lifecycleMode!=='interactive'
        : room.chainId || runId!==roomId || branchId!==roomId) return fail('WORKFLOW_BRANCH_SCOPE');
    const prior=link?db.readWorkflow(runId,branchId):undefined;
    const original=prior?.plan ?? interactivePlan(room.settings);
    const base=prior?{...original,policy:{...original.policy,rootTokenBudget:prior.budget.limit}}:original;
    if (base.nodes.length!==1) return fail('WORKFLOW_ALREADY_EXTENDED');
    const roomData=db.roomDocument(roomId);
    if (!room.artifacts.length && !(roomData && discussionOverrides(roomData).length) &&
        !(link && db.board.read(link.invocationId).some(({entry})=>entry.provenance.nodeId!=='$input' && entry.status!=='invalidated')))
        return fail('ROOM_BOARD_EMPTY');
    const [source]=base.nodes;
    const prepared=stages.length?await resolveChainStages(services,request,stages,undefined,store):[];
    const nodes=prepared.map(({settings,checkpoint},index)=>({inputContract:stages[index]!.inputContract,outputContract:stages[index]!.outputContract,priority:stages[index]!.priority,nodeId:'stage-'+(index+2),lifecycleMode:'bounded_stage' as const,
        dependsOn:[index?'stage-'+(index+1):source!.nodeId],onSignal:[],checkpointBeforeStart:checkpoint,
        executor:{nodeKind:'swarm_room' as const,settings,fallbackModels:stages[index]!.fallbackModels ?? []}}));
    const preview=nodes.length?await previewWorkflowPlan(services,{...request,plan:{...base,nodes},evidenceEntryIds:[]},db,undefined,undefined,source):undefined;
    const downstream=preview?.resolvedPlan.nodes ?? [];
    const resolvedPlan={...base,nodes:[source!,...downstream]};
    const head=link?.snapshotId ?? '';
    return {resolvedPlan,confirmDigest:sha256HexSync(JSON.stringify([request.projectId,runId,branchId,roomId,revision,head,base,preview?.confirmDigest,stages]))};
}

/** Existing Room artifacts are explicit publications. Transcript lines do not become evidence. */
export function discussionEntries(roomData:RoomDocument,row:InvocationIdentity,now:number):BlackboardEntry[] {
    const {room}=roomData;
    const artifacts:BlackboardEntry[]=room.artifacts.map(artifact=>({
        entryId:'room-'+sha256HexSync(room.id+'\n'+artifact.name).slice(0,32),kind:'decision',status:'active',title:artifact.name,
        body:artifact.content,citations:[],provenance:{...row,createdAt:new Date(now).toISOString(),authorId:artifact.author,
            authorType:artifact.author==='user'?'human':'agent'},
    }));
    return [...artifacts,...discussionOverrides(roomData).map(edit=>({
        entryId:'steer-'+edit.id,kind:'human_override' as const,status:'active' as const,title:'Human instruction',body:edit.body,citations:[],
        provenance:{...row,createdAt:new Date(edit.createdAt).toISOString(),authorId:edit.actor,authorType:'human' as const},
    }))];
}
export function discussionOverrides(roomData:RoomDocument) {
    const active=roomData.room.activeBranchId ?? 'main';
    return (roomData.overrides ?? []).filter(edit=>(edit.roomBranchId ?? 'main')===active);
}
