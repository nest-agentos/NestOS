import {workbenchHash} from '@nestos/app-contracts/routing';
import {SUPERADMIN_PROJECT_ID} from '@nestos/app-contracts/superadmin';
import {archiveTarget} from '../superadmin/resource-archive';
import {archivePath} from './catalog';
import {deny,requireScope,type ResourceContext,type ResourceDelegation} from './contracts';
import {immutableState, type Input} from './state';
import {mailCommand} from './mail';

function delegation(context:ResourceContext,operationId:string,scope:ResourceDelegation['scope']):ResourceDelegation {
    requireScope(context,scope);
    const {clientId,grantId,branch}=context;
    return {clientId,grantId,branch,operationId,scope};
}

async function prepare(context:ResourceContext,op:string,name:string,args:Input) {
    if (name==='fs_delete') {
        const scope=args.action==='gmail_trash'?'mail.trash.propose':'mail.delete.propose';
        return mailCommand(context,op)('mail_delete',{collectionId:args.collectionId},
            delegation(context,op,scope)) as Promise<{requestId:string}>;
    }
    const {action,id}=archivePath(String(args.path));
    const grant=delegation(context,op,(action+'.propose') as ResourceDelegation['scope']);
    const archived=name==='fs_archive', service=context.runtime.superadmin!, source=context.sessionId;
    if (action==='mail.archive') return mailCommand(context,op)('mail_archive',{collectionId:id,archived},grant) as Promise<{requestId:string}>;
    const kind=action==='swarm.archive'?'swarm':'session';
    requireScope(context,kind==='swarm'?'swarm.read':'session.catalog.read');
    if (kind==='swarm') context.require('swarms.use');
    const target=await archiveTarget(service,kind,source,id,archived);
    await context.verify();
    return service.confirmation.proposeArchive(source,action,[target],archived,grant);
}

export async function propose(context:ResourceContext, operationId:string,name:string,args:Input) {
    const store=immutableState(context),key='proposal.index.'+operationId;
    let requestId=await store.load(key);
    if (!requestId) {
        const proposal=await prepare(context,operationId,name,args);
        requestId=await store.create(key,proposal.requestId);
        if (requestId!==proposal.requestId) deny('RESOURCE_OPERATION_CONFLICT');
    }
    const record=await receipt(context,requestId);
    return {...record,workbench:workbenchHash(context.sessionId,SUPERADMIN_PROJECT_ID)};
}

export async function receipt(context:ResourceContext, requestId:unknown) {
    if (typeof requestId!=='string' || !/^[a-f0-9]{64}$/.test(requestId)) deny();
    const record=await context.runtime.superadmin!.getConfirmation(requestId);
    const delegation=record?.params.mcpDelegation as ResourceDelegation | undefined;
    if (!record || record.initiatorId!==context.userId || record.sessionId!==context.sessionId
        || delegation?.grantId!==context.grantId || delegation.branch!==context.branch) deny();
    requireScope(context,delegation.scope);
    const pending=record.status==='pending';
    const status=pending ? (Date.now()>=record.expiresAt?'expired':'pending_confirmation') : record.receipt?.status??record.status;
    return {requestId,...(status==='pending_confirmation'&&{confirmationId:requestId,confirmationCode:requestId}),
        operationId:delegation.operationId,status,expiresAt:record.expiresAt,matched:record.items.length,
        action:delegation.scope,archived:record.params.archived,items:record.items.map(({status,code,operationId})=>({operationId,status,code}))};
}
