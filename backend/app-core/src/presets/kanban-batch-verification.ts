import type {RuntimeServiceControl} from '@nestos/app-contracts/services';
import type {KanbanClient,KanbanService} from '@nestos/kanban/contracts';
import {createSoftwareBatchVerification,verifySoftwareBatch,type BatchVerificationWork,type ReviewJob} from '@nestos/kanban-development';
import type {KanbanAutomationJournal} from '@nestos/kanban/integration';
import {runtimeIncludesCommit} from '@nestos/git-delivery/runtime';
import type {UserEventService} from '../events/service';
import type {DecisionConversation} from '../kanban/decision-conversation-ports';
import {workContext} from '../kanban/work-context';
import {requireValue} from '../kanban/validation';
import {projectHarnessVerificationPending,withProjectHarnessVerification} from '../projects/harness-verification';
import {preferredHarness,type ReadHarnessDefault} from './kanban-harness-settings';
import {developmentWorkspace} from './kanban-development-workspace';
import {managedServiceDeployment,serviceDeploymentView} from './managed-service-deployment';
import {managementScopeKey,type ManagementScope} from './kanban-management-scope-catalog';
import type {DevelopmentReviewOptions} from './kanban-development-review';

type Options=Pick<DevelopmentReviewOptions,'projects'|'remote'|'provider'>&{
    service:KanbanService;journal:KanbanAutomationJournal;client():KanbanClient;
    control:RuntimeServiceControl;events:UserEventService;wake():void;readHarnessDefault?:ReadHarnessDefault;
    projectNames(ids:string[]):Promise<ReadonlyMap<string,string>>;
};

export function developmentBatchVerification(options:Options){
    const {journal,service,control}=options;
    return createSoftwareBatchVerification({service,journal,wake:options.wake,projectNames:options.projectNames,
        mergeContext:job=>mergeContext(options,job),
        describe:row=>describe(options,row),
        provenance:async(version,id)=>control.provenance?.(version,id),
        includesMerge:(row,deployedCommit)=>includesMerge(options,row,deployedCommit),
        verificationPending:operationId=>projectHarnessVerificationPending(journal,operationId),
        verify:async(request,signal,work)=>{
            const board=await service.read(work.taskBoardId);
            const profile=(await preferredHarness('execution',board.settings,options.readHarnessDefault))?.profileId;
            return withProjectHarnessVerification(options,work.projectId,request,profile,signal,provider=>{
                if(provider)return verifySoftwareBatch(provider,request,signal);
                return verifySoftwareBatch({...control,batchVerificationAvailable:async(serviceId,project)=>{
                    const available=await control.batchVerificationAvailable?.(serviceId,project)??!!control.verifyBatch;
                    requireValue(available,'BATCH_VERIFICATION_HARNESS_UNAVAILABLE');
                    return true;
                }},request,signal);
            });
        },
        signal:(row,id,instruction)=>notifyCoordination(options,row,id,instruction),
        escalate:(row,id)=>options.events.journal.append(id,{type:'kanban.verification.needs-action',operationId:id,
            resourceId:'kanban:'+JSON.stringify(['personal:user-store',row.taskBoardId,row.itemId]),notification:'error'}).then(()=>{})});
}

async function mergeContext({journal,service}:Options,job:ReviewJob){
    const [board,scope]=await Promise.all([service.read(job.boardId),journal.get<ManagementScope>(managementScopeKey(job.scopeId!))]);
    if(!scope||scope.boardId!==board.id||scope.ownerId!==job.itemId)return;
    const owner=board.items.find(item=>item.id===scope.ownerId&&!item.deletedAt);if(!owner)return;
    const {decision}=await workContext(journal,board,owner);
    if(!decision)return;
    const acceptance=scope.contributors.flatMap(contributor=>board.items.find(item=>item.id===contributor.itemId)?.acceptance??[]);
    return {decision,projectId:scope.projectId,taskBoardId:board.id,itemId:owner.id,acceptance};
}

async function describe(options:Options,row:BatchVerificationWork){
    const item=(await options.service.item(row.taskBoardId,row.itemId)).item;
    const managed=managedServiceDeployment(options.control,async()=>serviceDeploymentView(
        await options.projects.openWorkspace((await options.projects.get(row.projectId)).path),options.remote,row.projectId),async()=>{});
    return managed?.describe?.(item);
}

async function includesMerge(options:Options,row:BatchVerificationWork,deployedCommit:string):Promise<boolean>{
    const included=await developmentWorkspace(options.remote,options.provider,row.projectId,
        process=>runtimeIncludesCommit(process,row.sourceCommit,deployedCommit));
    requireValue(included!==undefined,'BATCH_VERIFICATION_PROVENANCE_UNKNOWN');
    return included;
}

async function notifyCoordination(options:Options,row:BatchVerificationWork,id:string,instruction:string){
    const session=await options.client().planningSession?.(row.taskBoardId,row.itemId);
    const saved=session&&await options.journal.get<DecisionConversation>('record-conversation:'+session.analysisId);
    requireValue(row.batchId&&saved?.sessionId&&saved.binding.boardId===row.boardId&&saved.binding.recordId===row.recordId
        &&saved.binding.projectId===row.projectId&&saved.binding.retainedPlanning,'MANAGEMENT_SESSION_NOT_READY');
    const native=await options.remote.projectConversation(saved.binding.projectId,saved.binding.profileId,saved.sessionId);
    try{
        requireValue(native.enqueue,'NATIVE_QUEUE_UNSUPPORTED');
        await native.enqueue(instruction,[],saved.binding.selection,id,'next-turn');
        return saved.resourceId;
    }finally{await native.close();}
}
