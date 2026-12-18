import {sha256HexSync, t} from '@nestos/common';
import type {RuntimeServiceProject,RuntimeVerificationRequest,RuntimeVerificationResult} from '@nestos/app-contracts/services';
import type {KanbanBatchVerificationEntry,KanbanBoard,KanbanPrincipal,KanbanRecordPage,KanbanService,KanbanTaskProjection,KanbanVerificationBatch,KanbanVerificationBatchItem,KanbanVerificationCaseResult,KanbanVerificationStatus,KanbanVerificationWaiver,KanbanVerificationWaiverRequest} from '@nestos/kanban/contracts';
import {collaborationCommitted,journalCommand,safeCode,type KanbanAutomationJournal} from '@nestos/kanban/integration';
import {requireValue} from './validation';
import repairPrompt from './prompts/batch-repair.json';
import {ensureProjectTask,groupProjectVerification,projectVerificationChecked,projectVerificationOrder,projectVerificationTasks} from './batch-verification-project-tasks';

export interface BatchVerificationWork extends KanbanBatchVerificationEntry {
    instructions:string; serviceId?:string; project?:RuntimeServiceProject; mergedAt:number;
    finding?:string; retryAt?:number; repairProposal?:string; repairCounts?:Record<string,number>; repairTotal?:number;
    recheckable?:boolean;
}
interface BatchVerificationTarget {serviceId:string;version:string;sourceCommit:string;project:RuntimeServiceProject}
interface FrozenBatch extends KanbanVerificationBatch {work:BatchVerificationWork[];project:RuntimeServiceProject}
interface BoardIndex {entryGeneration?:number;nextVerificationAt?:number|null;followUpNeeded?:boolean;open?:string;history:string[];entries:string[];comments?:string[];autoRepair?:boolean;timeoutSeconds?:number;projects?:string[];projectChecks?:Record<string,number>}
interface Options {
    service:KanbanService; journal:KanbanAutomationJournal; wake():void;
    target(work:BatchVerificationWork):Promise<BatchVerificationTarget|undefined>;
    previewTarget?():Options['target'];
    verify(request:RuntimeVerificationRequest,signal:AbortSignal,work:BatchVerificationWork):Promise<RuntimeVerificationResult[]|undefined>;
    verificationPending?(operationId:string):Promise<boolean>;
    attemptTimeoutMs?:number;
    scheduleIntervalMs?:number;
    backfill?(board:string):Promise<void>;
    projectNames?(projects:string[]):Promise<ReadonlyMap<string,string>>;
    recoverHistory?():Promise<void>;
    signal(work:BatchVerificationWork,operationId:string,instruction:string):Promise<string|undefined>;
    escalate(work:BatchVerificationWork,operationId:string):Promise<void>;
}

export type {Options as BatchVerificationOptions};
const key=(board:string)=>'verification-board:'+board;
const entryKey=(id:string)=>'verification-entry:'+id;
const batchKey=(id:string)=>'verification-batch:'+id;
const slotKey=(board:string,id:string)=>'verification-record:'+JSON.stringify([board,id]);
const taskKey=(board:string,id:string)=>'verification-task:'+JSON.stringify([board,id]);
const boardsKey='verification-boards';
const scheduleKey='verification-next-scan';
const empty=():BoardIndex=>({entries:[],history:[]});
function invalidateSelection(index:BoardIndex):BoardIndex {
    return {...index,nextVerificationAt:undefined,followUpNeeded:undefined,entryGeneration:(index.entryGeneration??0)+1};
}
const terminal=new Set(['passed','waived','superseded']);
const waivable=new Set(['manual','failed','retry']);
const batchRepairLimit=5;
const defaultVerificationTimeoutSeconds=180;
const minVerificationTimeoutSeconds=30;
const maxVerificationTimeoutSeconds=570;
const batchSize=12;
const probeLimit=batchSize*2;
const retryDelay=5*60_000;
const scheduleInterval=60*60_000;
const digest=(value:unknown)=>sha256HexSync(JSON.stringify(value));
const checkId=(work:BatchVerificationWork)=>digest(work.instructions);
const append=(items:string[]|undefined,id:string)=>items?.includes(id)?items:[...items??[],id];

type MergeInput=Omit<BatchVerificationWork,'id'|'state'|'updatedAt'>;

export function createBatchVerification(options:Options) {
    const coordinator=new VerificationCoordinator(options);
    return {register:(input:MergeInput)=>coordinator.register(input),scan:()=>coordinator.scan(),
        quiesce:()=>coordinator.quiesce(),
        capabilities:{
            batchVerification:(board:string,before?:string,batchId?:string)=>coordinator.read(board,before,batchId),
            runBatchVerification:(board:string,id:string)=>coordinator.control(board,id),
            waiveBatchVerification:(board:string,request:KanbanVerificationWaiverRequest)=>coordinator.waive(board,request),
            configureBatchVerification:(board:string,id:string,automaticRepair:boolean,timeoutSeconds?:number)=>coordinator.control(board,id,automaticRepair,timeoutSeconds),
        },
        verificationPending:(board:string)=>coordinator.pendingCount(board),
        projectRecords:(board:string,page:KanbanRecordPage)=>projectRecords(options.journal,board,page),
        projectManagementTask:(board:string,item:string,task:KanbanTaskProjection)=>coordinator.projectTask(board,item,task),
    };
}

class VerificationCoordinator {
    private readonly lifecycle=new AbortController();
    private scanning?:Promise<void>;
    private nextScheduledAt=0;
    private wakeRequested=false;

    constructor(private readonly options:Options) {}

    private get journal(){return this.options.journal;}
    private get stopped(){return this.lifecycle.signal.aborted;}

    async pendingCount(board:string):Promise<number>{
        const index=await this.readIndex(board);
        return index.entries.length?(await this.activeEntries(board,index)).length:0;
    }

    async read(board:string,before?:string,batchId?:string) {
        const [definition,actor]=await Promise.all([(this.options.service.boardHeader?.(board)??this.options.service.read(board)),this.options.service.currentPrincipal()]);
        const index=await this.readIndex(board),start=before?index.history.indexOf(before)+1:0;
        requireValue(!before||start>0,'CURSOR_STALE');
        const ids=index.history.slice(start,start+20);
        requireValue(!batchId||index.history.includes(batchId),'BATCH_VERIFICATION_NOT_FOUND');
        const projects=index.projects??[];
        const [batches,pending,names]=await Promise.all([
            this.journal.getMany<FrozenBatch>([...new Set(batchId?[batchId,...ids]:ids)].map(batchKey)),
            this.activeEntries(board,index),
            projects.length?this.readProjectNames(board,projects):undefined,
        ]);
        const activeSessions=new Map(pending.filter(row=>row.sessionResource).map(row=>[row.id,row.sessionResource!]));
        return {entries:pending.map(publicEntry),batches:batches.flatMap(row=>row?[publicBatch(row,activeSessions)]:[]),
            projectTasks:await projectVerificationTasks(this.journal,projects,pending,index.projectChecks??{},
                !!(definition.lifecycle||definition.executionControl?.paused),names),
            automaticRepair:index.autoRepair===true,timeoutSeconds:index.timeoutSeconds??defaultVerificationTimeoutSeconds,canWaive:!definition.lifecycle&&coordinatorAllowed(definition,actor),before:start+ids.length<index.history.length?ids.at(-1):undefined};
    }

    private async readProjectNames(board:string,projects:string[]):Promise<ReadonlyMap<string,string>|undefined>{
        const started=Date.now();
        try{return await this.options.projectNames?.(projects);}
        catch(error){failure(this.options,board,board,'batch.project.names',error,started);}
    }

    async register(input:MergeInput):Promise<void>{
        if(this.stopped)return;
        const id=digest([input.boardId,input.recordId,input.recordRevision,input.taskBoardId,input.itemId,input.projectId]);
        let accepted=false;
        await this.journal.updateMany([
            ensureProjectTask(input.projectId,Date.now()),
            {key:entryKey(id),change:value=>{const next=registerMerge(value as BatchVerificationWork|undefined,input,id);accepted=next!==value;return next;}},
            {key:key(input.boardId),change:value=>{
                const index=(value as BoardIndex|undefined)??empty();
                return {...(accepted?invalidateSelection(index):index),
                    entries:accepted?append(index.entries,id):index.entries,projects:append(index.projects,input.projectId)};
            }},
            {key:slotKey(input.boardId,input.recordId),change:value=>append(value as string[],id)},
            {key:taskKey(input.taskBoardId,input.itemId),change:value=>append(value as string[],id)},
            {key:boardsKey,change:value=>append(value as string[],input.boardId)},
        ]);
    }

    async quiesce():Promise<void>{
        this.lifecycle.abort();
        await this.scanning;
    }

    scan():Promise<void>{
        if(this.stopped)return Promise.resolve();
        if(this.scanning)return this.scanning;
        const now=Date.now();
        if(now<this.nextScheduledAt&&!this.wakeRequested)return Promise.resolve();
        const requested=this.wakeRequested;
        this.wakeRequested=false;
        this.scanning=this.scanDue(now,requested).finally(()=>{
            this.scanning=undefined;
            if(!this.stopped&&this.wakeRequested)this.options.wake();
        });
        return this.scanning;
    }

    private async scanDue(now:number,requested:boolean):Promise<void>{
        const interval=this.options.scheduleIntervalMs??scheduleInterval;
        let scheduled=false;
        if(now>=this.nextScheduledAt){
            this.nextScheduledAt=await this.journal.update<number>(scheduleKey,old=>{
                scheduled=old===undefined||old<=now;
                return scheduled?now+interval:old!;
            });
        }
        if(!this.stopped&&(scheduled||requested))await this.scanBoards(scheduled);
    }

    private requestWake():void{
        this.wakeRequested=true;
        this.options.wake();
    }

    async control(board:string,id:string,automaticRepair?:boolean,timeoutSeconds?:number):Promise<void>{
        await this.authorize(board,id);
        requireValue(automaticRepair===undefined||typeof automaticRepair==='boolean','INVALID_VERIFICATION');
        requireValue(timeoutSeconds===undefined||typeof timeoutSeconds==='number'&&Number.isInteger(timeoutSeconds)
            &&timeoutSeconds>=minVerificationTimeoutSeconds&&timeoutSeconds<=maxVerificationTimeoutSeconds,'INVALID_VERIFICATION');
        const fingerprint=digest([board,automaticRepair,timeoutSeconds]),receipt='verification-control:'+id;
        const manual=automaticRepair===undefined&&timeoutSeconds===undefined;
        let fresh=false;
        await this.journal.updateMany([
            {key:receipt,change:old=>{requireValue(!old||old===fingerprint,'IDEMPOTENCY_CONFLICT');fresh=old===undefined;return fingerprint;}},
            manual
                ?{key:'verification-wake:'+board,change:old=>fresh?id:old}
                :{key:key(board),change:old=>{
                    if(!fresh)return old;
                    const current=(old as BoardIndex|undefined)??empty();
                    return {...current,...(automaticRepair===undefined?{}:{autoRepair:automaticRepair}),
                        ...(timeoutSeconds===undefined?{}:{timeoutSeconds})};
                }},
            {key:boardsKey,change:old=>append(old as string[],board)},
        ]);
        if(fresh||!manual)this.requestWake();
    }

    async waive(board:string,request:KanbanVerificationWaiverRequest):Promise<void>{
        const started=Date.now(),id=request?.operationId;
        try{
            const actor=await this.authorize(board,id);
            const reason=typeof request.reason==='string'?request.reason.trim():'';
            requireValue(reason.length>0&&reason.length<=500,'BATCH_VERIFICATION_WAIVER_REASON_REQUIRED');
            requireValue((request.batchId===undefined||/^verify-[a-f0-9]{64}$/.test(request.batchId))&&/^[a-f0-9]{64}$/.test(request.entryId),'INVALID_VERIFICATION');
            const caseIds=normalizeWaiverCaseIds(request.caseIds);
            const row=await this.journal.get<BatchVerificationWork>(entryKey(request.entryId));
            requireValue(row?.boardId===board,'BATCH_VERIFICATION_WAIVER_STALE');
            if(row.taskBoardId!==board)await this.authorize(row.taskBoardId,id);
            const waiver={...request,reason,...(caseIds?{caseIds}:{}),actor,at:Date.now()};
            if(request.batchId)await storeWaiver(this.journal,board,waiver);
            else {
                requireValue(!caseIds?.length,'INVALID_VERIFICATION');
                await storePendingWaiver(this.journal,board,waiver);
            }
            this.journal.diagnostic({boardId:board,operationId:id,stage:'batch.waive',result:'success',count:caseIds?.length,durationMs:Date.now()-started});
            this.requestWake();
        }catch(error){failure(this.options,board,id,'batch.waive',error,started);throw error;}
    }

    async projectTask(board:string,item:string,task:KanbanTaskProjection):Promise<KanbanTaskProjection>{
        if(task.phase!=='completed')return task;
        const verification=verificationStatus(latestWork(await this.entries(await this.journal.get<string[]>(taskKey(board,item))??[])));
        return verification.length?{...task,verification}:task;
    }

    private async readIndex(board:string):Promise<BoardIndex>{return await this.journal.get<BoardIndex>(key(board))??empty();}
    private async entries(ids:string[]):Promise<BatchVerificationWork[]>{
        const rows=await this.journal.getMany<BatchVerificationWork>(ids.map(entryKey));
        return rows.filter((row):row is BatchVerificationWork=>!!row);
    }

    private async activeEntries(board:string,index:BoardIndex):Promise<BatchVerificationWork[]>{
        const active=await this.entries(index.entries);
        const slots=await this.journal.getMany<string[]>([...new Set(active.map(row=>slotKey(board,row.recordId)))]);
        const ids=new Set(index.entries),prior=[...new Set(slots.flatMap(slot=>slot??[]))].filter(id=>!ids.has(id));
        const historical=await this.entries(prior);
        return latestWork([...active,...historical]).filter(row=>ids.has(row.id)&&!terminal.has(row.state));
    }

    private async scanBoards(scheduled:boolean):Promise<void>{
        if(scheduled){
            const started=Date.now();
            try{await this.options.recoverHistory?.();}
            catch(error){failure(this.options,'','verification-history','batch.history',error,started);}
        }
        for(const board of await this.journal.get<string[]>(boardsKey)??[]){
            if(this.stopped)return;
            const started=Date.now();
            try{await this.scanBoard(board,scheduled);}
            catch(error){failure(this.options,board,board,'batch.scan',error,started);}
        }
    }

    private async scanBoard(board:string,scheduled:boolean):Promise<void>{
        const [index,requested]=await Promise.all([this.readIndex(board),this.manualRequest(board)]);
        const due=scheduled&&(index.nextVerificationAt===undefined
            ||index.nextVerificationAt!==null&&index.nextVerificationAt<=Date.now());
        const selected=due&&(!!index.open||!!index.entries.length);
        const followUp=index.entries.length>0&&index.followUpNeeded!==false;
        if(!requested&&!selected&&!index.comments?.length&&!followUp)return;
        const definition=await (this.options.service.boardHeader?.(board)??this.options.service.read(board));
        if(definition.lifecycle)return;
        if(!definition.executionControl?.paused){
            if(requested)await this.runManual(board,requested);
            else if(selected||scheduled&&index.open)await this.select(board);
        }
        if(this.stopped)return;
        await drainComments(this.options,board);
        if(!definition.executionControl?.paused)await this.followUp(board);
    }

    private async manualRequest(board:string):Promise<string|undefined>{
        const [requested,seen]=await this.journal.getMany<string>(['verification-wake:'+board,'verification-wake-seen:'+board]);
        return requested!==seen?requested:undefined;
    }

    private async runManual(board:string,requested:string):Promise<void>{
        await this.postponeSchedule();
        try{
            await this.options.backfill?.(board);
            await this.select(board,requested);
            if(!this.stopped)await this.journal.update('verification-wake-seen:'+board,()=>requested);
        }finally{await this.postponeSchedule();}
    }

    private async postponeSchedule():Promise<void>{
        const next=Date.now()+(this.options.scheduleIntervalMs??scheduleInterval);
        this.nextScheduledAt=await this.journal.update<number>(scheduleKey,old=>Math.max(old??0,next));
    }

    private async select(board:string,trigger?:string):Promise<void>{
        const started=Date.now(),index=await this.readIndex(board);
        const existing=index.open&&await this.journal.get<FrozenBatch>(batchKey(index.open));
        if(existing&&!await this.execute(board,existing))return;
        if(this.stopped)return;
        const entries=await this.activeEntries(board,index);
        const resumed=new Set(existing?existing.work.map(row=>row.id):[]);
        await this.recoverProjectTasks(board,groupProjectVerification(entries).keys(),index.projects??[]);
        const work=entries.filter(row=>!resumed.has(row.id)&&runnable(row,started,!!trigger));
        if(!work.length&&!existing&&!trigger)await this.rememberDeadline(board,index,entries);
        const groups=groupProjectVerification(work);
        let checked=0,batches=0;
        for(const project of projectVerificationOrder(groups.keys(),index.projectChecks??{})){
            if(this.stopped)break;
            const result=await this.verifyProject(board,groups.get(project)!,started,trigger);
            checked+=result.checked;batches+=result.batches;
            await this.journal.update<BoardIndex>(key(board),old=>({
                ...(old??empty()),projectChecks:{...old?.projectChecks,...projectVerificationChecked([project],started)},
            }));
            if(result.pending)break;
        }
        this.journal.diagnostic({operationId:trigger??'verification-scan:'+board+':'+started,boardId:board,stage:trigger?'batch.manual.selection':'batch.scheduled.selection',
            result:batches||!work.length?'success':'failure',count:checked,durationMs:Date.now()-started,
            code:batches?undefined:work.length?'BATCH_VERIFICATION_NO_ELIGIBLE_TARGET':'BATCH_VERIFICATION_NO_PENDING_CHECKS'});
    }

    private async rememberDeadline(board:string,index:BoardIndex,entries:BatchVerificationWork[]):Promise<void>{
        let next=Infinity;
        for(const row of entries)if(scheduledEntry(row))next=Math.min(next,row.retryAt??0);
        const nextVerificationAt=Number.isFinite(next)?next:null;
        await this.journal.update<BoardIndex>(key(board),current=>
            current&&!current.open&&current.entryGeneration===index.entryGeneration&&current.nextVerificationAt!==nextVerificationAt
                ?{...current,nextVerificationAt}:current!);
    }

    private async verifyProject(board:string,work:BatchVerificationWork[],at:number,trigger?:string){
        let checked=0,batches=0;
        for(let start=0;start<work.length&&!this.stopped;start+=probeLimit){
            const rows=work.slice(start,start+probeLimit);
            const groups=await choose(this.options,rows);
            checked+=rows.length;
            for(const {target,work} of groups){
                for(let offset=0;offset<work.length&&!this.stopped;offset+=batchSize){
                    const batch=await freeze(this.options,board,target,work.slice(offset,offset+batchSize),at,trigger);
                    if(!batch)continue;
                    batches++;
                    if(!await this.execute(board,batch))return {checked,batches,pending:true};
                }
            }
        }
        return {checked,batches,pending:false};
    }

    private async recoverProjectTasks(board:string,projects:Iterable<string>,indexed:string[]):Promise<void>{
        const known=new Set(indexed),missing=[...projects].filter(projectId=>!known.has(projectId));
        for(let start=0;start<missing.length;start+=100){
            const group=missing.slice(start,start+100),now=Date.now();
            await this.journal.updateMany([
                ...group.map(projectId=>ensureProjectTask(projectId,now)),
                {key:key(board),change:old=>{
                    const index=(old as BoardIndex|undefined)??empty();
                    return {...index,projects:[...new Set([...index.projects??[],...group])]};
                }},
            ]);
        }
    }

    private async execute(board:string,batch:FrozenBatch):Promise<boolean>{
        if(batch.completedAt)return true;
        if(this.stopped)return false;
        const timeoutSeconds=(await this.readIndex(board)).timeoutSeconds??defaultVerificationTimeoutSeconds;
        const checks=batch.work.map(row=>({id:checkId(row),instructions:row.instructions}));
        const request:RuntimeVerificationRequest={operationId:batch.id,serviceId:batch.serviceId,version:batch.version,
            sourceCommit:batch.sourceCommit,project:batch.project,timeoutSeconds,checks:[...new Map(checks.map(check=>[check.id,check])).values()]};
        const result=await verifyFrozen(this.options,batch,request,this.lifecycle.signal);
        if(this.stopped||!result.results&&!result.code)return false;
        await finish(this.options,board,batch,result);
        return true;
    }

    private async followUp(board:string):Promise<void>{
        const index=await this.readIndex(board);
        if(!index.entries.length||index.followUpNeeded===false)return;
        const rows=(await this.activeEntries(board,index)).filter(row=>row.state==='failed'||row.state==='manual');
        if(!rows.length){
            await this.journal.update<BoardIndex>(key(board),current=>current?.entryGeneration===index.entryGeneration&&current
                ?{...current,followUpNeeded:false}:current!);
            return;
        }
        let sent=0;
        for(const row of rows){
            if(this.stopped||sent>=batchSize)return;
            if(await publishFinding(this.options,row,index.autoRepair===true))sent++;
        }
    }

    private async authorize(board:string,id:string){
        requireValue(typeof id==='string'&&/^[\w-]{1,128}$/.test(id),'INVALID_OPERATION_ID');
        const service=this.options.service,[definition,actor]=await Promise.all([service.boardHeader?.(board)??service.read(board),service.currentPrincipal()]);
        requireValue(coordinatorAllowed(definition,actor),'COORDINATOR_REQUIRED');
        requireValue(!definition.lifecycle&&!this.stopped,'BOARD_STOPPING');
        return actor;
    }
}

function coordinatorAllowed(board:Pick<KanbanBoard,'members'>,actor:KanbanPrincipal):boolean{
    return actor.kind==='human'&&!!board.members?.some(row=>row.kind==='human'&&row.id===actor.id&&row.roles?.includes('coordinator'));
}

const validCaseId=/^[a-zA-Z0-9][\w.-]{0,79}$/;
const caseLine=/^([a-zA-Z0-9][\w.-]{0,79})\s+\[(passed|failed|retry|manual|missing)\](?::\s*(.*))?$/;

function normalizeWaiverCaseIds(caseIds:string[]|undefined):string[]|undefined{
    if(caseIds===undefined)return undefined;
    requireValue(Array.isArray(caseIds)&&caseIds.length>0&&caseIds.length<=32
        &&caseIds.every(id=>typeof id==='string'&&validCaseId.test(id)),'INVALID_VERIFICATION');
    return [...new Set(caseIds)];
}

function parseEvidenceCases(evidence:string|undefined):KanbanVerificationCaseResult[]{
    if(!evidence)return [];
    const rows:KanbanVerificationCaseResult[]=[];
    for(const raw of evidence.split(/\r?\n/)){
        const match=caseLine.exec(raw.trim());
        if(match)rows.push({id:match[1],outcome:match[2] as KanbanVerificationCaseResult['outcome'],...(match[3]?{evidence:match[3]}:{})});
    }
    return rows;
}

function applyItemWaiver(item:KanbanVerificationBatchItem,waiver:KanbanVerificationWaiver):{item:KanbanVerificationBatchItem;settled:boolean}{
    if(!waiver.caseIds?.length){
        const cases=item.cases?.map(row=>row.outcome!=='passed'&&row.kind!=='baseline'&&!row.waiver?{...row,waiver}:row);
        return {item:{...item,waiver,...(cases?{cases}:{})},settled:true};
    }
    const baseCases=item.cases?.length?item.cases:parseEvidenceCases(item.evidence);
    const byId=new Map(baseCases.map(row=>[row.id,row]));
    for(const id of waiver.caseIds){
        const target=byId.get(id);
        requireValue(target&&target.kind!=='baseline'&&target.outcome!=='passed'&&!target.waiver,'BATCH_VERIFICATION_WAIVER_STALE');
    }
    const selected=new Set(waiver.caseIds);
    const cases=baseCases.map(row=>selected.has(row.id)?{...row,waiver}:row);
    const settled=cases.every(row=>row.outcome==='passed'||!!row.waiver);
    return {item:{...item,cases,...(settled?{waiver}:{})},settled};
}

async function storePendingWaiver(journal:KanbanAutomationJournal,board:string,waiver:KanbanVerificationWaiver):Promise<void>{
    const {operationId,entryId,actor,reason,at}=waiver;
    const fingerprint=digest([board,actor.id,null,entryId,reason,[]]);
    let fresh=false;
    await journal.updateMany([
        {key:'verification-waiver:'+operationId,change:old=>{
            requireValue(!old||old===fingerprint,'IDEMPOTENCY_CONFLICT');
            fresh=old===undefined;return fingerprint;
        }},
        {key:entryKey(entryId),change:old=>{
            if(!fresh)return old;
            const row=old as BatchVerificationWork|undefined;
            requireValue(row?.boardId===board&&!row.batchId&&!row.repairProposal&&waivable.has(row.state),'BATCH_VERIFICATION_WAIVER_STALE');
            return {...row,state:'waived',waiver,updatedAt:at};
        }},
        {key:key(board),change:old=>{
            if(!fresh)return old;
            const index=old as BoardIndex;
            return {...invalidateSelection(index),entries:index.entries.filter(id=>id!==entryId)};
        }},
    ]);
}

async function storeWaiver(journal:KanbanAutomationJournal,board:string,waiver:KanbanVerificationWaiver):Promise<void>{
    const {actor,batchId,entryId,operationId,reason,at,caseIds}=waiver, receipt='verification-waiver:'+operationId;
    requireValue(batchId,'INVALID_VERIFICATION');
    const fingerprint=digest([board,actor.id,batchId,entryId,reason,caseIds??[]]);
    let fresh=false,settled=true;
    await journal.updateMany([
        {key:receipt,change:old=>{requireValue(!old||old===fingerprint,'IDEMPOTENCY_CONFLICT');fresh=old===undefined;return fingerprint;}},
        {key:batchKey(batchId),change:old=>{
            if(!fresh)return old;
            const batch=old as FrozenBatch|undefined;
            const target=batch?.completedAt&&batch.work.some(row=>row.boardId===board&&row.id===entryId)
                ?batch.items.find(row=>row.id===entryId&&row.outcome&&waivable.has(row.outcome)):undefined;
            requireValue(target,'BATCH_VERIFICATION_WAIVER_STALE');
            const applied=applyItemWaiver(target,waiver);
            settled=applied.settled;
            return {...batch!,items:batch!.items.map(row=>row.id===entryId?applied.item:row)};
        }},
        {key:entryKey(entryId),change:old=>{
            if(!fresh)return old;
            const row=old as BatchVerificationWork|undefined;
            requireValue(row?.boardId===board&&row.batchId===batchId&&!row.repairProposal&&waivable.has(row.state),'BATCH_VERIFICATION_WAIVER_STALE');
            return settled?{...row,state:'waived',waiver,updatedAt:at}:{...row,updatedAt:at};
        }},
        {key:key(board),change:old=>{
            if(!fresh)return old;
            const index=old as BoardIndex;
            return {...index,entries:settled?index.entries.filter(id=>id!==entryId):index.entries,comments:append(index.comments,batchId)};
        }},
    ]);
}

function registerMerge(old:BatchVerificationWork|undefined,input:MergeInput,id:string):BatchVerificationWork {
    if(old&&(old.mergedAt>input.mergedAt||old.mergeOperationId===input.mergeOperationId))return old;
    return {...input,id,state:'waiting-deployment',updatedAt:input.mergedAt,repairAttempts:old?.repairAttempts,finding:old?.finding,
        repairCounts:old?.repairCounts,repairTotal:old?totalRepairs(old):undefined};
}

function totalRepairs(row:BatchVerificationWork):number {
    return row.repairTotal??Math.max(row.repairAttempts??0,Object.values(row.repairCounts??{}).reduce((total,count)=>total+count,0));
}

function scheduledEntry(row:BatchVerificationWork):boolean{
    return row.state==='waiting-deployment'||row.state==='waiting-verification'||row.state==='retry';
}

function runnable(row:BatchVerificationWork,now:number,manual:boolean):boolean {
    if(row.state==='manual')return manual&&(row.recheckable===true||row.code==='BATCH_VERIFICATION_REPAIR_LIMIT');
    return scheduledEntry(row)&&(manual||!row.retryAt||row.retryAt<=now);
}

async function choose(options:Options,work:BatchVerificationWork[]) {
    const eligible:Array<{work:BatchVerificationWork[];target:BatchVerificationTarget}>=[];
    const resolveTarget=options.previewTarget?.()??options.target;
    for(const row of work){
        const started=Date.now();
        try{
            const target=await resolveTarget(row);
            if(target){
                await patch(options,row,{state:'waiting-verification',version:target.version,code:undefined});
                const group=eligible.find(group=>sameTarget(group.target,target));
                if(group)group.work.push(row);
                else eligible.push({work:[row],target});
            }
            else await patch(options,row,{state:'waiting-deployment',code:'BATCH_VERIFICATION_VERSION_NOT_DEPLOYED',retryAt:started+retryDelay});
        }catch(error){
            const code=safeCode(error,'BATCH_VERIFICATION_TARGET_UNKNOWN');
            const blocked=needsAuthorization(code);
            await patch(options,row,{state:code==='BATCH_VERIFICATION_SUPERSEDED'?'superseded':blocked?'manual':'retry',
                recheckable:blocked,code,retryAt:blocked?undefined:started+retryDelay});
            failure(options,row.boardId,row.id,'batch.target',error,started);
        }
    }
    return eligible;
}

const sameTarget=(left:BatchVerificationTarget,right:BatchVerificationTarget)=>left.serviceId===right.serviceId&&left.version===right.version
    &&left.sourceCommit===right.sourceCommit&&digest(left.project)===digest(right.project);

async function freeze(options:Options,board:string,target:BatchVerificationTarget,work:BatchVerificationWork[],at:number,trigger:string|undefined):Promise<FrozenBatch|undefined> {
    const id='verify-'+digest([board,target,work.map(row=>[row.id,row.mergeOperationId]),at,trigger]);
    const batch={...target,id,projectId:work[0].projectId,createdAt:at,work,items:work.map(row=>({id:row.id,title:row.title}))};
    try {
        await options.journal.updateMany([
            {key:key(board),change:value=>{const index=value as BoardIndex;requireValue(!index.open,'BATCH_VERIFICATION_BUSY');return {...index,open:id,history:[id,...index.history]};}},
            {key:batchKey(id),change:old=>old??batch},
            ...work.map(row=>({key:entryKey(row.id),change:(value:unknown)=>{const current=value as BatchVerificationWork;
                requireValue(current.mergeOperationId===row.mergeOperationId&&runnable(current,at,!!trigger),'BATCH_VERIFICATION_STALE');
                return {...current,state:'verifying',batchId:id,version:target.version,updatedAt:at};}})),
        ]);
        return batch;
    }catch(error){if(!['BATCH_VERIFICATION_BUSY','BATCH_VERIFICATION_STALE'].includes(safeCode(error,'')))throw error;}
}

async function verifyFrozen(options:Options,batch:FrozenBatch,request:RuntimeVerificationRequest,stopping:AbortSignal) {
    const started=Date.now();
    const budgetMs=options.attemptTimeoutMs??Math.min(600_000,Math.max(90_000,((request.timeoutSeconds??defaultVerificationTimeoutSeconds)+30)*1000));
    const deadline=AbortSignal.timeout(budgetMs),signal=AbortSignal.any([deadline,stopping]);
    try{
        return {results:await withVerificationDeadline(signal,async()=>{
            await recheckTarget(options,batch);
            signal.throwIfAborted();
            const results=await options.verify(request,signal,batch.work[0]);
            requireValue(results,'BATCH_VERIFICATION_RUNNER_UNAVAILABLE');
            signal.throwIfAborted();
            await recheckTarget(options,batch);
            return validatedResults(request,results);
        })};
    }catch(error){
        if(stopping.aborted)return {};
        failure(options,batch.work[0].boardId,batch.id,'batch.run',error,started);
        const code=safeCode(error,'BATCH_VERIFICATION_RUN_FAILED');
        if(code==='BATCH_VERIFICATION_HARNESS_RESULT_UNKNOWN'||code==='BATCH_VERIFICATION_TIMED_OUT'
            &&await options.verificationPending?.(batch.id))return {};
        return {code};}
}

async function recheckTarget(options:Options,batch:FrozenBatch):Promise<void> {
    const target=await options.target(batch.work[0]);
    requireValue(target&&sameTarget(batch,target),'BATCH_VERIFICATION_VERSION_CHANGED');
}

async function withVerificationDeadline<T>(signal:AbortSignal,run:()=>Promise<T>):Promise<T> {
    let abort:()=>void;
    const interrupted=new Promise<never>((_resolve,reject)=>{
        abort=()=>{try{requireValue(false,'BATCH_VERIFICATION_TIMED_OUT');}catch(error){reject(error);}};
        signal.addEventListener('abort',abort,{once:true});
        if(signal.aborted)abort();
    });
    try{return await Promise.race(signal.aborted?[interrupted]:[interrupted,run()]);}
    finally{signal.removeEventListener('abort',abort!);}
}

function validCaseReceipt(row:unknown):boolean {
    if(!row||typeof row!=='object')return false;
    const item=row as Record<string,unknown>;
    return typeof item.id==='string'&&validCaseId.test(item.id)
        &&(item.kind===undefined||['baseline','check','manual'].includes(item.kind as string))
        &&['passed','failed','retry','manual','missing'].includes(item.outcome as string)
        &&(item.code===undefined||typeof item.code==='string'&&/^[A-Z][A-Z0-9_]{0,79}$/.test(item.code))
        &&(item.evidence===undefined||typeof item.evidence==='string'&&item.evidence.length<=1000);
}

function validatedResults(request:RuntimeVerificationRequest,results:RuntimeVerificationResult[]){
    const ids=new Set(request.checks.map(check=>check.id));
    requireValue(Array.isArray(results)&&results.length<=ids.size&&results.every(row=>row&&ids.delete(row.id)
        &&['passed','failed','retry','manual'].includes(row.outcome)&&typeof row.evidence==='string'&&row.evidence.trim().length&&row.evidence.length<=4000
        &&(row.code===undefined||row.outcome!=='passed'&&typeof row.code==='string'&&/^[A-Z][A-Z0-9_]{0,79}$/.test(row.code))
        &&(row.finding===undefined||row.outcome==='failed'&&/^[\w.-]{1,128}$/.test(row.finding))
        &&(row.cases===undefined||Array.isArray(row.cases)&&row.cases.length<=64&&row.cases.every(validCaseReceipt))),'BATCH_VERIFICATION_RECEIPT_INVALID');
    return new Map(results.map(row=>[row.id,row]));
}

async function finish(options:Options,board:string,batch:FrozenBatch,receipt:{results?:Map<string,RuntimeVerificationResult>;code?:string}) {
    const completedAt=Date.now(),outcomes=batch.work.map(row=>{
        const result=receipt.results?.get(checkId(row));
        const code=result?.outcome==='passed'?undefined:receipt.code??result?.code
            ??(result?.outcome==='failed'?'BATCH_VERIFICATION_FAILED':'BATCH_VERIFICATION_INCOMPLETE');
        return {row,result,code,outcome:result?.outcome??(code&&needsAuthorization(code)?'manual' as const:'retry' as const)};
    });
    const items=outcomes.map(({row,result,code,outcome})=>({id:row.id,title:row.title,outcome,code,
        evidence:result?.evidence??(outcome==='manual'?code:undefined),
        ...(result?.cases?.length?{cases:result.cases}:{})}));
    const passed=new Set<string>();
    await options.journal.updateMany([
        {key:batchKey(batch.id),change:old=>(old as FrozenBatch)?.completedAt?old:{...batch,items,completedAt,code:receipt.code}},
        ...outcomes.map(({row,result,code,outcome})=>({key:entryKey(row.id),change:(old:unknown)=>{
            const current=old as BatchVerificationWork;
            if(current.batchId!==batch.id||current.mergeOperationId!==row.mergeOperationId||current.state!=='verifying')return old;
            if(outcome==='passed')passed.add(row.id);
            return settle(current,result,code,outcome,completedAt);
        }})),
        {key:key(board),change:old=>{
            const index=old as BoardIndex;
            if(index.open!==batch.id)return index;
            return {...invalidateSelection(index),open:undefined,entries:index.entries.filter(id=>!passed.has(id)),
                comments:items.some(item=>item.evidence)?append(index.comments,batch.id):index.comments};
        }},
    ]);
    const nonPassing=items.find(item=>item.outcome!=='passed');
    options.journal.diagnostic({operationId:batch.id,boardId:board,stage:'batch.settle',result:nonPassing?'failure':'success',
        code:receipt.code??nonPassing?.code,count:items.length,durationMs:completedAt-batch.createdAt});
}

function needsAuthorization(code:string):boolean{
    return ['BATCH_VERIFICATION_PERMISSION_DENIED','BATCH_VERIFICATION_SANDBOX_UNAVAILABLE','SERVICE_PROJECT_UNAUTHORIZED',
        'SERVICE_PROJECT_SOURCE_CHECKOUT_MISMATCH','TEMP_PROCESS_CLEANUP_UNCONFIRMED','BATCH_VERIFICATION_SUITE_INVALID',
        'BATCH_VERIFICATION_RUNNER_UNAVAILABLE','BATCH_VERIFICATION_HARNESS_UNAVAILABLE','BATCH_VERIFICATION_HARNESS_CHANGED','BATCH_VERIFICATION_TARGET_UNCONFIGURED','FORBIDDEN','EACCES','EPERM'].includes(code);
}

async function drainComments(options:Options,board:string):Promise<void>{
    const index=await options.journal.get<BoardIndex>(key(board));
    for(const id of (index?.comments??[]).slice(0,4)){
        const batch=await options.journal.get<FrozenBatch>(batchKey(id));
        const started=Date.now();
        try{
            requireValue(batch?.completedAt,'BATCH_VERIFICATION_RECEIPT_INVALID');
            for(const item of batch.items){
                if(item.evidence&&item.outcome)await publishComment(options,board,batch,item);
                for(const waiver of itemWaivers(item))await publishWaiver(options,board,batch,item,waiver);
            }
            await acknowledgeBatchComments(options.journal,board,batch);
        }catch(error){failure(options,board,id,'batch.comment',error,started);}
    }
}

function itemWaivers(item:FrozenBatch['items'][number]):KanbanVerificationWaiver[]{
    const seen=new Map<string,KanbanVerificationWaiver>();
    for(const row of item.cases??[])if(row.waiver)seen.set(row.waiver.operationId,row.waiver);
    if(item.waiver)seen.set(item.waiver.operationId,item.waiver);
    return [...seen.values()];
}

async function acknowledgeBatchComments(journal:KanbanAutomationJournal,board:string,batch:FrozenBatch):Promise<void>{
    const stamp=(value:FrozenBatch)=>digest(value.items.map(item=>[item.waiver?.operationId,item.cases?.map(row=>row.waiver?.operationId)]));
    const published=stamp(batch);
    let unchanged=false;
    await journal.updateMany([
        {key:batchKey(batch.id),change:old=>{
            unchanged=!!old&&stamp(old as FrozenBatch)===published;
            return old;
        }},
        {key:key(board),change:old=>{
            const index=old as BoardIndex|undefined;
            return unchanged&&index?{...index,comments:index.comments?.filter(value=>value!==batch.id)}:old;
        }},
    ]);
}

async function publishComment(options:Options,board:string,batch:FrozenBatch,item:FrozenBatch['items'][number]){
    const row=batch.work.find(entry=>entry.id===item.id);
    requireValue(row&&item.outcome,'BATCH_VERIFICATION_RECEIPT_INVALID');
    const route=encodeURIComponent('/board/'+encodeURIComponent(board)+'/@verification/'+batch.id);
    try{
        await journalCommand(options.journal,options.service,row.taskBoardId,batch.id+'-result-'+row.id.slice(0,16),{
            type:'message',itemId:row.itemId,recipientSessionIds:[],message:[t('kanban.batchVerification.title'),
                batch.version,t(`kanban.batchVerification.state.${item.outcome}` as const),
                '['+t('kanban.batchVerification.history')+'](#/kanban/'+route+')',item.evidence].join('\n').slice(0,4000)});
    }catch(error){if(safeCode(error,'')!=='ITEM_NOT_FOUND')throw error;}
}

async function publishWaiver(options:Options,board:string,batch:FrozenBatch,item:FrozenBatch['items'][number],waiver:KanbanVerificationWaiver){
    const row=batch.work.find(entry=>entry.id===item.id);
    requireValue(row&&waiver&&item.outcome,'BATCH_VERIFICATION_RECEIPT_INVALID');
    const route=encodeURIComponent('/board/'+encodeURIComponent(board)+'/@verification/'+batch.id);
    try{
        await journalCommand(options.journal,options.service,row.taskBoardId,'verify-waiver-'+digest(waiver.operationId),{
            type:'message',itemId:row.itemId,recipientSessionIds:[],message:[
                t('kanban.batchVerification.state.waived'),batch.version,
                ...(waiver.caseIds?.length?[t('kanban.batchVerification.waivedCases',{cases:waiver.caseIds.join(', ')})]:[]),
                t('kanban.batchVerification.waivedBy',{actor:waiver.actor.id}),
                t('kanban.batchVerification.priorResult',{state:t(`kanban.batchVerification.state.${item.outcome}`),code:item.code??batch.code??''}),
                t('kanban.batchVerification.waiverReason')+'：'+waiver.reason,
                '['+t('kanban.batchVerification.history')+'](#/kanban/'+route+')',
            ].join('\n')});
    }catch(error){if(safeCode(error,'')!=='ITEM_NOT_FOUND')throw error;}
}

function settle(row:BatchVerificationWork,result:RuntimeVerificationResult|undefined,code:string|undefined,outcome:RuntimeVerificationResult['outcome'],at:number) {
    const finding=outcome==='retry'||outcome==='manual'?row.finding:result?.finding;
    const attempts=finding?row.repairCounts?.['finding:'+finding]??(finding===row.finding?row.repairAttempts??0:0):0;
    const exhausted=outcome==='failed'&&totalRepairs(row)>=batchRepairLimit;
    const state=outcome==='failed'&&(!finding||exhausted)?'manual':outcome;
    return {...row,state,code:exhausted?'BATCH_VERIFICATION_REPAIR_LIMIT':code,evidence:result?.evidence,updatedAt:at,finding,repairAttempts:attempts,
        recheckable:outcome==='manual',retryAt:outcome==='retry'?at+retryDelay:undefined};
}

async function publishFinding(options:Options,row:BatchVerificationWork,enabled:boolean) {
    if(row.repairProposal&&await collaborationCommitted(options.journal,row.repairProposal,row.taskBoardId,row.itemId)){
        await settleBatchRepair(options.journal,row.id,row.repairProposal);
        return true;
    }
    if(row.state==='failed'&&enabled){
        const id=repairSignalId(row),started=Date.now();
        if(await options.journal.get('verification-notified:'+id))return;
        try{
            const sessionResource=await options.signal(row,id,repairInstruction(row));
            if(sessionResource)await patch(options,row,{sessionResource});
            await options.journal.update('verification-notified:'+id,old=>old??true);
            return true;
        }catch(error){
            await patch(options,row,{state:'manual',code:safeCode(error,'BATCH_VERIFICATION_REPAIR_UNAVAILABLE')});
            failure(options,row.boardId,id,'batch.repair.notify',error,started);
        }
    }
    return escalateFinding(options,row);
}

async function escalateFinding(options:Options,row:BatchVerificationWork) {
    const id='verification-attention-'+digest(row.code==='BATCH_VERIFICATION_REPAIR_LIMIT'?[row.id,row.code]:[row.id,row.finding??row.batchId,row.repairAttempts]);
    if(await options.journal.get('verification-notified:'+id))return;
    await options.escalate(row,id);
    await options.journal.update('verification-notified:'+id,old=>old??true);
    return true;
}

function repairInstruction(row:BatchVerificationWork):string {
    const {id,batchId,itemId,version,sourceCommit,evidence}=row;
    return repairPrompt.instruction+JSON.stringify({verificationId:id+'.'+batchId,itemId,version,sourceCommit,evidence});
}

const repairSignalId=(row:BatchVerificationWork)=>'verification-repair-'+digest([row.id,row.finding,row.repairAttempts??0]);

async function patch(options:Options,row:BatchVerificationWork,update:Partial<BatchVerificationWork>) {
    let changed=false;
    await options.journal.updateMany([
        {key:entryKey(row.id),change:value=>{
            const old=value as BatchVerificationWork|undefined;
            changed=old?.mergeOperationId===row.mergeOperationId&&old.state===row.state;
            return changed?{...old,...update}:old;
        }},
        {key:key(row.boardId),change:value=>changed&&value?invalidateSelection(value as BoardIndex):value},
    ]);
}

function publicEntry({instructions:_instructions,project:_project,serviceId:_serviceId,finding:_finding,retryAt:_retry,mergedAt:_mergedAt,repairProposal:_repairProposal,repairCounts:_counts,repairTotal:_repairTotal,recheckable:_recheckable,...row}:BatchVerificationWork){return row;}
function publicBatch({work,project:_project,...row}:FrozenBatch,sessions?:ReadonlyMap<string,string>):KanbanVerificationBatch {
    const byId=new Map(work?.map(entry=>[entry.id,entry]));
    return {...row,items:row.items.map(item=>{
        const source=byId.get(item.id),sessionResource=sessions?.get(item.id)??source?.sessionResource;
        if(!source&&!sessionResource)return item;
        return {...item,...(source?{boardId:source.boardId,recordId:source.recordId,taskBoardId:source.taskBoardId,itemId:source.itemId}:{}),
            ...(sessionResource?{sessionResource}:{})};
    })};
}

async function projectRecords(journal:KanbanAutomationJournal,board:string,page:KanbanRecordPage):Promise<KanbanRecordPage> {
    const complete=page.items.filter(row=>row.progress?.state==='completed'),slotIds=await journal.getMany<string[]>(complete.map(row=>slotKey(board,row.id)));
    const ids=[...new Set(slotIds.flatMap(rows=>rows??[]))];
    const rows=new Map((await journal.getMany<BatchVerificationWork>(ids.map(entryKey))).flatMap(row=>row?[[row.id,row]]:[]));
    const projected=new Map(complete.map((row,index)=>[row.id,latestWork((slotIds[index]??[]).flatMap(id=>rows.get(id)??[]))]));
    return {...page,items:page.items.map(row=>{
        const work=projected.get(row.id);if(!work?.length||!row.progress)return row;
        const verification=verificationStatus(work),state=projectState(work);
        if(!verification.length)return row;
        const progress={...row.progress,verification,sourceDelivered:true,runtimeVerified:work.every(item=>item.state==='passed')};
        return {...row,progress:state?{...progress,state,reason:state==='needs-action'?'BATCH_VERIFICATION_NEEDS_ACTION':'BATCH_VERIFICATION_PENDING'}:progress};
    })};
}

function latestWork(rows:BatchVerificationWork[]):BatchVerificationWork[]{
    const byProject=new Map<string,BatchVerificationWork>();
    for(const row of rows){
        const id=JSON.stringify([row.recordId,row.taskBoardId,row.itemId,row.projectId]);
        const previous=byProject.get(id);
        if(!previous||previous.recordRevision<row.recordRevision
            ||previous.recordRevision===row.recordRevision&&previous.mergedAt<row.mergedAt)byProject.set(id,row);
    }
    return [...byProject.values()];
}

function verificationStatus(rows:BatchVerificationWork[]):KanbanVerificationStatus[] {
    return rows.filter(row=>row.state!=='superseded').map(({boardId,projectId,batchId,state,code,waiver})=>({boardId,projectId,batchId,state,code,...(waiver?{waiver}:{})}));
}

function projectState(rows:BatchVerificationWork[]):'waiting-verification'|'needs-action'|undefined {
    if(rows.some(row=>row.state==='manual'||row.state==='failed'))return 'needs-action';
    if(rows.some(row=>!terminal.has(row.state)))return 'waiting-verification';
}

function failure({journal}:Options,boardId:string,operationId:string,stage:string,error:unknown,started:number){
    journal.diagnostic({boardId,operationId,stage,result:'failure',code:safeCode(error,'BATCH_VERIFICATION_FAILED'),durationMs:Date.now()-started});
}

export function batchRepairIdentity(verificationId:string):{id:string;batchId:string} {
    const match=/^([a-f0-9]{64})\.(verify-[a-f0-9]{64})$/.exec(verificationId);
    requireValue(match,'BATCH_VERIFICATION_REPAIR_UNAVAILABLE');
    return {id:match[1],batchId:match[2]};
}

export async function authorizeBatchRepair(journal:KanbanAutomationJournal,input:{id:string;batchId:string;boardId:string;taskBoardId:string;recordId:string;itemId:string;projectId:string;proposalId:string}):Promise<void> {
    await journal.updateMany([{key:key(input.boardId),change:value=>{
        requireValue((value as BoardIndex|undefined)?.autoRepair,'BATCH_VERIFICATION_REPAIR_DISABLED');return value;
    }},{key:entryKey(input.id),change:value=>{
        const row=value as BatchVerificationWork|undefined;
        requireValue(row&&row.batchId===input.batchId&&row.boardId===input.boardId&&row.taskBoardId===input.taskBoardId
            &&row.recordId===input.recordId&&row.itemId===input.itemId&&row.projectId===input.projectId&&row.finding,'BATCH_VERIFICATION_REPAIR_UNAVAILABLE');
        if(row.repairProposal===input.proposalId&&row.state==='repairing')return row;
        requireValue(row.state==='failed'&&totalRepairs(row)<batchRepairLimit
            &&(!row.repairProposal||row.repairProposal===input.proposalId),'BATCH_VERIFICATION_REPAIR_UNAVAILABLE');
        return {...row,repairProposal:input.proposalId};
    }}]);
}

export async function settleBatchRepair(journal:KanbanAutomationJournal,id:string,proposalId:string):Promise<void> {
    await journal.update<BatchVerificationWork>(entryKey(id),row=>{
        requireValue(row,'BATCH_VERIFICATION_REPAIR_UNAVAILABLE');
        if(row.repairProposal!==proposalId||row.state!=='failed'||!row.finding)return row;
        const repairAttempts=(row.repairAttempts??0)+1;
        return {...row,state:'repairing',repairAttempts,repairTotal:totalRepairs(row)+1,repairCounts:{...row.repairCounts,['finding:'+row.finding]:repairAttempts},updatedAt:Date.now()};
    });
}
