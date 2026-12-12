import type {RuntimeServiceControl,RuntimeServiceDescriptor} from '@nestos/app-contracts/services';
import {kanbanVerificationMode,type KanbanService} from '@nestos/kanban/contracts';
import {safeCode,type DecisionContext,type KanbanAutomationJournal} from '@nestos/kanban/integration';
import {createBatchVerification,type BatchVerificationOptions,type BatchVerificationWork} from './batch-verification';
import type {ReviewJob} from './item-operation-types';
import {requireValue} from './validation';

interface MergeContext {
    decision:DecisionContext & {snapshot?:unknown};
    projectId:string;
    taskBoardId:string;
    itemId:string;
    acceptance:string[];
}
interface Options extends Omit<BatchVerificationOptions,'backfill'|'recoverHistory'|'target'|'previewTarget'> {
    mergeContext(job:ReviewJob):Promise<MergeContext|undefined>;
    describe(work:BatchVerificationWork):Promise<RuntimeServiceDescriptor|undefined>;
    provenance:NonNullable<RuntimeServiceControl['provenance']>;
    includesMerge(work:BatchVerificationWork,deployedCommit:string):Promise<boolean>;
}

const commit=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const settledMerge=(job:ReviewJob)=>job.action==='merge'&&job.state==='succeeded'&&job.phase==='settled';

/** Accept only settled operations. The host supplies authorized project and deployment observations. */
export function createSoftwareBatchVerification(options:Options) {
    const {journal,service}=options;
    const {register,...batch}=createBatchVerification({...options,
        target:row=>target(options,row),
        previewTarget:()=>{const reads=new Map<string,Promise<unknown>>();return row=>target(options,row,reads);},
        backfill:async board=>{await backfillMerges(journal,board,observeMerge);},
        recoverHistory:()=>recoverMergeHistory(service,journal,observeMerge),
    });
    async function observeMerge(job:ReviewJob):Promise<boolean>{
        if(!settledMerge(job)||!job.scopeId)return true;
        const marker='verification-merge-observed:'+job.id;
        if(await journal.get(marker))return true;
        const started=Date.now();
        try{
            const input=await mergedWork(options,job);
            if(input)await register(input);
            await journal.update(marker,old=>old??true);
            journal.diagnostic({operationId:job.id,boardId:job.boardId,stage:'batch.register',result:'success',count:input?1:0,durationMs:Date.now()-started});
            return true;
        }catch(error){journal.diagnostic({operationId:job.id,boardId:job.boardId,stage:'batch.register',result:'failure',
            code:safeCode(error,'BATCH_VERIFICATION_REGISTRATION_FAILED'),durationMs:Date.now()-started});return false;}
    }
    return {...batch,observeOperation:async(job:ReviewJob)=>{await observeMerge(job);}};
}

async function backfillMerges(journal:KanbanAutomationJournal,board:string,observe:(job:ReviewJob)=>Promise<boolean>):Promise<boolean>{
    const jobs=await journal.findForBoard<ReviewJob>('review-operation:',board,settledMerge);
    let complete=true;
    for(const {value} of jobs)if(!await observe(value))complete=false;
    return complete;
}

async function recoverMergeHistory(service:KanbanService,journal:KanbanAutomationJournal,observe:(job:ReviewJob)=>Promise<boolean>):Promise<void>{
    type Candidate={board:string;retryAt?:number};
    const key='verification-merge-history/1',saved=await journal.get<Candidate[]>(key);
    const remaining:Candidate[]=saved??(await service.catalog()).filter(board=>!board.lifecycle).map(({id})=>({board:id}));
    if(saved?.length===0)return;
    const now=Date.now(),selected=remaining.filter(row=>!row.retryAt||row.retryAt<=now).slice(0,2);
    for(const candidate of selected){
        const started=Date.now();
        try{
            const complete=await backfillMerges(journal,candidate.board,observe);
            if(complete){remaining.splice(remaining.indexOf(candidate),1);continue;}
        }catch(error){journal.diagnostic({operationId:'verification-merge-history',boardId:candidate.board,stage:'batch.history.board',
            result:'failure',code:safeCode(error,'BATCH_VERIFICATION_HISTORY_FAILED'),durationMs:Date.now()-started});}
        Object.assign(candidate,{retryAt:now+5*60_000});
    }
    if(!saved||selected.length)await journal.update(key,()=>remaining);
}

async function mergedWork(options:Options,job:ReviewJob){
    const sourceCommit=(job.result as {targetHead?:string})?.targetHead;
    requireValue(sourceCommit&&commit.test(sourceCommit),'BATCH_VERIFICATION_MERGE_UNVERIFIED');
    const context=await options.mergeContext(job);
    if(!context)return;
    const {decision,projectId,taskBoardId,itemId,acceptance}=context;
    const record=await options.service.record(decision.sourceBoardId,decision.recordId);
    const snapshot=decision.snapshot as typeof record|undefined;
    const delivery=snapshot?.deliveryOptions??snapshot??record;
    if(record.status!=='confirmed'||record.archivedAt!==undefined||kanbanVerificationMode(delivery)!=='build-cleanup')return;
    return {boardId:decision.sourceBoardId,recordId:decision.recordId,recordRevision:decision.recordRevision,taskBoardId,itemId,
        projectId,title:record.title,mergeOperationId:job.id,sourceCommit,mergedAt:job.createdAt,
        instructions:[snapshot?.content??record.content,...acceptance].join('\n\n').slice(0,16_000)};
}

async function target(options:Options,row:BatchVerificationWork,reads?:Map<string,Promise<unknown>>){
    const record=await cachedRead(reads,['record',row.boardId,row.recordId],()=>options.service.record(row.boardId,row.recordId));
    requireValue(record.status==='confirmed'&&record.archivedAt===undefined,'BATCH_VERIFICATION_SUPERSEDED');
    const descriptor=await options.describe(row);
    requireValue(descriptor?.project,'BATCH_VERIFICATION_TARGET_UNCONFIGURED');
    const {id,version,project}=descriptor;
    const proof=await cachedRead(reads,['release',id,version],async()=>options.provenance(version,id));
    requireValue(proof||!version.endsWith('-dirty'),'BATCH_VERIFICATION_RELEASE_DIRTY');
    if(!proof||proof.version!==version||proof.serviceId!==id||!commit.test(proof.sourceCommit))return;
    if(proof.sourceCommit!==row.sourceCommit&&!await cachedRead(reads,['ancestry',row.projectId,row.sourceCommit,proof.sourceCommit],
        ()=>options.includesMerge(row,proof.sourceCommit)))return;
    return {serviceId:id,version,sourceCommit:proof.sourceCommit,project};
}

function cachedRead<T>(reads:Map<string,Promise<unknown>>|undefined,key:unknown,read:()=>Promise<T>):Promise<T>{
    if(!reads)return read();
    const id=JSON.stringify(key),cached=reads.get(id) as Promise<T>|undefined;
    if(cached)return cached;
    const result=read();reads.set(id,result);return result;
}
