import {permitsRecovery,replyDigest,type ReplyEvidence,type AutomaticSource} from './automatic-source';
import {formatPromptSections} from '@nestos/llm-context/prompt';
import type {KanbanClient} from '@nestos/kanban/contracts';
import type {PersonalKanbanAutomationOptions} from './personal-automation';
import {taskReplies as createReplies,type KanbanAutomationJournal,type FrozenReply as Reply} from '@nestos/kanban/integration';
import type {SubmissionRequest} from '@nestos/llm-session/contracts';

import {requireValue} from './validation';
interface ReplyBinding {sessionId:string;submission:SubmissionRequest;automatic?:ReplyEvidence}
export type FrozenReply=Reply<ReplyBinding>;
export function taskReplies(service:KanbanClient,journal:KanbanAutomationJournal,options:PersonalKanbanAutomationOptions) {
    return createReplies<ReplyBinding>(service,journal,{
        prepare:async({boardId,dispatch,request})=>{
            requireValue(options.enqueueTaskReply&&options.sessionChannel&&dispatch.executionSessionId,'WORKSPACE_REPLY_UNAVAILABLE');
            const workspace=await journal.get<{worktreeId?:string}>('development-workspace:'+dispatch.id);
            requireValue(workspace,'WORKSPACE_REPLY_UNAVAILABLE');
            const calls=await options.calls.list({sessionId:workspace.worktreeId??dispatch.id});
            const call=calls.find(row=>row.receipt.executionSessionId===dispatch.executionSessionId);requireValue(call,'CONTINUATION_SESSION_UNKNOWN');
            const original=await options.originalSession(call.input);requireValue(original.sessionId===dispatch.executionSessionId,'CONTINUATION_SCOPE_MISMATCH');
            const automatic=await journal.get<ReplyEvidence>('task-auto-reply:'+request.operationId);
            requireValue(!automatic||automatic.digest===replyDigest(boardId,request),'IDEMPOTENCY_CONFLICT');
            requireValue(!automatic||automatic.sessionId===original.nativeSessionId,'CONTINUATION_SCOPE_MISMATCH');
            const title=automatic?'Automatic recovery instruction':'User reply';
            const text=formatPromptSections([{title,content:request.content},{title:'Reply binding',content:{scopeId:request.attemptId,replyTo:request.replyTo,operationId:request.operationId}}]);
            return {sessionId:original.sessionId,submission:original.request(request.operationId,text),...(automatic?{automatic}:{})};
        },canDeliver:async reply=>canDeliver(service,journal,reply,options),deliver:async frozen=>{
            requireValue(frozen.submission&&options.enqueueTaskReply,'WORKSPACE_REPLY_BINDING_REQUIRED');
            await options.enqueueTaskReply(frozen.submission);
        }});
}

interface Workspace {context?:{decision?:AutomaticSource};worktreeId?:string;projectId:string;directory:string;channelId:string}
async function canDeliver(service:KanbanClient,journal:KanbanAutomationJournal,reply:FrozenReply,options:PersonalKanbanAutomationOptions) {
    const {boardId,request}=reply;
    if(!reply.automatic&&!/^self-(retry|progress)-[0-9a-f]{64}$/.test(request.operationId))return true;
    const [board,workspace]=await Promise.all([service.read(boardId),journal.get<Workspace>('development-workspace:'+request.attemptId)]);
    if(!workspace||!activeTask(board,reply))return false;
    if(await journal.get('worktree-cleanup:'+(workspace.worktreeId??request.attemptId)))return false;
    if(!await permitsRecovery(service,workspace.context?.decision))return false;
    if(!reply.automatic)return true;
    const value=await options.sessionChannel!(workspace.projectId,'current',{cwd:workspace.directory});
    return matchesTurn(value,workspace,reply.automatic);
}
function activeTask(board:import('@nestos/kanban/contracts').KanbanBoard,{request}:FrozenReply) {
    if(board.lifecycle||board.deletedAt||board.executionControl?.paused||board.automation?.enabled===false)return false;
    const item=board.items.find(row=>row.id===request.itemId);
    if(!item||item.restartPending||item.control&&item.control.state!=='resumed')return false;
    const pending=item.issues?.filter(row=>!row.resolvedBy&&row.attemptId===request.attemptId);
    return pending?.some(row=>row.id===request.replyTo)&&pending.every(row=>row.type==='error'&&row.handler==='self');
}
function matchesTurn(value:unknown,workspace:Workspace,evidence:ReplyEvidence) {
    const channel=value as {scopeId?:string;execution?:{sessionId?:string;status?:string;turnId?:string}};
    return channel?.scopeId===workspace.channelId&&channel.execution?.status==='completed'
        &&channel.execution.sessionId===evidence.sessionId&&channel.execution.turnId===evidence.turnId;
}
