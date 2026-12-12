import {planningItems} from '../presets/kanban-planning-candidates';
import {continuePlanning} from './planning-continuation';
import {contextReferenceInstruction} from '../run/context-reference-instruction';
import {workContext} from './work-context';
import {transientOperationFailure} from '../run/operation-recovery';
import {inheritWorkReferences} from './task-projects';
import {formatPromptSections} from '@nestos/llm-context/prompt';
import {DEFAULT_KANBAN_WORK_TYPES,kanbanReference,type KanbanBoard,type KanbanItem,type KanbanService} from '@nestos/kanban/contracts';
import {validateDecisionSource,analyzeItem as coordinateAnalysis,type KanbanAutomationJournal,type KanbanAnalysisObservation} from '@nestos/kanban/integration';
import {t} from '@nestos/common';
import {type IndependentCallExecutionReader} from '@nestos/llm-session';
import type {IndependentCallService} from '@nestos/llm-session';
import type {IndependentCallInput} from '@nestos/llm-session/contracts';
import type {TargetRef} from '@nestos/llm-flow/contracts';
import {requireValue} from './validation';
import {developmentPrompts as defaults} from '../resources/catalog';
export interface AnalysisOptions extends Partial<Pick<import('./personal-automation').PersonalKanbanAutomationOptions,'originalSession'|'collaboration'|'sessionChannel'|'readAnalysisOutput'>> {
    commit?:<T>(write:()=>Promise<T>)=>Promise<T>;
    resolveTarget?():Promise<TargetRef|undefined>;
    decisionSource?:Pick<KanbanService,'record'>;
    readPlanningPrompt?(board:KanbanBoard):Promise<string>;
    onAnalysis?: import('./personal-automation').PersonalKanbanAutomationOptions['onAnalysis'];
    prepareAnalysis?: import('./personal-automation').PersonalKanbanAutomationOptions['prepareAnalysis'];
    journal: KanbanAutomationJournal; calls: IndependentCallService; execution:Pick<IndependentCallExecutionReader,'inspect'>;
    prepareSession(id: string): Promise<string>; active(): boolean;
    log(input: {operationId: string; stage: string; result: 'success' | 'failure'; code?: string; durationMs: number}): void;
}
/** Only NestOS request construction and execution observation live in this adapter. */
export function analyzeItem(options:AnalysisOptions,board:KanbanBoard,item:KanbanItem,target:TargetRef|undefined,service:KanbanService):Promise<void> {
    return coordinateAnalysis<TargetRef,IndependentCallInput>({commit:options.commit,resolveTarget:options.resolveTarget,selectContext:planningItems,journal:options.journal,active:options.active,log:options.log,retryable:transientOperationFailure,
        inheritReferences:refs=>inheritWorkReferences(refs).filter(ref=>ref.system!=='nestos-work-delivery'),
        onSettled:options.onAnalysis?async input=>options.onAnalysis!({...input,target:input.request.request.expectedTarget!}):undefined,
        port:{
            prepare:async ({id,board,item,target})=>{
                const prepared=await options.prepareAnalysis?.({id,board,item,target});
                return analysisInput(board,item,prepared?.target??target,id,prepared?.instruction??await options.readPlanningPrompt?.(board),prepared?.contextRef);
            },
            prepareExecution:async(id,input)=>{await options.prepareSession(id);await options.calls.prepareTaskCall(input,{maxDepth:4,timeoutMs:null});},
            submit:async input=>{await options.calls.submitPreparedTaskCall(input);},
            inspect:(id,input)=>inspectAnalysis(options,id,input,board,item,service),
        },
    },board,item,target,service);
}
function analysisInput(board:KanbanBoard,item:KanbanItem,target:TargetRef,id:string,instruction=defaults['planning.md'],contextRef?:unknown):IndependentCallInput {
    const items=contextRef===undefined?board.items.map(({id,title,responsibility,acceptance,planning,status})=>({id,title,responsibility,acceptance,planning,status})):undefined;
    return {title:`${t('kanban.automationAnalysis')} · ${kanbanReference(board,item)} · ${item.title}`,
        request:{expectedSessionId:id,expectedBranch:'main',expectedTarget:target,target:{kind:target.kind,id:target.id,version:target.version},
            source:{kind:'composer',text:contextRef!==undefined?contextReferenceInstruction(contextRef,instruction):formatPromptSections([{title:'Instructions',content:instruction},{title:'Snapshot',content:{item,items,workTypes:board.workTypes??DEFAULT_KANBAN_WORK_TYPES,defaultWorkType:board.defaultWorkType??'task'}}]),attachments:[],values:{}},
            submission:{id,source:{kind:'conversation',ownerId:id,id}}}};
}
async function inspectAnalysis(options:AnalysisOptions,id:string,input:IndependentCallInput,board:KanbanBoard,item:KanbanItem,service:KanbanService):Promise<KanbanAnalysisObservation> {
    const observed=await options.readAnalysisOutput?.(id);
    if(observed?.recoveryOrigin)return continuePlanning({options,service,board,item,id,input},observed);
    if(observed&&observed.state!=='running'&&observed.state!=='succeeded')return observed;
    if(observed?.state==='succeeded')await validateDecisionSource(options.decisionSource??service,(await workContext(options.journal,board,item)).decision);
    return inspectSubmission(options,input,observed);
}
async function inspectSubmission(options:AnalysisOptions,input:IndependentCallInput,observed?:KanbanAnalysisObservation):Promise<KanbanAnalysisObservation> {
    const pending={state:'running' as const};if(!options.active())return pending;
    const result=await options.execution.inspect(input);
    if(!options.active()||result.outcome==='running')return pending;
    if(result.outcome==='unknown')return {state:'unknown',code:result.code==='WORK_ADMISSION_UNKNOWN'?'AUTOMATION_ADMISSION_UNKNOWN':result.code};
    if(result.outcome!=='succeeded')return {state:result.outcome,code:result.code??'AUTOMATION_ANALYSIS_FAILED'};
    requireValue(options.readAnalysisOutput,'SESSION_CHANNEL_RESULT_UNAVAILABLE');
    return observed??{state:'blocked',code:'PLANNING_RESULT_MISSING',reason:'PLANNING_RESULT_MISSING',handler:'self'};
}
