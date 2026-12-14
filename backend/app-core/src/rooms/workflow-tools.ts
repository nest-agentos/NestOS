import {compileToolInput} from '@nestos/tools/contracts';
import type {AgentBoardDraft, BoardQuery, ControlPlaneSignal, NodeInvocation, RunnableNode} from '@nestos/app-contracts/services';
import type {ToolCall, ToolDefinition} from '@nestos/llm-context';
import {queryBlackboard} from '@nestos/llm-swarm';
import {coordinatorTools,listProposals,proposeWorkflow} from './workflow-coordinator';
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
    slotId:id,outcome:{enum:['satisfied','insufficient_evidence','disputed','not_applicable','blocked']},
    assertion:object({subject:id,value:{type:'string',minLength:1,maxLength:2048},unit:id,period:id,method:id},['subject','value']),citationLines:ranges,supersedes:ids},['entryId','kind','title','body','citations']);
const commit=object({entries:{type:'array',items:draft,minItems:1,maxItems:128}});
const signal={oneOf:[
    object({signal:{const:'PROPOSE_SUBPLAN'},blackboardCommitId:id,subPlanDraft:object({title:id,nodes:{type:'array',minItems:1,items:{type:'object',additionalProperties:true}},policy:{type:'object',additionalProperties:true}})}),
    object({signal:{const:'PASS'},blackboardCommitId:id}),
    object({signal:{const:'REVISE'},blackboardCommitId:id,targetNodeId:id,revisionFocusIds:ids},['signal','blackboardCommitId','targetNodeId']),
    object({signal:{const:'BLOCKED'},blackboardCommitId:id,blockerReasonCode:{type:'string',pattern:'^[A-Z][A-Z_0-9]{0,63}$'}}),
] as const};
const read=object({entryIds:ids});
const search=object({query:{type:'string',maxLength:512},filters:object({kind:{enum:[...kinds,'human_override']},
    scopeTag:id,status:{enum:['active','disputed','superseded','invalidated']}},[])});
const lines=object({blobSha:{type:'string',pattern:'^[0-9a-f]{64}$'},startLine:line,endLine:line});
export interface ClarificationSource {entryId:string;startLine:number;endLine:number}
interface Clarification {targetNodeId:string;question:string;budgetCap:number;source?:ClarificationSource}
const clarification=object({targetNodeId:id,question:{type:'string',minLength:1,maxLength:2048},budgetCap:{type:'integer',minimum:1},
    source:object({entryId:id,startLine:line,endLine:line})},['targetNodeId','question','budgetCap']);
export function parseClarification(call:ToolCall) {
    let value:unknown;
    try {value=JSON.parse(call.function?.arguments ?? '{}');} catch {return fail('INVALID_WORKFLOW_TOOL');}
    const request=checked<Clarification>(clarification,value);
    if (request.source) validateWindow(request.source.startLine,request.source.endLine);
    return request;
}

function validateWindow(start:number,end:number) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<1 || end<start || end-start>=200) fail('BLOB_LINE_RANGE');
}
const fileRead=object({path:id,startLine:line,endLine:line});
const logSearch=object({query:{type:'string',minLength:1,maxLength:128},path:id,startLine:line,endLine:line},['query']);
const planning=object({playbookId:id,reason:{type:'string',minLength:1},
    stages:{type:'array',minItems:1,items:object({nodeId:id,dependsOn:ids})}},['playbookId','reason']);
export const participantReadTools=new Set(['read_repo_file','search_logs','read_entries','search_blackboard','fetch_blob_lines']);
const restricted=new Set<string>([...coordinatorTools,'read_repo_file','search_logs']);
const definitions={list_swarms:object({}),list_playbooks:object({}),propose_chain_plan:planning,read_repo_file:fileRead,search_logs:logSearch,request_clarification:clarification,read_entries:read,search_blackboard:search,fetch_blob_lines:lines,
    commit_blackboard_snapshot:commit,submit_control_signal:signal};
const toolDescriptions:Record<keyof typeof definitions,string>={
    list_swarms:'List the roles available in this confirmed proposal catalog.',
    list_playbooks:'List graph templates for the current assignment.',
    propose_chain_plan:'Propose a listed playbook with playbookId and reason. Optionally supply stages [{nodeId,dependsOn}] to compose a graph from that catalog. A human reviews the resolved graph.',
    read_repo_file:'Read numbered lines of a pinned repository fixture by its displayed path. Returns verified entry ID and source hash.',
    search_logs:'Search a pinned .log file. Supply path to disambiguate and optional startLine/endLine (1-based, up to 200 lines). Returns matching lines and its verified source ID.',
    read_entries:'Verify visible entry IDs before citing their evidence.',
    search_blackboard:'Find visible entries by query and filters.',
    fetch_blob_lines:'Read original lines from a visible source blob.',
    commit_blackboard_snapshot:'Publish entries in one call. Claims require previously read upstream evidence. Other entries may also cite grounded evidence in this same commit. For citationLines use the cited source entry ID and its own blob SHA.',
    submit_control_signal:'Submit one control signal using the returned snapshot ID.',
    request_clarification:'Request a budgeted read-only answer from an upstream node. Optionally restrict to a pinned original using source {entryId, startLine, endLine} (1-based inclusive, at most 200 lines).',
};
const validators=new WeakMap<object,ReturnType<typeof compileToolInput>>();

export function validateWorkflowTools(names?:readonly string[]) {
    if (names===undefined) return;
    if (!Array.isArray(names) || new Set(names).size!==names.length || names.some(name=>!Object.hasOwn(definitions,name))
        || !coordinatorTools.every(t=>names.includes(t)) && !['commit_blackboard_snapshot','submit_control_signal'].every(name=>names.includes(name))) fail('INVALID_WORKFLOW_TOOL_POLICY');
}

export function workflowToolAllowed(node:RunnableNode,name:string) {
    return node.executor.nodeKind==='swarm_room' && (node.executor.allowedTools?.includes(name) ?? !restricted.has(name));
}

export function workflowTools(hasSnapshot: boolean,allowed?:readonly string[]): ToolDefinition[] {
    return (Object.keys(definitions) as (keyof typeof definitions)[]).filter(name => hasSnapshot ? name==='submit_control_signal' : name!=='submit_control_signal')
        .filter(name=>allowed?allowed.includes(name):!restricted.has(name))
        .map(name => ({type:'function',function:{name,description:toolDescriptions[name],parameters:definitions[name]}}));
}

export function workflowControlTools(node:RunnableNode,maxDepth:number):ToolDefinition[] {
    if (node.executor.nodeKind!=='swarm_room') return [];
    const [proposal,pass,revise,blocked]=signal.oneOf;
    const alternatives=[pass,blocked];
    if (node.onSignal.length) alternatives.push(revise);
    if ((node.nestingDepth ?? 0)<maxDepth) alternatives.push(proposal);
    return workflowTools(true,node.executor.allowedTools).map(tool=>({...tool,
        function:{...tool.function!,parameters:{oneOf:alternatives}}}));
}

export interface WorkflowTurn {
    db: WorkflowRepository; row: NodeInvocation; node: RunnableNode; author: string;provider:string;maxOutput?:number;contextWindow?:number;
}

/** Tool authority, identity and operation ID come from the owning host turn. */
export function invokeWorkflowTool(turn: WorkflowTurn, op: string, call: ToolCall) {
    if (call.type!=='function' || !call.function?.name) return fail('INVALID_WORKFLOW_TOOL');
    if (!workflowToolAllowed(turn.node,call.function.name)) return fail('WORKFLOW_TOOL_NOT_ALLOWED');
    let args: unknown;
    try {args=JSON.parse(call.function.arguments);} catch {return fail('INVALID_WORKFLOW_TOOL');}
    const {db,row,author} = turn;
    const {runId,branchId,nodeId,invocationId,attemptSeq}=row;
    const sender={runId,branchId,nodeId,invocationId,attemptSeq,phaseId:row.phaseId};
    switch (call.function.name) {
        case 'list_swarms':
        case 'list_playbooks':
        case 'propose_chain_plan': return coordinatorTool(turn,op,call.function.name,args);
        case 'commit_blackboard_snapshot': return db.publishDrafts(op,sender,author,checked<{entries:AgentBoardDraft[]}>(commit,args).entries,[]);
        case 'submit_control_signal': return db.submitControlSignal(op,sender,checked<ControlPlaneSignal>(signal,args));
        default: return readTool(turn,call.function.name,args);
    }
}

function coordinatorTool(turn:WorkflowTurn,op:string,name:typeof coordinatorTools[number],args:unknown) {
    const {executor}=turn.node;
    if (executor.nodeKind!=='swarm_room' || !executor.proposalOptions) return fail('WORKFLOW_TOOL_NOT_ALLOWED');
    if (name==='propose_chain_plan') {
        const {playbookId,reason,stages}=checked<{playbookId:string;reason:string;stages?:{nodeId:string;dependsOn:string[]}[]}>(planning,args);
        return proposeWorkflow(turn,op,executor.proposalOptions,playbookId,reason,stages);
    }
    checked(definitions[name],args);
    return listProposals(executor.proposalOptions,name==='list_swarms');
}

function readTool(turn:WorkflowTurn,name:string,args:unknown) {
    const {db,row}=turn;
    switch (name) {
        case 'read_repo_file': {
            const {path,startLine,endLine}=checked<{path:string;startLine:number;endLine:number}>(fileRead,args);
            return pinnedFile(turn,path,startLine,endLine);
        }
        case 'search_logs': return searchLogs(turn,args);
        case 'read_entries': return db.verifyEntries(row.invocationId, checked<{entryIds:string[]}>(read,args).entryIds);
        case 'search_blackboard': return queryBlackboard(db.board.read(row.invocationId),{kind:'search_blackboard',...checked<Omit<Extract<BoardQuery,{kind:'search_blackboard'}>,'kind'>>(search,args)});
        case 'fetch_blob_lines': {
            const {blobSha,startLine,endLine}=checked<Extract<BoardQuery,{kind:'fetch_blob_lines'}>>(lines,args);
            return db.readLines(row.invocationId,blobSha,startLine,endLine);
        }
        default: return fail('INVALID_WORKFLOW_TOOL');
    }
}

function searchLogs(turn:WorkflowTurn,args:unknown) {
    const {query,path,startLine=1,endLine=startLine+99}=checked<{query:string;path?:string;startLine?:number;endLine?:number}>(logSearch,args);
    validateWindow(startLine,endLine);
    const logs=sourceEntries(turn).filter(e=>e.title.endsWith('.log') && (!path || e.title===path));
    if (logs.length!==1) return {paths:logs.map(e=>e.title),error:logs.length?'SELECT_LOG_SOURCE':'WORKFLOW_SOURCE_NOT_FOUND'};
    const file=pinnedFile(turn,logs[0]!.title,startLine,endLine);
    return {...file,lines:file.lines.map((text,index)=>({line:file.startLine+index,text})).filter(line=>line.text.includes(query))};
}

function sourceEntries({db,row}:WorkflowTurn) {
    return db.board.read(row.invocationId).map(r=>r.entry).filter(e=>e.provenance.nodeId==='$input'
        && e.kind==='evidence' && e.status==='active' && e.provenance.sourceBlobShas?.length);
}
function pinnedFile(turn:WorkflowTurn,path:string,start:number,end:number) {
    const {db,row}=turn;
    const files=sourceEntries(turn).filter(e=>e.title===path);
    if(files.length!==1) return fail('WORKFLOW_SOURCE_NOT_FOUND');
    const entry=files[0];
    const sha=entry?.provenance.sourceBlobShas?.[0];
    if (!entry || !sha) return fail('WORKFLOW_SOURCE_NOT_FOUND');
    const file=db.readLines(row.invocationId,sha,start,Math.min(end,start+199),true);
    db.verifyEntries(row.invocationId,[entry.entryId]);
    return {entryId:entry.entryId,blobSha:sha,...file};
}

function checked<T>(schema: Record<string,unknown>, value: unknown): T {
    let validator=validators.get(schema);
    if (!validator) {validator=compileToolInput(schema);validators.set(schema,validator);}
    const result=validator.safeParse(value);
    if (result.success) return result.data as T;
    const issues=result.error.issues.slice(0,6).map(i=>({field:i.path.map(String).join('.'),rule:i.code}));
    throw Object.assign(new Error('INVALID_WORKFLOW_TOOL'),{code:'INVALID_WORKFLOW_TOOL',issues});
}
