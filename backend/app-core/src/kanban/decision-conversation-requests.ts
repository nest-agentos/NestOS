import {t} from '@nestos/common';
import {decisionHarnessReferences} from '../presets/kanban-harness-settings';
import {decisionModuleReference} from './decision-modules';
import {validateDecisionDependencies} from '@nestos/kanban/integration';
import {confirmRecordExecution,itemsWithinRoots,itemWithinRoots} from '@nestos/kanban/integration';
import {conversationIssuesKey,conversationIssueView,type ConversationIssueState} from '../run/conversation-issues';
import {decisionRequirement,readDecisionUserMessages,requireUserConfirmation} from './decision-conversation-confirmation';
import {cancelDecisionConversation,conversationCancellationState} from './decision-conversation-cancellation';
import {conversationPolicy} from './conversation-policy';
import {kanbanVerificationOptions,type KanbanBoard,type KanbanRecordInput,type KanbanCommand} from '@nestos/kanban/contracts';
import {renameConfirmedDecisionConversation} from './decision-conversation-transport';
import {journalCommand} from '@nestos/kanban/integration';
import {channelDigest,type ChannelRequest} from '../run/channel-protocol';
import type {DecisionConversationOptions,DecisionConversation} from './decision-conversation-ports';
import {validateRemoteReferences,REMOTE_PROJECT_REFERENCE,PRIMARY_PROJECT_REFERENCE} from './resource-catalog';
import {requireValue} from './validation';
import {decisionProjectScope} from './decision-project-scope';
import {kanbanReferences} from './work-log-policy';
interface Link {recordId:string;state:'draft'|'confirmed';proposalDigest:string}
interface Proposal {record:KanbanRecordInput;proposalDigest:string;lastActivityAt?:number;basisMessageId?:string;previousConfirmationId?:string}
const proposalKey=(id:string)=>'decision-conversation-proposal:'+id;
const linkKey=(id:string)=>'decision-conversation-record:'+id;

/** A channel is scoped to one board and one decision; model IDs cannot select another decision. */
export async function resolveDecisionRequest(options:DecisionConversationOptions,conversation:DecisionConversation,request:ChannelRequest):Promise<unknown> {
    const link=await options.journal.get<Link>(linkKey(conversation.id)),board=await options.service.read(conversation.boardId);
    requireValue(!board.lifecycle&&!board.deletedAt,'BOARD_STOPPING');
    if(request.method==='decision.read') {
        const record=link?await options.service.record(board.id,link.recordId):null,proposal=await options.journal.get<Proposal>(proposalKey(conversation.id));
        const selected=request.params.itemIds,policy=await conversationPolicy(options.fs);
        const publicProposal=proposal&&{record:proposal.record,proposalDigest:proposal.proposalDigest,lastActivityAt:proposal.lastActivityAt,
            ...decisionApprovalText(policy.confirmDecision,proposal.proposalDigest)};
        requireValue(selected===undefined||Array.isArray(selected)&&selected.length<=1&&selected.every(id=>typeof id==='string'),'INVALID_DETAIL_SELECTION');
        const page=record?.hadRecurrence?await options.client().recordExecutionPage?.(board.id,record.id,{limit:20}):undefined;
        const roots=record?[...record.itemIds,...page?.active.flatMap(run=>run.boardId===board.id&&run.rootItemId?[run.rootItemId]:[])??[],...page?.items.flatMap(run=>run.boardId===board.id&&run.rootItemId?[run.rootItemId]:[])??[]]:[];
        const tasks=record?itemsWithinRoots(board.items,roots,{includeDeleted:true}):[];
        return {capabilities:{discover:'kanban.discover',describe:'kanban.describe',invoke:'kanban.invoke'},conversationId:conversation.id,...await decisionConversationState(options,conversation.id,board.id),actions:{cancel:{method:'decision.cancel',params:{},confirmation:policy.cancelDecision}},projectIds:conversation.binding.projectIds,conversationProjectId:conversation.binding.projectId,board:{id:board.id,title:board.title},record,...(!link&&publicProposal?{proposal:publicProposal}:{}),total:tasks.length,
            tasks:(Array.isArray(selected)?tasks.filter(item=>selected.includes(item.id)):tasks.slice(0,50)).map(item=>({id:item.id,title:item.title.slice(0,160),status:item.status,revision:item.revision,projectIds:item.externalRefs?.filter(ref=>ref.system===REMOTE_PROJECT_REFERENCE).map(ref=>ref.id)??[],admittedAt:item.launch?.admittedAt,editing:item.launch?.editing,
                ...(Array.isArray(selected)&&selected.includes(item.id)?{responsibility:item.responsibility,acceptance:item.acceptance,planning:item.planning}:{})}))};
    }
    if(request.method==='decision.cancel')return cancelDecisionConversation(options,conversation,request,link);
    const state=await conversationCancellationState(options,conversation.id);
    requireValue(!state,state?.state==='cancelling'?'DECISION_CONVERSATION_CANCELLING':'DECISION_CONVERSATION_CANCELLED');
    const reports=conversationIssueView(await options.journal.get<ConversationIssueState>(conversationIssuesKey(conversation.id)));
    requireValue(!reports.pendingReports.length||request.method==='decision.cancel-edit','DECISION_SESSION_BLOCKED');
    if(request.method==='decision.propose')return propose(options,conversation,request);
    if(request.method==='decision.confirm')return confirm(options,conversation,request,board,link);
    requireValue(link,'DECISION_PROPOSAL_REQUIRED');
    if(request.method==='decision.begin-edit'||request.method==='decision.apply-edit'||request.method==='decision.cancel-edit')return reviseTasks(options,conversation,request,link);
    if(request.method==='decision.open-coordination')return openCoordination(options,conversation,request,link);
    throw Object.assign(new Error('Unsupported decision request'),{code:'DECISION_REQUEST_UNSUPPORTED'});
}
async function command(options:DecisionConversationOptions,conversation:DecisionConversation,request:ChannelRequest,value:KanbanCommand):Promise<void> {
    for(let attempt=0;attempt<3;attempt++){
        requireValue(options.active?.()!==false,'SERVICE_STOPPING');
        try{await journalCommand(options.journal,options.service,conversation.boardId,'decision-command:'+conversation.id+':'+request.id+':'+value.type,value);return;}
        catch(error){if((error as {code?:string}).code!=='REVISION_CONFLICT'||attempt===2)throw error;}
    }
}
async function propose(options:DecisionConversationOptions,conversation:DecisionConversation,request:ChannelRequest) {
    const value=request.params as {id:string;title:string;content:string;rationale:string;projectIds:string[];verificationMode?:string;dependsOn?:import('@nestos/kanban/contracts').KanbanDecisionDependency[]};
    requireValue(typeof value.id==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value.id)&&Array.isArray(value.projectIds)&&value.projectIds.length>0&&value.projectIds.length<=16,'DECISION_PROPOSAL_INVALID');
    requireValue(new Set(value.projectIds).size===value.projectIds.length,'DECISION_PROPOSAL_INVALID');
    const {confirmDecision}=await conversationPolicy(options.fs);
    const messages=conversation.binding.decisionProtocol?await readDecisionUserMessages(options,conversation):[];
    const basisMessageId=decisionRequirement(messages,confirmDecision)?.id, latestMessageId=messages.at(-1)?.id;
    requireValue(!conversation.binding.decisionProtocol||basisMessageId,'DECISION_REQUIREMENT_REQUIRED');
    const dependsOn=await validateDecisionDependencies(options.service,conversation.boardId,value.id,value.dependsOn);
    const scope=conversation.binding.projectIds;
    requireValue(!scope||scope.length===value.projectIds.length&&value.projectIds.every(id=>scope.includes(id)),'DECISION_PROJECT_SCOPE_MISMATCH');
    const externalRefs:import('@nestos/kanban/contracts').KanbanExternalReference[]=value.projectIds.map(id=>({system:REMOTE_PROJECT_REFERENCE,id}));await validateRemoteReferences(options.projects,{externalRefs});
    if(scope){decisionProjectScope(options.remote,conversation.binding.projectId,scope);externalRefs.push({system:PRIMARY_PROJECT_REFERENCE,id:conversation.binding.projectId});}
    const source=conversation.binding.sourceSession;
    if(source)externalRefs.push({system:'nestos-decision-source-session',id:source.sessionId,
        revision:JSON.stringify({projectId:source.projectId,profileId:source.profileId})});
    const modules=conversation.binding.modules??[];
    externalRefs.push(...modules.map(decisionModuleReference),...decisionHarnessReferences(conversation.harnesses,conversation.harnessModels));
    const selected=kanbanVerificationOptions(value.verificationMode===undefined?'build-cleanup':value.verificationMode),record:KanbanRecordInput={id:value.id,kind:'decision',...(dependsOn.length?{dependsOn}:{}),completion:'automatic',title:value.title,content:value.content,rationale:value.rationale,itemIds:[],externalRefs,discussionSessionId:conversation.resourceId,...selected,
        ...(conversation.manualStart?{manualStart:true}:{}),
        ...(conversation.recurrence?{recurrence:conversation.recurrence}:{}),
        sources:[{sessionId:conversation.resourceId!,messageId:request.id,revision:channelDigest(request),role:'assistant'}]};
    const previous=await options.journal.get<Link>(linkKey(conversation.id));requireValue(!previous,'DECISION_ALREADY_CONFIRMED');
    requireValue([value.title,value.content,value.rationale].every(text=>typeof text==='string'&&text.trim().length>0),'DECISION_PROPOSAL_INVALID');
    const proposal={record,proposalDigest:channelDigest(record)};
    await options.journal.update<Proposal>(proposalKey(conversation.id),old=>{requireValue(!old||old.record.id===value.id,'DECISION_ID_IMMUTABLE');return old?.proposalDigest===proposal.proposalDigest?old:{...proposal,basisMessageId,
        previousConfirmationId:latestMessageId!==basisMessageId?latestMessageId:undefined,lastActivityAt:Date.now()};});
    return {state:'draft',...proposal,...(modules.length?{modules}:{}),...decisionApprovalText(confirmDecision,proposal.proposalDigest)};
}
function decisionApprovalText(confirmation:string,proposalDigest:string) {
    return {confirmation,versionedConfirmation:confirmation+' '+proposalDigest};
}
async function confirm(options:DecisionConversationOptions,conversation:DecisionConversation,request:ChannelRequest,board:KanbanBoard,previous?:Link) {
    const proposal=await options.journal.get<Proposal>(proposalKey(conversation.id)),digest=previous?.proposalDigest??proposal?.proposalDigest;
    requireValue(digest,'DECISION_PROPOSAL_REQUIRED');requireValue(request.params.proposalDigest===digest,'DECISION_PROPOSAL_CHANGED');
    await requireUserConfirmation(options,conversation,request,(await conversationPolicy(options.fs)).confirmDecision,undefined,{
        proposalDigest:digest,basisMessageId:previous?undefined:proposal?.basisMessageId,previousConfirmationId:previous?undefined:proposal?.previousConfirmationId});
    let link=previous;
    if(!link){
        requireValue(proposal,'DECISION_PROPOSAL_REQUIRED');
        await validateDecisionDependencies(options.service,conversation.boardId,proposal.record.id,proposal.record.dependsOn);
        if(conversation.binding.projectIds)decisionProjectScope(options.remote,conversation.binding.projectId,conversation.binding.projectIds);
        await validateRemoteReferences(options.projects,{externalRefs:proposal.record.externalRefs});
        await command(options,conversation,request,{type:'append-record',record:proposal.record});
        link=await options.journal.update<Link>(linkKey(conversation.id),()=>({recordId:proposal.record.id,state:'draft',proposalDigest:digest}));
    }
    const client=options.client();
    const recordId=link.recordId;
    const run=await confirmRecordExecution(options.service,options.journal,{boardId:conversation.boardId,recordId,runKey:'decision-run-request:'+conversation.id,runOperationId:'decision-run-'+conversation.id,
        active:()=>options.active?.()!==false,commit:value=>command(options,conversation,request,value),
        confirmed:async()=>{
            await options.journal.update<Link>(linkKey(conversation.id),old=>({...old!,state:'confirmed'}));
            await renameConfirmedDecisionConversation(options,conversation,board,recordId);
        },run:frozen=>{requireValue(client.runRecord,'RECORD_EXECUTION_UNAVAILABLE');return client.runRecord(conversation.boardId,frozen);}});
    return {recordId,state:'confirmed',...(run?{execution:run}:{executionMode:proposal?.record.manualStart||conversation.manualStart?'manual':'recurring'})};
}
async function reviseTasks(options:DecisionConversationOptions,conversation:DecisionConversation,request:ChannelRequest,link:Link) {
    const record=await options.service.record(conversation.boardId,link.recordId),value=request.params as {editId:string;recordRevision:number;items:any[];title:string;content:string;rationale:string;changeSummary?:unknown};
    requireValue(record.status==='confirmed','DECISION_NOT_CONFIRMED');
    requireValue(typeof value.editId==='string'&&value.editId.startsWith(conversation.id+'-'),'EDIT_SCOPE_MISMATCH');
    const type=request.method==='decision.begin-edit'?'begin-record-edit':request.method==='decision.apply-edit'?'save-record-edit':'end-record-edit';
    const {editId,items,recordRevision,title,content,rationale}=value;
    const identity={recordId:link.recordId,editId,items};
    const editCommand:KanbanCommand=type==='save-record-edit'?{...identity,type,recordRevision,title,content,rationale,
        changeNote:await confirmedChangeNote(options,conversation,request,value.changeSummary)}:
        type==='begin-record-edit'?{...identity,type,recordRevision}:{...identity,type};
    await command(options,conversation,request,editCommand);
    const board=await options.service.read(conversation.boardId),ids=value.items.map(row=>typeof row==='string'?row:row.id);
    return {record:await options.service.record(board.id,link.recordId),blocked:type==='begin-record-edit',items:board.items.filter(row=>ids.includes(row.id)).map(row=>({id:row.id,revision:row.revision,title:row.title,editing:row.launch?.editing}))};
}
async function confirmedChangeNote(options:DecisionConversationOptions,conversation:DecisionConversation,request:ChannelRequest,summary:unknown) {
    requireValue(summary===undefined||typeof summary==='string'&&summary.trim().length>0&&summary.length<=1200,'INVALID_CHANGE_SUMMARY');
    const messageId=await requireUserConfirmation(options,conversation,request,(await conversationPolicy(options.fs)).confirmAdjustment);
    return {summary:typeof summary==='string'?summary.trim():t('kanban.requirementChangeConfirmed'),
        ...(conversation.resourceId?{source:{sessionId:conversation.resourceId,messageId}}:{})};
}
async function openCoordination(options:DecisionConversationOptions,conversation:DecisionConversation,request:ChannelRequest,link:Link) {
    const value=request.params as {itemId:string},board=await options.service.read(conversation.boardId),record=await options.service.record(board.id,link.recordId);
    const coordination=options.client().openRecordCoordination;
    if(coordination){
        const runId=decisionRunId(board.items,value.itemId);
        const indexed=runId?await options.journal.run<import('@nestos/kanban/contracts').KanbanRecordExecution>(board.id,runId):undefined;
        const runs=runId?(indexed&&indexed.recordId===record.id?[indexed]:[]):value.itemId?await options.client().recordExecutions?.(board.id,record.id)??[]:[];
        const run=runs.find(row=>row.boardId===board.id&&row.rootItemId&&itemWithinRoots(board.items,value.itemId,[row.rootItemId]));
        if(value.itemId)requireValue(run||itemWithinRoots(board.items,value.itemId,record.itemIds),'ITEM_NOT_IN_DECISION');
        return coordination(board.id,{recordId:record.id,operationId:'decision-coordinate-'+request.id,...(run?{runId:run.id}:{})});
    }
    requireValue(itemWithinRoots(board.items,value.itemId,record.itemIds),'ITEM_NOT_IN_DECISION');
    const item=board.items.find(row=>row.id===value.itemId),group=item?.planning?.execution==='children'?item:board.items.find(row=>row.id===item?.planning?.parentId);
    requireValue(group?.planning?.execution==='children','REPAIR_GROUP_REQUIRED');
    const client=options.client();requireValue(client.fixTask,'FIX_UNAVAILABLE');
    const fix=await client.fixTask(board.id,{itemId:group.id,operationId:'decision-coordinate-'+request.id});
    return {groupItemId:group.id,state:'clarifying',sessionId:fix.sessionId,resourceId:await options.executionResource?.(fix.sessionId,'main',board)??fix.sessionId};
}
function decisionRunId(items:import('@nestos/kanban/contracts').KanbanItem[],itemId:string):string|undefined {
    const seen=new Set<string>();let current=items.find(item=>item.id===itemId);
    while(current&&!seen.has(current.id)){
        seen.add(current.id);const id=current.externalRefs?.find(ref=>ref.system===kanbanReferences.decision)?.id;if(id)return id;
        current=items.find(item=>item.id===current?.planning?.parentId);
    }return;
}

export async function decisionConversationState(options:DecisionConversationOptions,id:string,boardId?:string) {
    const cancellation=await conversationCancellationState(options,id);if(cancellation)return cancellation;
    const link=await options.journal.get<Link>(linkKey(id));
    if(link&&boardId){const record=await options.service.record(boardId,link.recordId);if(record.status==='cancelled'||record.status==='cancelling')return {recordId:link.recordId,state:record.status};}
    const reports=conversationIssueView(await options.journal.get<ConversationIssueState>(conversationIssuesKey(id)));
    return {...(link??{state:await options.journal.get<Proposal>(proposalKey(id))?'draft' as const:'clarifying' as const}),...reports};
}
