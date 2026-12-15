import type {FileSystemsPort} from '@nestos/app-contracts/services';
import type {PendingConfirmationRecord, ResourceRef, SuperadminBatchItemRecord} from '@nestos/app-contracts/superadmin';
import {sha256HexSync} from '@nestos/common';
import type {MailArchive} from '@nestos/mail';
import type {MailSelectedMessage} from '@nestos/mail/contracts';
import {coverage, failure, google, inspectGmailArchive, operation, parallel, reconcileGmailArchive, safeCode, setGmailArchived,
    type Connections, type Header, type Scope, type Snapshot} from '@nestos/mail-tools';
import {withMailArchive} from '../host/mail-view';
import type {ResourceDelegation} from '../resource-gateway/contracts';
import type {SuperadminManagedAction} from './action-modules';

interface Host {
    actor: string;
    vfs(): FileSystemsPort;
    connections?: Connections;
    load(sessionId: string, key: string): Promise<unknown>;
    authorize(sessionId: string): Promise<string>;
    verifyDelegatedWrite(record: PendingConfirmationRecord): Promise<void>;
}
type Local = {source:'local'; id:string; account:string; subject:string; count:number; membership:string};
type Gmail = {source:'gmail'; id:string; account:string; subject:string; count:1; connection:string; threadId:string; revision:string};
type Intent = {actor:string; sessionId:string; branch:string; operationId:string; collectionId:string; archived:boolean; target:Local | Gmail};
type Item = SuperadminBatchItemRecord;
const key = (id: string) => 'mail.archive.intent.' + id;
const membership = (members: string[][]) => sha256HexSync(JSON.stringify(members.sort(([a],[b]) => a.localeCompare(b))));
const versions = (messages: MailSelectedMessage[]) => membership(messages.map(row => [sha256HexSync(row.id), row.version]));

async function localSelection(archive: MailArchive, items: Header[]): Promise<Local[]> {
    const selected = new Map<string, Header[]>();
    for (const row of items) {
        if (row.connection) throw failure('MAIL_ARCHIVE_SCOPE_INVALID');
        const group = selected.get(row.threadId) ?? [];
        group.push(row);
        selected.set(row.threadId, group);
    }
    const groups = await archive.inspectThreadMessages([...selected.keys()]);
    return [...selected].map(([id, group]) => {
        const messages = groups.get(id) ?? [];
        if (!messages.length || messages.length !== group.length) throw failure('MAIL_THREAD_INCOMPLETE');
        const digest = versions(messages), {source,subject} = messages[0];
        if (digest !== membership(group.map(row => [row.id, row.revision])) || group.some(row => row.sourceId !== source.id))
            throw failure('MAIL_MESSAGE_CHANGED');
        return {source:'local', id, account:source.account || source.name || source.provider,
            subject:subject.slice(0,240), count:messages.length, membership:digest};
    });
}

async function gmailSelection(scope: Scope, connections: Connections | undefined, snapshot: Snapshot): Promise<Gmail[]> {
    if (!connections || !snapshot.origin) throw failure('GMAIL_CONNECTION_REQUIRED');
    const {connection,account} = snapshot.origin;
    const client = await google(connections, connection, scope.signal);
    if (client.type !== 'google-mail') throw failure('GMAIL_WRITE_CONNECTION_REQUIRED');
    if (client.email !== account) throw failure('GMAIL_CONNECTION_CHANGED');
    return parallel<Header,Gmail>({items:snapshot.items,signal:scope.signal,concurrency:4,run:async item => {
        if (item.connection !== connection || item.sourceId !== account) throw failure('GMAIL_SCOPE_INVALID');
        await scope.authorize();
        await inspectGmailArchive(client.request, item);
        const {id,threadId,subject,revision} = item;
        return {source:'gmail',id,threadId,subject,revision,connection,account,count:1};
    }});
}

export async function prepareMailArchive(scope: Scope, vfs: FileSystemsPort, connections: Connections | undefined,
    snapshot: Snapshot, archived: boolean): Promise<ResourceRef[]> {
    const {actor,sessionId,branch,signal} = scope, {items,collectionId} = snapshot;
    if (snapshot.owner !== actor || snapshot.sessionId !== sessionId || snapshot.branch !== branch || typeof archived !== 'boolean')
        throw failure('MAIL_ARCHIVE_SCOPE_INVALID');
    if (!coverage(snapshot).selectionComplete || new Set(items.map(row => row.id)).size !== items.length)
        throw failure('COLLECTION_INCOMPLETE');
    if (!items.length || items.length > 50) throw failure('MAIL_ARCHIVE_LIMIT');
    signal.throwIfAborted();
    await scope.authorize();
    const selection = snapshot.origin ? await gmailSelection(scope, connections, snapshot)
        : await withMailArchive(vfs, archive => localSelection(archive, items));
    const targets: ResourceRef[] = [];
    for (const target of selection) {
        signal.throwIfAborted();
        await scope.authorize();
        const id = sha256HexSync(JSON.stringify([operation(scope),collectionId,target.id])).slice(0,32);
        const payload = JSON.stringify({actor,sessionId,branch,operationId:scope.effectId,collectionId,archived,target} satisfies Intent);
        if (await scope.create(key(id),payload) !== payload) throw failure('MAIL_ARCHIVE_OPERATION_CONFLICT');
        targets.push({kind:'mail-message',scope:'user:'+actor,parentId:sessionId,id,revision:sha256HexSync(payload)});
    }
    await scope.authorize();
    return targets;
}

async function inspect(host: Host, ref: ResourceRef): Promise<Intent> {
    if (ref.kind !== 'mail-message' || ref.scope !== 'user:'+host.actor || !ref.parentId || !/^[a-f0-9]{32}$/.test(ref.id))
        throw failure('MAIL_ARCHIVE_SCOPE_INVALID');
    const payload = await host.load(ref.parentId, key(ref.id));
    if (typeof payload !== 'string' || sha256HexSync(payload) !== ref.revision) throw failure('MAIL_ARCHIVE_INTENT_STALE');
    const intent: Intent = JSON.parse(payload);
    if (intent.actor !== host.actor || intent.sessionId !== ref.parentId || intent.branch !== await host.authorize(ref.parentId))
        throw failure('MAIL_ARCHIVE_SCOPE_INVALID');
    return intent;
}

function checkApproval(record: PendingConfirmationRecord, item: Item, intent: Intent) {
    const delegation = record.params.mcpDelegation as ResourceDelegation | undefined;
    if (record.status !== 'confirmed' || record.action !== 'mail.archive' || record.initiatorId !== intent.actor ||
        record.sessionId !== intent.sessionId || record.params.archived !== intent.archived ||
        delegation?.scope !== 'mail.archive.propose' || delegation.operationId !== intent.operationId || delegation.branch !== intent.branch ||
        item.expectedRevisions.controlRevision !== item.target.revision) throw failure('MAIL_ARCHIVE_SCOPE_INVALID');
}

async function threadState(archive: MailArchive, target: Local) {
    const selected = (await archive.inspectThreadMessages([target.id])).get(target.id);
    if (!selected?.length || versions(selected) !== target.membership) throw failure('MAIL_MESSAGE_CHANGED');
    const page = await archive.queryMail({view:'all',downloadIds:[selected[0].id],limit:1});
    const thread = page.threads[0];
    if (page.warnings.length || thread?.id !== target.id || thread.count !== target.count) throw failure('MAIL_MESSAGE_CHANGED');
    const current = await archive.inspectThreadMessages([target.id],page.revision);
    if (versions(current.get(target.id) ?? []) !== target.membership) throw failure('MAIL_MESSAGE_CHANGED');
    return {archived:!!thread.archived, readSnapshot:thread.readSnapshot};
}

const success = (item: Item): Item => ({...item, status:'succeeded', resultRef:item.target});
const unknown = (item: Item, code = 'MAIL_ARCHIVE_UNCONFIRMED'): Item => ({...item, status:'unknown', code});
async function localAction(archive: MailArchive, target: Local, archived: boolean, item: Item,
    reconcile: boolean, authorize: () => Promise<void>): Promise<Item> {
    const current = await threadState(archive, target);
    if (current.archived === archived) return success(item);
    if (reconcile) return unknown(item);
    await authorize();
    let uncertain: string | undefined;
    try {
        const threads = [{id:target.id, readSnapshot:current.readSnapshot}];
        const receipt = await archive.setThreadsArchived({threads, archived, operationId:item.operationId});
        const code = receipt.failed.find(row => row.id === target.id)?.code;
        if (code) return {...item,status:code === 'MAIL_STATE_STALE' ? 'conflict' : 'failed',code};
    } catch (error) {uncertain = safeCode(error);}
    try {
        return (await threadState(archive, target)).archived === archived ? success(item) : unknown(item,uncertain);
    } catch (error) {return unknown(item, uncertain ?? safeCode(error));}
}

const clients = new WeakMap<PendingConfirmationRecord,{connection:string; client:ReturnType<typeof google>}>();
async function gmailAction(host: Host, record: PendingConfirmationRecord, item: Item, target: Gmail,
    archived: boolean, reconcile: boolean, authorize: () => Promise<void>): Promise<Item> {
    if (!host.connections) throw failure('GMAIL_CONNECTION_REQUIRED');
    let saved = clients.get(record);
    if (!saved) {
        const client = google(host.connections,target.connection,AbortSignal.timeout(180000),fetch,authorize);
        saved = {connection:target.connection,client};
        clients.set(record,saved);
    }
    const client = await saved.client;
    if (client.type !== 'google-mail' || target.connection !== saved.connection || client.email !== target.account)
        throw failure('GMAIL_CONNECTION_CHANGED');
    if (!reconcile) {
        const receipt = await setGmailArchived(client.request, target, archived);
        if (receipt.status === 'succeeded') return success(item);
    }
    try {
        await authorize();
        const receipt = await reconcileGmailArchive(client.request, target, archived);
        return receipt.status === 'succeeded' ? success(item) : unknown(item,receipt.code);
    } catch (error) {return unknown(item,safeCode(error));}
}

async function execute(host: Host, record: PendingConfirmationRecord, item: Item, reconcile: boolean): Promise<Item> {
    try {
        const intent = await inspect(host,item.target);
        checkApproval(record,item,intent);
        const authorize = async () => {
            try {
                if (await host.authorize(intent.sessionId) !== intent.branch) throw failure('MAIL_ARCHIVE_SCOPE_INVALID');
                await host.verifyDelegatedWrite(record);
            } catch {throw failure('MCP_DELEGATION_DENIED');}
        };
        await authorize();
        const {target,archived} = intent;
        if (target.source === 'gmail') return await gmailAction(host,record,item,target,archived,reconcile,authorize);
        return await withMailArchive(host.vfs(),archive => localAction(archive,target,archived,item,reconcile,authorize));
    } catch (error) {
        const code = safeCode(error);
        if (reconcile) return unknown(item,code);
        return {...item,status:code === 'MAIL_MESSAGE_CHANGED' ? 'conflict' : 'failed',code};
    }
}

export function mailArchiveAction(host: Host): SuperadminManagedAction {
    return {id:'mail.archive', async inspect(ref) {
        const {target,archived} = await inspect(host,ref);
        const {account,subject,count,id:messageId,source} = target;
        const mailPreview = {account,subject,messageId,source,action:archived ? 'archive' : 'inbox'};
        return {title:[account,subject,'×'+count].join(' · '),revision:ref.revision!,mailPreview};
    }, apply:(record,item) => execute(host,record,item,false), reconcile:(record,item) => execute(host,record,item,true)};
}
