import {conversationSummaries} from './conversation-index';
import {cancellationView} from './decision-conversation-cancellation';
import {remoteSessionPath} from '@nestos/app-contracts';
import type {KanbanRecordConversation} from '@nestos/kanban/contracts';
import type {DecisionConversationOptions} from './decision-conversation-ports';

/** Recover known Session identities even when enqueueing failed before the public receipt was saved. */
export async function decisionConversationViews(options:DecisionConversationOptions,rows:KanbanRecordConversation[],prepared?:Awaited<ReturnType<typeof conversationSummaries>>):Promise<KanbanRecordConversation[]> {
    const values=prepared??await conversationSummaries(options.journal,rows.map(row=>row.id));
    const folders=new Map<string,ReturnType<DecisionConversationOptions['projects']['get']>>();
    return Promise.all(rows.map(async(row,index)=>{
        const {title,sessionId:native,binding,proposed,cancellation,reports,proposalAt,savedAt}=values[index];
        const sessionId=row.sessionId??native;
        const state=cancellation?await cancellationView(options,cancellation):undefined;
        const recovered=row.state==='blocked'&&!reports.pendingReports.length?{state:row.recordId?'confirmed' as const:proposed?'draft' as const:'clarifying' as const,code:undefined}:{};
        const lastActivityAt=Math.max(row.lastActivityAt??row.createdAt,savedAt??0,proposalAt??0,cancellation?.lastActivityAt??0);
        const view={...row,lastActivityAt,...(binding?.purpose==='coordination'?{purpose:'coordination' as const,recordId:binding.recordId}:{}),...recovered,...(reports.pendingReports.length&&!['cancelled','cancelling'].includes(row.state)?reports:{pendingReports:[]}),...state,...(title?{title}:{}),...(sessionId?{sessionId}:{})};
        if(!sessionId||!binding)return view;
        const started=Date.now();
        try {
            if(!folders.has(binding.projectId))folders.set(binding.projectId,options.projects.get(binding.projectId));
            const folder=await folders.get(binding.projectId)!;
            const source=binding.sourceSession;
            return {...view,...(source?{sourceResourceId:remoteSessionPath(folder.path,source.profileId,source.sessionId)}:{}),resources:view.resources??[{system:'nestos-remote-project',id:binding.projectId}],resourceId:remoteSessionPath(folder.path,binding.profileId,sessionId)};
        }catch(error){
            const raw=(error as {code?:string})?.code,code=raw&&/^[A-Z][A-Z0-9_]{0,79}$/.test(raw)?raw:'DECISION_SESSION_LINK_FAILED';
            options.log({operationId:row.id,boardId:row.boardId,stage:'decision.conversation.link',result:'failure',code,durationMs:Date.now()-started});
            return code==='ENOENT'?{...view,resources:view.resources??[{system:'nestos-remote-project',id:binding.projectId}],unavailable:{kind:'project' as const,code:'DECISION_CONVERSATION_PROJECT_MISSING',cleanupAllowed:!view.recordId}}:view;
        }
    }));
}
