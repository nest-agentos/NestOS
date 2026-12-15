import {deny, requireScope, type ResourceContext, type ResourceDelegation, type ResourceRead} from './contracts';
import {scopedState, trackAnalysis, type Input} from './state';

export function mailCommand(context:ResourceContext, id:string) {
    const {runtime,sessionId,signal:abortSignal}=context;
    const execution={...trackAnalysis(context),sessionId,abortSignal,taskId:id,effectId:id,sessionState:scopedState(context)};
    return async (name:string, args:Input, delegation?:ResourceDelegation) => {
        requireScope(context,'mail.list');
        const service=runtime.superadmin;
        if (!service) deny();
        return service.mailTool(name,args,execution,{verify:context.verify,delegation});
    };
}

export async function readMail(context:ResourceContext, id:string, read:ResourceRead, args:Input) {
    const {path,offset,limit,method}=read, run=mailCommand(context,id);
    if (path==='/mail' && method==='fs_list') return run('mail_accounts',{});
    if (path==='/mail' && method==='fs_stat') return {path,kind:'collection',maxSelection:50};
    if (path==='/mail' && method==='fs_query') {
        if (offset) deny('RESOURCE_PAGE_INVALID');
        const {operationId,path:_path,offset:_offset,...filters}=args;
        if (filters.view==='active') filters.view='inbox';
        return run('mail_search',{...filters,limit});
    }
    const target=/^\/mail\/collections\/(mc-[a-f0-9]{32})(?:\/(\d{1,3})\/body)?$/.exec(path);
    if (!target) deny();
    const [,collectionId,index]=target;
    if (index===undefined && method!=='fs_read') return run('collection_status',{collectionId,offset,limit:Math.min(limit,20)});
    if (index===undefined || method!=='fs_read') deny();
    requireScope(context,'mail.read');
    return run('collection_read',{collectionId,offset:Number(index),limit:1,mode:'full',...(args.cursor?{cursor:args.cursor}:{})});
}

export function mailAnalysis(context:ResourceContext,id:string,args:Input) {
    requireScope(context,'mail.read');
    const {collectionId,operationId,...rest}=args;
    return mailCommand(context,id)('session_batch',{input:{collectionId},...rest});
}
