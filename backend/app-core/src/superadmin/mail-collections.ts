import type {MailExecution} from './mail-execution';
import {sha256HexSync, t} from '@nestos/common';
import {KernelErrorCode} from '@nestos/durable-kernel';
import type {FileSystemsPort} from '@nestos/app-contracts/services';
import type {MailArchive} from '@nestos/mail';
import type {MailQuery, MailSelectedMessage} from '@nestos/mail/contracts';
import {attachments, executeMail, failure, google, googleBody, listGmail, load, operation, supported,
    type Archive, type Filter, type Header, type Scope} from '@nestos/mail-tools';
import {withMailArchive} from '../host/mail-view';
import {prepareQuery} from './mail-archive';
import {budgetedMailBody, readArchivedMailBody} from './mail-body';

export interface CollectionHost {
    actor: string; branch: string; vfs: FileSystemsPort; connections?: import('@nestos/mail-tools').Connections;
    authorize(): Promise<void>;
}
export function mailScope(host: CollectionHost, execution: MailExecution): Scope {
    const {sessionId, taskId, effectId, abortSignal: signal, sessionState} = execution;
    if (!sessionState) throw failure('MAIL_BODY_EXECUTION_REQUIRED');
    const get = async (key: string) => (await sessionState.get<string>(key))?.value;
    return {actor: host.actor, branch: host.branch, sessionId, taskId, effectId, signal, hash: sha256HexSync,
        authorize: host.authorize, load: get, async create(key, value) {
            signal.throwIfAborted();
            try {return (await sessionState.set(key, value, null, 'latest')).value;}
            catch (error) {
                if ((error as {code?: string}).code !== KernelErrorCode.CONFLICT) throw error;
                const existing = await get(key);
                if (!existing) throw error;
                return existing;
            }
        }};
}

async function localSelection(archive: MailArchive, filter: Filter, signal: AbortSignal) {
    if (filter.query || filter.threadId) throw failure('MAIL_ARGUMENT_INVALID');
    const {sender,subject,view} = filter;
    const query: MailQuery = {...prepareQuery(filter, Date.now()).query, sender, subject, view: view ?? 'all', limit: 50};
    if (filter.limit && filter.limit <= 50 && query.view === 'all' && !sender && !subject && !filter.search) {
        const {sourceId, fromDate, toDate} = query;
        const page = await archive.selectMessages({sourceId, fromDate, toDate, limit: filter.limit});
        signal.throwIfAborted();
        if (!page.sourceFound) throw failure('MAIL_SOURCE_NOT_FOUND');
        return localPage(page.messages, page.revision, page.warnings);
    }
    const first = await archive.queryMail(query);
    if (filter.sourceId && !first.sources.some(source => source.id === filter.sourceId)) throw failure('MAIL_SOURCE_NOT_FOUND');
    if (first.revision === undefined) throw failure("MAIL_QUERY_STALE");
    if (first.total > 1000 || first.messageCount > 1000) throw failure('COLLECTION_TOO_LARGE');
    const threads = [...first.threads];
    while (threads.length < first.total) {
        signal.throwIfAborted();
        const page = await archive.queryMail({...query, revision: first.revision, offset: threads.length});
        if (!page.threads.length) throw failure('MAIL_QUERY_STALE');
        threads.push(...page.threads);
    }
    const selected = await archive.inspectEvidence({...query, revision:first.revision}, threads.map(t => t.id), 1000);
    if (selected.count !== first.messageCount || selected.messages.length !== selected.count) throw failure('MAIL_QUERY_STALE');
    return localPage(selected.messages, first.revision, first.warnings);
}

function localPage(messages: MailSelectedMessage[], revision: number, warnings: string[]) {
    return {total: messages.length, revision, warnings: warnings.slice(0,8),
        items: messages.map(m => ({id:sha256HexSync(m.id), revision:m.version, threadId:m.threadId, sourceId:m.sourceId,
            subject:m.subject.slice(0,240), from:m.from.slice(0,320), date:m.date, url:'#/emails/'+encodeURIComponent(m.threadId)}))};
}

function remoteAccess(host: CollectionHost, signal: AbortSignal) {
    const clients = new Map<string, ReturnType<typeof google>>();
    return (id: string) => {
        if (!host.connections) throw failure('GMAIL_CONNECTION_REQUIRED');
        if (!clients.has(id)) clients.set(id, google(host.connections, id, signal));
        return clients.get(id)!;
    };
}

function reader(host: CollectionHost, execution: MailExecution, connect: ReturnType<typeof remoteAccess>, delegated = false): Archive['read'] {
    return async (item, mode, cursor, unit, signal) => {
        await host.authorize();
        const context = {...execution, abortSignal: signal, effectId: execution.effectId + '/' + unit};
        const ref = {kind: 'mail-message' as const, scope: 'user:'+host.actor, id:item.id, revision:item.revision};
        if (!item.connection) return readArchivedMailBody(host.vfs, host.actor, {ref,mode,cursor},signal,context,delegated);
        const client = await connect(item.connection);
        if (client.email !== item.sourceId) throw failure('GMAIL_CONNECTION_CHANGED');
        const id = sha256HexSync(JSON.stringify([item.sourceId, item.id]));
        return budgetedMailBody({ref:{...ref,id},mode,cursor},signal,context, async () => ({
            body:await googleBody(client.request,item,mode), threadId:item.threadId, bodyFormat:'text'}), delegated);
    };
}

export async function collectionAccess(host: CollectionHost, execution: MailExecution, collectionId: string) {
    const scope = mailScope(host, execution), connect = remoteAccess(host, scope.signal);
    const snapshot = await load(scope, collectionId);
    const verify = async () => {
        await host.authorize();
        await resources(host,connect).verify!(snapshot);
    };
    await verify();
    return {snapshot, verify, read:reader(host,execution,connect,true)};
}

export async function selectedGoogle(scope: Scope, args: Record<string, unknown>): Promise<Header> {
    const selection = await load(scope, String(args.collectionId));
    const item = selection.items[Number(args.index)];
    if (!item?.connection || item.connection !== args.connection) throw failure('GMAIL_TARGET_REQUIRED');
    return item;
}

function resources(host: CollectionHost, connect: ReturnType<typeof remoteAccess>): Omit<Archive,'select'|'read'> {
    return {
        accounts: async () => {
            const [page, settings] = await Promise.all([withMailArchive(host.vfs, a => a.queryMail({summaryOnly:true})),host.connections?.snapshot()]);
            const local = page.sources.map(s => ({sourceId:s.id,name:s.name,count:s.count}));
            const remote = settings?.connections.filter(row => supported(row.type)).map(row => ({connection:row.id,name:row.name,type:row.type})) ?? [];
            return [...local, ...remote];
        },
        labels: async id => {
            const {request} = await connect(id);
            const result = await request<{labels: Array<{id:string;name:string}>}>('labels');
            return result.labels.map(({id,name}) => ({id, name:name.slice(0,100)}));
        },
        attachments: async item => attachments((await connect(item.connection!)).request,item),
        verify: async ({origin}) => {
            if (!origin) return;
            const client = await connect(origin.connection);
            await client.verify();
            if (client.email !== origin.account) throw failure('GMAIL_CONNECTION_CHANGED');
        },
    };
}

export async function collectionTool(host: CollectionHost,
    execution: MailExecution & {onProgress?(value:{message:string;output:string}): Promise<void>}, name: string, args: Record<string, unknown>) {
    const scope = mailScope(host, execution), connect = remoteAccess(host, scope.signal);
    const progress: NonNullable<Archive['progress']> = async status => execution.onProgress?.({
        message:t('superadmin.mail.progress',{completed:status.completed,total:status.total,failed:status.failed}),
        output:JSON.stringify(status),
    });
    return executeMail(scope, {
        ...resources(host,connect), progress, read:reader(host,execution,connect),
        select: async filter => {
            if (!filter.connection) return withMailArchive(host.vfs, a => localSelection(a, filter, scope.signal));
            if (filter.sourceId) throw failure('MAIL_ARGUMENT_INVALID');
            const {request,email} = await connect(filter.connection);
            const rows = await listGmail(request, email, {...filter,connection:filter.connection}, scope.signal,
                async status => progress({...status,stage:'search',collectionId:'mc-'+operation(scope),operationId:operation(scope)}));
            return {origin:{connection:filter.connection,account:email},items: rows.map(item => ({...item,connection:filter.connection})),total:rows.length,revision:1,warnings:[]};
        },
    }, name, args);
}
