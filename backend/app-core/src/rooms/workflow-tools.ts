import {compileToolInput} from '@nestos/tools/contracts';
import type {AgentBoardDraft, BoardQuery, ControlPlaneSignal, NodeInvocation, RunnableNode} from '@nestos/app-contracts/services';
import type {ToolCall, ToolDefinition} from '@nestos/llm-context';
import {queryBlackboard} from './context-compiler';
import {fail} from './rules';
import type {WorkflowRepository} from './workflow-repository';

const id = {type:'string',minLength:1,maxLength:128};
const ids = {type:'array',items:id,maxItems:128};
const kinds = ['decision','claim','evidence','dead_end','open_question'];
function object(properties:Record<string,unknown>,required=Object.keys(properties)) {
    return {type:'object',properties,required,additionalProperties:false};
}
const line={type:'integer',minimum:1};
const digest={type:'string',pattern:'^[0-9a-f]{64}$'};
const ranges={type:'array',maxItems:128,items:object({entryId:id,blobSha:digest,startLine:line,endLine:line})};
const draft=object({entryId:id,kind:{enum:kinds},title:{type:'string',minLength:1,maxLength:512},
    body:{type:'string',maxLength:32768},citations:ids,scatterItems:{type:'array',maxItems:128,items:object({scopeTag:id,task:{type:'string',minLength:1,maxLength:4096}})},
    assertion:object({subject:id,value:{type:'string',minLength:1,maxLength:2048}}),citationLines:ranges,supersedes:ids},['entryId','kind','title','body','citations']);
const commit=object({entries:{type:'array',items:draft,minItems:1,maxItems:128}});
const signal={oneOf:[
    object({signal:{const:'PROPOSE_SUBPLAN'},blackboardCommitId:id,subPlanDraft:object({title:id,nodes:{type:'array',minItems:1,items:{type:'object',additionalProperties:true}},policy:{type:'object',additionalProperties:true}})}),
    object({signal:{const:'PASS'},blackboardCommitId:id}),
    object({signal:{const:'REVISE'},blackboardCommitId:id,targetNodeId:id,revisionFocusIds:ids},['signal','blackboardCommitId','targetNodeId']),
    object({signal:{const:'BLOCKED'},blackboardCommitId:id,blockerReasonCode:{type:'string',pattern:'^[A-Z][A-Z_0-9]{0,63}$'}}),
]};
const read=object({entryIds:ids});
const search=object({query:{type:'string',maxLength:512},filters:object({kind:{enum:[...kinds,'human_override']},
    scopeTag:id,status:{enum:['active','disputed','superseded','invalidated']}},[])});
const lines=object({blobSha:{type:'string',pattern:'^[0-9a-f]{64}$'},startLine:line,endLine:line});
const clarification=object({targetNodeId:id,question:{type:'string',minLength:1,maxLength:2048},budgetCap:{type:'integer',minimum:1}});
export function parseClarification(call:ToolCall) {
    return checked<{targetNodeId:string;question:string;budgetCap:number}>(clarification,JSON.parse(call.function?.arguments ?? '{}'));
}
const definitions={request_clarification:clarification,read_entries:read,search_blackboard:search,fetch_blob_lines:lines,
    commit_blackboard_snapshot:commit,submit_control_signal:signal};
const toolDescriptions:Record<keyof typeof definitions,string>={
    read_entries:'Verify visible entry IDs before citing their evidence.',
    search_blackboard:'Find visible entries by query and filters.',
    fetch_blob_lines:'Read original lines from a visible source blob.',
    commit_blackboard_snapshot:'Publish entries in one call. Cite only existing IDs from the input board. For citationLines use the cited source entry ID and its own blob SHA.',
    submit_control_signal:'Submit one control signal using the returned snapshot ID.',
    request_clarification:'Request a budgeted read-only answer from an upstream node in a separate call.',
};
const validators=new WeakMap<object,ReturnType<typeof compileToolInput>>();

export function workflowTools(hasSnapshot: boolean): ToolDefinition[] {
    return (Object.keys(definitions) as (keyof typeof definitions)[]).filter(name => name !== (hasSnapshot ? 'commit_blackboard_snapshot' : 'submit_control_signal'))
        .map(name => ({type:'function',function:{name,description:toolDescriptions[name],parameters:definitions[name]}}));
}

export interface WorkflowTurn {
    db: WorkflowRepository; row: NodeInvocation; node: RunnableNode; author: string; transcriptSha: string;provider:string;
}

/** Tool authority, identity, transcript and operation ID come from the owning host turn. */
export function invokeWorkflowTool(turn: WorkflowTurn, op: string, call: ToolCall) {
    if (call.type!=='function' || !call.function) return fail('INVALID_WORKFLOW_TOOL');
    let args: unknown;
    try {args=JSON.parse(call.function.arguments);} catch {return fail('INVALID_WORKFLOW_TOOL');}
    const {db,row,author,transcriptSha} = turn;
    const {runId,branchId,nodeId,invocationId,attemptSeq}=row;
    const sender={runId,branchId,nodeId,invocationId,attemptSeq,phaseId:row.phaseId};
    switch (call.function.name) {
        case 'read_entries': return db.verifyEntries(row.invocationId, checked<{entryIds:string[]}>(read,args).entryIds);
        case 'search_blackboard': return queryBlackboard(db.board.read(row.invocationId),{kind:'search_blackboard',...checked<Omit<Extract<BoardQuery,{kind:'search_blackboard'}>,'kind'>>(search,args)});
        case 'fetch_blob_lines': {
            const {blobSha,startLine,endLine}=checked<Extract<BoardQuery,{kind:'fetch_blob_lines'}>>(lines,args);
            return db.readLines(row.invocationId,blobSha,startLine,endLine);
        }
        case 'commit_blackboard_snapshot': return db.publishDrafts(op,sender,author,checked<{entries:AgentBoardDraft[]}>(commit,args).entries,[transcriptSha]);
        case 'submit_control_signal': return db.submitControlSignal(op,sender,checked<ControlPlaneSignal>(signal,args));
        default: return fail('INVALID_WORKFLOW_TOOL');
    }
}

function checked<T>(schema: Record<string,unknown>, value: unknown): T {
    let validator=validators.get(schema);
    if (!validator) {validator=compileToolInput(schema);validators.set(schema,validator);}
    const result=validator.safeParse(value);
    return result.success ? result.data as T : fail('INVALID_WORKFLOW_TOOL');
}
