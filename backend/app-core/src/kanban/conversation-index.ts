import type {SavedRecordConversation} from '@nestos/kanban/integration';
import type {ISeqFileTransaction} from '@nestos/vfs-core';
import {conversationIssuesKey,conversationIssueView,type ConversationIssueState} from '../run/conversation-issues';
import {decisionCancellationKey,type DecisionCancellation} from './decision-conversation-cancellation';
import type {DecisionConversationBinding,DecisionConversationOptions} from './decision-conversation-ports';

const record='record-conversation:';
const inputs=['decision-conversation-proposal:','decision-native:',record,decisionCancellationKey(''),conversationIssuesKey('')];
export const conversationIndexKey=(id:string)=>'conversation-index/1/'+id;
const keys=(id:string)=>inputs.map(prefix=>prefix+id);
type Reader=DecisionConversationOptions['journal'];
type Tx=ISeqFileTransaction;

function navigation(saved?:SavedRecordConversation){
    if(!saved)return;
    const {binding,initialContext,harnessRecovery,submitted,...view}=saved;
    return {...view,binding:!!binding};
}

// Only list fields are materialized. Project access and cancellation settlement are resolved on each read.
function summary(values:unknown[]){
    const proposal=values[0] as {record?:{title?:string};lastActivityAt?:number}|undefined;
    const native=values[1] as {sessionId?:string}|undefined;
    const saved=values[2] as (SavedRecordConversation&{binding?:DecisionConversationBinding})|undefined;
    const binding=saved?.binding,source=binding?.sourceSession;
    return {navigation:navigation(saved),proposed:!!proposal,title:proposal?.record?.title,sessionId:native?.sessionId,
        proposalAt:proposal?.lastActivityAt,savedAt:saved?.lastActivityAt,cancellation:values[3] as DecisionCancellation|undefined,
        reports:conversationIssueView(values[4] as ConversationIssueState|undefined),
        binding:binding&&{purpose:binding.purpose,recordId:binding.recordId,projectId:binding.projectId,profileId:binding.profileId,
            sourceSession:source&&{sessionId:source.sessionId,profileId:source.profileId}}};
}

export async function conversationSummaries(journal:Reader,ids:string[]){
    const rows=await journal.getMany<ReturnType<typeof summary>>(ids.map(conversationIndexKey));
    const missing=ids.flatMap((id,i)=>rows[i]?.navigation?[]:[{id,i}]);
    if(missing.length){
        const raw=await journal.getMany<unknown>(missing.flatMap(({id})=>keys(id)));
        missing.forEach(({i},j)=>rows[i]=summary(raw.slice(j*inputs.length,(j+1)*inputs.length)));
    }
    return ids.map((_,i)=>rows[i]!);
}

async function refresh(tx:Tx,path:string,ids:string[]){
    for(let offset=0;offset<ids.length;offset+=40){
        const batch=ids.slice(offset,offset+40);
        const rows=await tx.getEntries(path,batch.flatMap(keys));
        for(const id of batch){
            if(!rows[record+id])continue;
            const values=keys(id).map(k=>rows[k]?JSON.parse(rows[k]):undefined);
            await tx.setEntry(path,conversationIndexKey(id),JSON.stringify(summary(values)));
        }
    }
}

export async function rebuildConversations(tx:Tx,path:string){
    const ids:string[]=[];
    await tx.walkEntries(path,row=>{ids.push(row.key.slice(record.length));return true;},{keyPrefix:record});
    await refresh(tx,path,ids);
}

export async function publishConversations(tx:Tx,path:string,changes:ReadonlyMap<string,unknown>){
    const ids=new Set<string>();
    for(const key of changes.keys()){
        const prefix=inputs.find(p=>key.startsWith(p));
        if(prefix)ids.add(key.slice(prefix.length));
    }
    await refresh(tx,path,[...ids]);
}
