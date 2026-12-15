import type {PendingConfirmationRecord, ResourceRef, SuperadminActionProposalInput, SuperadminBatchItemRecord} from '@nestos/app-contracts/superadmin';
import {sha256HexSync} from '@nestos/common';
import {applyGoogle, failure, google, operation, prepare, proposal, validate, reconcileGoogle, safeCode,
    type Intent, type Scope, type Snapshot, type Connections} from '@nestos/mail-tools';
import type {SuperadminManagedAction} from './action-modules';
import {selectedGoogle} from './mail-collections';

interface Saved {collection?:string;actor: string; sessionId: string; branch: string; intent: Intent}
interface Host {
    actor: string;
    connections?: Connections;
    load(sessionId: string, key: string): Promise<unknown>;
    authorize(sessionId: string,collection?:boolean): Promise<string>;
    verifyDelegatedWrite(record: PendingConfirmationRecord): Promise<void>;
}
const key = (id: string) => 'mail.google.intent.' + id;

export async function prepareGoogle(scope: Scope, access: Connections | undefined, args: Record<string,unknown>,
    propose: (input: SuperadminActionProposalInput) => Promise<PendingConfirmationRecord>) {
    validate(proposal,args);
    if (!access || typeof args.connection !== 'string') throw failure('GMAIL_CONNECTION_REQUIRED');
    await scope.authorize();
    const target = args.collectionId ? await selectedGoogle(scope, args) : undefined;
    const client = await google(access, args.connection, scope.signal);
    if (client.type !== 'google-mail') throw failure('GMAIL_WRITE_CONNECTION_REQUIRED');
    const id = operation(scope);
    const intent = await prepare(client.request, client.email, id, args, target);
    const {actor, sessionId, branch} = scope;
    const payload = JSON.stringify({actor,sessionId,branch,intent});
    await scope.authorize();
    if (await scope.create(key(id), payload) !== payload) throw failure('GMAIL_OPERATION_CONFLICT');
    const ref: ResourceRef = {kind:'mail-message', scope:'user:'+actor, parentId:sessionId, id, revision:sha256HexSync(payload)};
    const result = await propose({action:'mail.google', sessionId, target:ref});
    return {status:result.status,requestId:result.requestId,action:intent.action,confirmationRequired:result.status === 'pending'};
}
export async function freezeTrash(scope:Scope,access:Connections|undefined,snapshot:Snapshot) {
    if (!snapshot.origin||!access) throw failure('GMAIL_CONNECTION_REQUIRED');
    const {connection,account}=snapshot.origin;
    const client=await google(access,connection,scope.signal);
    if(client.type!=='google-mail')throw failure('GMAIL_WRITE_CONNECTION_REQUIRED');
    if(client.email!==account)throw failure('GMAIL_CONNECTION_CHANGED');
    const {actor,sessionId,branch}=scope,targets:ResourceRef[]=[];
    for(const target of snapshot.items) {
        scope.signal.throwIfAborted();
        if(target.sourceId!==account||target.connection!==connection)throw failure('GMAIL_SCOPE_INVALID');
        const id=sha256HexSync(JSON.stringify([operation(scope),snapshot.collectionId,target.id])).slice(0,32);
        const intent:Intent={account,connection,action:'trash',target,operationId:id};
        const payload=JSON.stringify({actor,sessionId,branch,intent,collection:snapshot.collectionId});
        if(await scope.create(key(id),payload)!==payload)throw failure('GMAIL_OPERATION_CONFLICT');
        targets.push({kind:'mail-message',scope:'user:'+actor,parentId:sessionId,id,revision:sha256HexSync(payload)});
    }
    await client.verify();
    await scope.authorize();
    return targets;
}

async function inspect(host: Host, target: ResourceRef) {
    const {parentId, id, scope, kind} = target;
    if (!parentId || kind !== 'mail-message' || scope !== 'user:'+host.actor || !/^[a-f0-9]{32}$/.test(id))
        throw failure('GMAIL_TARGET_INVALID');
    const value = await host.load(parentId, key(id));
    if (typeof value !== 'string' || target.revision !== sha256HexSync(value)) throw failure('GMAIL_INTENT_STALE');
    const row: Saved = JSON.parse(value);
    const branch = await host.authorize(parentId,!!row.collection);
    if (row.actor !== host.actor || row.sessionId !== parentId || row.branch !== branch || row.intent.operationId !== id)
        throw failure('GMAIL_SCOPE_INVALID');
    return row.intent;
}
const clients = new WeakMap<PendingConfirmationRecord,{connection:string;client:ReturnType<typeof google>}>();
function clientFor(host: Host, record:PendingConfirmationRecord, access:Connections, connection:string) {
    const check = record.params.mcpDelegation === undefined ? undefined : () => host.verifyDelegatedWrite(record);
    const open = (timeout: number) => google(access, connection, AbortSignal.timeout(timeout), fetch, check);
    if(!record.isBatch)return open(30000);
    let saved=clients.get(record);
    if(!saved) {
        saved={connection,client:open(180000)};
        clients.set(record,saved);
    }
    if(saved.connection!==connection)throw failure('GMAIL_SCOPE_INVALID');
    return saved.client;
}

function receipt(item: SuperadminBatchItemRecord, id: string): SuperadminBatchItemRecord {
    return {...item,status:'succeeded',resultRef:{kind:'mail-message',scope:item.target.scope,id}};
}
async function apply(host: Host, record: PendingConfirmationRecord, item: SuperadminBatchItemRecord, reconcile: boolean):
    Promise<SuperadminBatchItemRecord> {
    if (!host.connections || record.sessionId !== item.target.parentId || record.status !== 'confirmed') throw failure('GMAIL_SCOPE_INVALID');
    if (reconcile && record.params.mcpDelegation !== undefined)
        return {...item,status:'unknown',code:'GMAIL_RECEIPT_UNCONFIRMED'};
    const intent = await inspect(host,item.target);
    if (record.params.mcpDelegation !== undefined && (intent.action !== 'trash' || intent.to)) throw failure('GMAIL_SCOPE_INVALID');
    const client = await clientFor(host,record,host.connections,intent.connection);
    if (client.type !== 'google-mail' || client.email !== intent.account) throw failure('GMAIL_CONNECTION_CHANGED');
    await inspect(host,item.target);
    try {
        const id = reconcile ? await reconcileGoogle(client.request,intent) : await applyGoogle(client.request,intent);
        if (id) return receipt(item,id);
        return {...item,status:'unknown',code:'GMAIL_RECEIPT_UNCONFIRMED'};
    } catch (error) {
        const code = safeCode(error);
        const rejected = ['MCP_DELEGATION_DENIED','GMAIL_DRAFT_CHANGED','GMAIL_REAUTHORIZE','GMAIL_PERMISSION_DENIED',
            'MAIL_MESSAGE_CHANGED','MAIL_MESSAGE_NOT_FOUND','GMAIL_HTTP_400'];
        return {...item, status: !reconcile && rejected.includes(code) ? 'failed' : 'unknown', code};
    }
}

export function gmailActions(host: Host): SuperadminManagedAction {
    return {id:'mail.google', async inspect(target) {
        const {account,action,to,subject,body,labelId,target:message,draftId} = await inspect(host,target);
        const mailPreview = {action,account,to,subject,body,labelId,draftId,source:message?.subject,messageId:message?.id};
        return {title: message ? [account,message.from,message.subject,message.id].join(' · ') : account,revision:target.revision!,mailPreview};
    }, apply:(record,item) => apply(host,record,item,false), reconcile:(record,item) => apply(host,record,item,true)};
}
