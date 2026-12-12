import {permitsRecovery} from './automatic-source';
import {sha256HexSync} from '@nestos/common';
import {boardAllowsStart,type KanbanBoard,type KanbanItem,type KanbanProjectRecord,type KanbanService} from '@nestos/kanban/contracts';
import {coordinateOperation,currentAnalysis,safeCode,type KanbanOperationRecord,type KanbanAnalysisObservation} from '@nestos/kanban/integration';
import type {IndependentCallInput,SubmissionRequest} from '@nestos/llm-session/contracts';
import type {PlanningObservation,PlanningOrigin} from '../run/planning-channel';
import type {AnalysisOptions} from './analysis-adapter';
import type {DevelopmentWorkspaceRecord} from '../presets/kanban-development';
import {requireValue} from './validation';

interface Context {options:AnalysisOptions;service:KanbanService;board:KanbanBoard;item:KanbanItem;id:string;input:IndependentCallInput}
interface Continuation extends KanbanOperationRecord {request:SubmissionRequest;origin:PlanningOrigin}
interface Decision {recordId:string;sourceBoardId:string;runId:string;snapshot?:KanbanProjectRecord}

function recoverable(options:AnalysisOptions,observation:PlanningObservation) {
    if(observation.state!=='blocked'||observation.handler!=='self'||!options.active())return false;
    if(!options.collaboration||!options.originalSession||!options.sessionChannel)return false;
    return ['PLANNING_ERROR_REPORTED','PLANNING_RESULT_MISSING'].includes(observation.code??'');
}
/** One continuation per verified problem class. A completed turn is never a planning result. */
export async function continuePlanning(context:Context,observation:PlanningObservation):Promise<KanbanAnalysisObservation> {
    const {options,board,item,id}=context,origin=observation.recoveryOrigin;
    if(!origin||!recoverable(options,observation))return observation;
    const operationId='plan-resume-'+sha256HexSync(JSON.stringify([board.id,item.id,id,observation.code])).slice(0,48);
    const started=Date.now();
    try{
        const next=await resume(context,operationId,origin,started);
        if(next?.state==='running')return {state:'running'};
        if(next?.state==='unknown')return {state:'unknown',code:next.code??'AUTOMATION_ADMISSION_UNKNOWN'};
    }catch(error){
        options.journal.diagnostic({operationId,boardId:board.id,itemId:item.id,stage:'automation.planning.resume',result:'failure',
            code:safeCode(error,'PLANNING_RECOVERY_UNAVAILABLE'),durationMs:Date.now()-started});
    }
    return observation;
}
async function resume(context:Context,operationId:string,origin:PlanningOrigin,started:number) {
    const {options,board,item}=context,key='planning-continuation:'+operationId;
    const saved=await options.journal.get<Continuation>(key);
    if(saved?.phase==='settled')return;
    const record=saved??await prepare(context,operationId,key,origin);
    if(!record||!options.active())return;
    if(record.phase==='prepared'&&!await authorized(context,record.origin))return;
    const next=await advance(context,key,record);
    if(next.phase==='prepared')return;
    if(changed(saved,next))options.journal.diagnostic({operationId,boardId:board.id,itemId:item.id,stage:'automation.planning.resume',
        result:['running','succeeded'].includes(next.state)?'success':'failure',code:next.code,durationMs:Date.now()-started});
    return next;
}
function changed(saved:Continuation|undefined,next:Continuation) {
    return !saved||next.phase!==saved.phase||next.state!==saved.state||next.code!==saved.code;
}
async function prepare(context:Context,operationId:string,key:string,origin:PlanningOrigin) {
    const {options,id,board,item,input}=context;
    if(!canResume(board,item)||!await workspaceFor(context))return;
    const original=await options.originalSession!(input);
    requireValue(original.nativeSessionId===origin.sessionId,'CONTINUATION_SCOPE_MISMATCH');
    const request=original.request(operationId,'Continue the same planning scope '+id+'. Read planning-input and session-protocol.md via session_context. Resolve self-handled errors and publish the verified planning result. Preserve scope and permissions. Ask any required clarification.');
    requireValue(request.expectedSessionId===original.sessionId&&request.overrides?.harnessConversation?.mode==='resume','CONTINUATION_CONTEXT_AMBIGUOUS');
    return options.journal.update<Continuation>(key,old=>old??{id:operationId,boardId:board.id,itemId:item.id,action:'planning-resume',
        phase:'prepared',state:'running',fingerprint:operationId,createdAt:Date.now(),request,origin});
}
async function workspaceFor({options,id,item}:Context) {
    const workspace=await options.journal.get<DevelopmentWorkspaceRecord>('development-workspace:'+id);
    const source=(workspace?.context as {decision?:Decision}|undefined)?.decision;
    if(!workspace||workspace.channelId!==id||source?.snapshot?.completion!=='automatic')return;
    if(item.externalRefs?.some(ref=>ref.system==='nestos-decision-run'&&ref.id===source.runId))return {workspace,source};
}
async function authorized(context:Context,origin:PlanningOrigin) {
    const {options,service,id,board,item}=context;
    const scope=await workspaceFor(context);if(!scope)return false;
    const {workspace,source}=scope;
    const [analysis,cleaned,permitted,channel]=await Promise.all([currentAnalysis(options.journal,board.id,item.id),
        options.journal.get('worktree-cleanup:'+(workspace.worktreeId??id)),permitsRecovery(options.decisionSource??service,source),
        options.sessionChannel!(workspace.projectId,'current',{cwd:workspace.directory})]);
    if(cleaned||analysis?.id!==id||!permitted||!options.active())return false;
    return sameTurn(channel,id,origin);
}
function canResume(board:KanbanBoard,snapshot:KanbanItem):boolean {
    const item=board.items.find(row=>row.id===snapshot.id);
    if(!board.automation?.enabled||board.deletedAt||!item||item.revision!==snapshot.revision)return false;
    return eligibleItem(board,item);
}
function eligibleItem(board:KanbanBoard,item:KanbanItem) {
    if(item.deletedAt||item.restartPending)return false;
    if(item.control&&!(item.control.action==='resume'&&item.control.state==='resumed'))return false;
    return !item.blocked&&boardAllowsStart(board,item)&&['backlog','open'].includes(item.status);
}
function sameTurn(value:unknown,id:string,origin:PlanningOrigin):boolean {
    const channel=value as {scopeId?:string;execution?:Partial<PlanningOrigin>&{status?:string}};
    const execution=channel?.execution;
    return channel?.scopeId===id&&execution?.status==='completed'&&execution.sessionId===origin.sessionId
        &&execution.turnId===origin.turnId&&execution.operationId===origin.operationId;
}
async function advance({options,service,item}:Context,key:string,record:Continuation) {
    const submission=options.collaboration!.submission;
    const paused=Object.assign(new Error('Paused before submission'),{code:'AUTOMATION_PAUSED'});
    return coordinateOperation({service,journal:options.journal,key,record,observeOnly:!options.active(),canStart:board=>options.active()&&canResume(board,item),port:{
        start:async job=>{
            if(!options.active())throw paused;
            await submission.start(job.request);
        },
        inspect:async job=>{
            const result=await submission.inspect(job.request);
            requireValue(result.sessionId===job.request.expectedSessionId,'CONTINUATION_SCOPE_MISMATCH');
            return {state:result.outcome==='cancelled'?'failed':result.outcome,executionId:result.sessionId,code:result.code,
                ...(result.outcome==='succeeded'?{output:{turnCompleted:true}}:{})};
        },
        classify:error=>({code:safeCode(error,'PLANNING_RECOVERY_UNAVAILABLE'),disposition:error===paused?'retry-unstarted':'unknown'}),
    }});
}
