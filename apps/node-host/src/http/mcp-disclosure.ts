import type {ResourceContext} from '@nestos/app-core';

// Explicit projection for clients without a time-limited content release.
const identifiers=new Set(['id','sessionId','collectionId','batchId','requestId','operationId','confirmationId','confirmationCode','connection',
    'messageId','taskId','groupId','sourceOperationId','source','kind','phase','status','state','action','code','mode','view']);
const counters=new Set(['createdAt','updatedAt','archivedAt','archiveExpiresAt','expiresAt','lastProgressAt','retryAfterMs',
    'limit','offset','nextOffset','count','total','groups','index','selected','size','bytes','completed','failed','unknown',
    'cancelled','pending','archived','matched','selectionComplete','interrupted','activeTasks','acknowledged','truncated',
    'hasMore','maxSelection','read','covered','running','complete','available','readOnly','untrusted','conflicts','version']);
const containers=new Set(['items','groups','accounts','sources','results','coverage','progress','added','changed','removed']);

function metadata(value:unknown):unknown {
    if(Array.isArray(value))return value.map(metadata);
    if(typeof value==='string'&&/^\/(sessions|swarms|mail|files|calendar|kanban)$/.test(value))return value;
    if(!value||typeof value!=='object')return null;
    const result:Record<string,unknown>={};
    for(const [key,item] of Object.entries(value)){
        if(containers.has(key)&&item&&typeof item==='object')result[key]=metadata(item);
        if(counters.has(key)&&(typeof item==='number'||typeof item==='boolean'))result[key]=item;
        if(identifiers.has(key)&&typeof item==='string'&&/^[\w.-]{1,160}$/.test(item))result[key]=item;
        if(key==='path'&&typeof item==='string'&&/^\/(?!files\/)[\w./-]*$/.test(item))result[key]=item;
        if(key==='workbench'&&typeof item==='string'&&item.startsWith('#/workbench/'))result[key]=item;
    }
    return result;
}

export function disclosed(context:ResourceContext,value:unknown) {
    return context.disclosure==='metadata' ? metadata(value) : value;
}
