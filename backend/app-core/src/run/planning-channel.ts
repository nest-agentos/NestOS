import {channelDigest} from './channel-protocol';
import {createModuleLogger} from '@nestos/common';
import {failure,type PromptJournal} from './prompt-bundle';
import type {ProjectRemoteMountService} from '../projects/remote-mounts';
import {safeCode,type KanbanAnalysisObservation} from '@nestos/kanban/integration';
interface Origin {sessionId:string;turnId:string;operationId?:string;revision?:number}
export interface PlanningOrigin {sessionId:string;turnId:string;operationId:string}
export interface PlanningObservation extends KanbanAnalysisObservation {recoveryOrigin?:PlanningOrigin}
interface Message {id:string;message:{type:string;content:string;replyTo?:string;payload?:{ready?:boolean;reason?:string;handler?:'self'|'parent'}};origin?:Origin|null}
interface State {seen:Record<string,string>;questions:Record<string,Origin>;errors?:Record<string,Origin>;resolved:string[];acknowledged?:string[];rejected?:Record<string,string>;blockingQuestions?:Record<string,string[]>;final?:{id:string;digest:string};resultFailure?:string}
interface Envelope {messages:Message[];execution?:Origin & {status?:string}}
type Remote=Pick<ProjectRemoteMountService,'sessionChannel'>;

interface Channel {remote:Remote;projectId:string;scopeId:string;journal:PromptJournal;key:string}
type Validate=(output:unknown)=>void;

/** Publication evidence is supplied by Cells, never by model-authored message fields. */
export async function readPlanningChannel(remote:Remote,projectId:string,scopeId:string,journal:PromptJournal,validate?:Validate):Promise<PlanningObservation|undefined> {
    const started=Date.now(),key='planning-conversation:'+scopeId;
    const channel:Channel={remote,projectId,scopeId,journal,key};
    const value=await remote.sessionChannel(projectId,'messages',{scopeId}) as Envelope;
    checkEnvelope(value);
    const saved=await journal.update<State>(key,old=>freezePublications(old??{seen:{},questions:{},resolved:[]},value));
    const state=await acknowledgeReports(channel,value,saved);
    const stopped=stoppedExecution(value,state);
    if(stopped)return stopped;
    const final=value.messages.filter(row=>row.message.type==='result'&&row.message.payload?.ready===true&&!state.rejected?.[row.id]);
    if(final.length>1)throw failure('CHANNEL_RESULT_INVALID');
    if(final.length)return acceptResult(channel,value,state,final[0],validate);
    const pending=clarification(value,state);
    if(!pending&&['running','submitting'].includes(value.execution?.status??''))return {state:'running'};
    if((pending&&pending.state!=='running')||value.execution?.status!=='completed')return pending;
    return missingResult(value,state,journal,key,projectId,scopeId,started);
}
function checkEnvelope(value:Envelope) {
    if(!Array.isArray(value?.messages)||value.messages.length>200||value.messages.some(row=>!row||typeof row.id!=='string'))
        throw failure('CHANNEL_MESSAGES_INVALID');
    if(new Set(value.messages.map(row=>row.id)).size!==value.messages.length)throw failure('CHANNEL_MESSAGES_INVALID');
}
function stoppedExecution(value:Envelope,state:State):PlanningObservation|undefined {
    if(state.final)return;
    if(['failed','interrupted','rejected'].includes(value.execution?.status??''))return {state:'failed',code:'PLANNING_EXECUTION_FAILED'};
    if(value.execution?.status==='cancelled')return {state:'cancelled',code:'PLANNING_EXECUTION_CANCELLED'};
}
async function acknowledgeReports(channel:Channel,value:Envelope,state:State) {
    for(const row of value.messages){
        if(state.acknowledged?.includes(row.id))continue;
        const ack=reportAck(channel.scopeId,row,state);
        if(ack)state=await sendAck(channel,row.id,ack);
    }
    return state;
}
function reportAck(scopeId:string,row:Message,state:State) {
    const id=row.id,pendingQuestionIds=state.blockingQuestions?.[id];
    if(state.questions[id]||state.errors?.[id])return {status:'waiting-input',scopeId,messageId:id};
    if(state.rejected?.[id])return {status:'rejected',code:state.rejected[id],...(pendingQuestionIds?{pendingQuestionIds}:{})};
    if(row.message.type==='resolved'&&state.resolved.includes(row.message.replyTo??''))return {status:'validated',scopeId,messageId:id};
}
async function sendAck({remote,projectId,scopeId,journal,key}:Channel,id:string,ack:Record<string,unknown>) {
    await remote.sessionChannel(projectId,'acknowledge',{scopeId,id,ack});
    return journal.update<State>(key,old=>({...old!,acknowledged:[...new Set([...old?.acknowledged??[],id])]}));
}
async function acceptResult(channel:Channel,value:Envelope,state:State,row:Message,validate?:Validate):Promise<PlanningObservation|undefined> {
    const {journal,key,scopeId}=channel;
    if(pendingIds(state).length)return clarification(value,state);
    if(!state.final&&!terminal(value,row))return value.execution?.status==='completed'?{state:'unknown',code:'PLANNING_RESULT_UNVERIFIED'}:{state:'running'};
    const output=row.message.payload;
    try{validate?.(output);}catch(error){
        const code=safeCode(error,'PLANNING_RESULT_INVALID');
        await journal.update<State>(key,old=>({...old!,rejected:{...old?.rejected,[row.id]:code}}));
        await sendAck(channel,row.id,{status:'rejected',code});
        return {state:'clarification',reason:code};
    }
    const digest=channelDigest(output);
    await journal.update<State>(key,old=>{
        if(old?.final&&(old.final.id!==row.id||old.final.digest!==digest))throw failure('CHANNEL_RESULT_CHANGED');
        return {...old!,final:{id:row.id,digest}};
    });
    if(!state.acknowledged?.includes(row.id))await sendAck(channel,row.id,{status:'validated',scopeId,messageId:row.id});
    return {state:'succeeded',output};
}
async function missingResult(value:Envelope,state:State,journal:PromptJournal,key:string,projectId:string,scopeId:string,started:number):Promise<PlanningObservation> {
    const execution=value.execution;
    if(!execution?.sessionId||!execution.turnId||!execution.operationId)return {state:'unknown',code:'PLANNING_EXECUTION_UNVERIFIED'};
    const identity=JSON.stringify([execution.sessionId,execution.turnId,execution.operationId]),code='PLANNING_RESULT_MISSING';
    if(state.resultFailure!==identity){
        await journal.update<State>(key,old=>({...old!,resultFailure:identity}));
        createModuleLogger('kanban').warn('planning.result.missing',{operation:'kanban.analysis',operationId:scopeId,projectId,
            stage:'channel.result',result:'failure',code,sessionId:execution.sessionId,turnId:execution.turnId,
            executionOperationId:execution.operationId,messageCount:value.messages.length,durationMs:Date.now()-started});
    }
    return {state:'blocked',code,reason:code,handler:'self',recoveryOrigin:{sessionId:execution.sessionId,turnId:execution.turnId,operationId:execution.operationId}};
}
function freezePublications(state:State,value:Envelope):State {
    const ids=new Set(value.messages.map(row=>row.id));
    if(Object.keys(state.seen).some(id=>!ids.has(id)))throw failure('CHANNEL_MESSAGE_MISSING');
    const next=structuredClone(state);
    for(const row of value.messages){
        freezeIdentity(next,row);
        const {type,payload}=row.message;
        if(type==='clarification'||type==='result'&&payload?.ready===false)freezeQuestion(next,row,value);
        if(type==='error')freezeError(next,row);
        if(type==='resolved'&&!next.rejected?.[row.id])resolveQuestion(next,row);
        if(type==='result')checkResult(next,row);
    }
    return next;
}
function freezeIdentity(state:State,row:Message) {
    if(!row.message||typeof row.message.content!=='string')throw failure('CHANNEL_MESSAGE_INVALID');
    const digest=channelDigest(row);
    if(state.seen[row.id]&&state.seen[row.id]!==digest)throw failure('CHANNEL_MESSAGE_CHANGED');
    state.seen[row.id]=digest;
    const {type,payload}=row.message;
    if(['error','clarification'].includes(type)&&payload?.handler!==undefined&&!['self','parent'].includes(payload.handler))
        throw failure('PLANNING_HANDLER_INVALID');
}
function freezeQuestion(state:State,row:Message,value:Envelope) {
    if(state.questions[row.id])return;
    const origin=row.origin??value.execution;
    if(!origin?.sessionId||!origin.turnId)throw failure('PLANNING_SOURCE_UNVERIFIED');
    state.questions[row.id]={...origin};
}
function freezeError(state:State,row:Message) {
    const origin=row.origin;
    if(!origin?.sessionId||!origin.turnId||!origin.operationId)throw failure('PLANNING_SOURCE_UNVERIFIED');
    state.errors??={};state.errors[row.id]??={...origin};
}
function matchesReply(issue:Origin|undefined,origin:Message['origin'],error:boolean) {
    if(!issue||!origin?.turnId||!origin.operationId||issue.sessionId!==origin.sessionId)return false;
    return error||issue.turnId!==origin.turnId;
}
function resolveQuestion(state:State,row:Message) {
    const issueId=row.message.replyTo??'',question=state.questions[issueId]??state.errors?.[issueId];
    if(!matchesReply(question,row.origin,!!state.errors?.[issueId])){
        state.rejected??={};state.rejected[row.id]='PLANNING_REPLY_UNVERIFIED';
        return;
    }
    if(!state.resolved.includes(issueId))state.resolved.push(issueId);
}
function checkResult(state:State,row:Message) {
    if(typeof row.message.payload?.ready!=='boolean')throw failure('AUTOMATION_ANALYSIS_INVALID');
    const pending=pendingIds(state);
    if(!row.message.payload.ready||!pending.length)return;
    state.rejected??={};
    state.rejected[row.id]=pending.some(id=>!!state.errors?.[id])?'PLANNING_ISSUES_UNRESOLVED':'PLANNING_CLARIFICATION_UNRESOLVED';
    state.blockingQuestions??={};state.blockingQuestions[row.id]=pending;
}
function selfRecovery(value:Envelope,pending:Message[]):PlanningOrigin|undefined {
    const origin=value.execution;
    if(origin?.status!=='completed'||!origin.sessionId||!origin.turnId||!origin.operationId)return;
    if(!pending.every(row=>row.message.type==='error'&&row.message.payload?.handler==='self'&&row.origin?.sessionId===origin.sessionId))return;
    return {sessionId:origin.sessionId,turnId:origin.turnId,operationId:origin.operationId};
}
function clarification(value:Envelope,state:State):PlanningObservation|undefined {
    const ids=new Set(pendingIds(state)),pending=value.messages.filter(row=>ids.has(row.id)),errors=pending.filter(row=>state.errors?.[row.id]);
    if(errors.length){
        const recoveryOrigin=selfRecovery(value,pending);
        const self=pending.every(row=>row.message.type==='error'&&row.message.payload?.handler==='self');
        if(self&&['running','submitting'].includes(value.execution?.status??''))return {state:'running'};
        return {state:'blocked',code:'PLANNING_ERROR_REPORTED',handler:self?'self':'parent',reason:errors.map(row=>row.message.content).join('\n\n').slice(0,8000),
            ...(recoveryOrigin?{recoveryOrigin}:{})};
    }
    return pending.length?{state:'clarification',handler:pending.every(row=>row.message.payload?.handler==='self')?'self':'parent',reason:pending.map(row=>row.message.payload?.reason??row.message.content).join('\n\n').slice(0,8000)}:state.resolved.length?{state:'running'}:undefined;
}
function pendingIds(state:State):string[]{return [...Object.keys(state.questions),...Object.keys(state.errors??{})].filter(id=>!state.resolved.includes(id));}
function terminal(value:Envelope,row:Message):boolean {
    const execution=value.execution,origin=row.origin;
    return !!origin?.operationId&&!!origin.turnId&&execution?.sessionId===origin.sessionId&&execution.turnId===origin.turnId
        &&execution.status==='completed'&&(!execution.operationId||origin.operationId===execution.operationId);
}
