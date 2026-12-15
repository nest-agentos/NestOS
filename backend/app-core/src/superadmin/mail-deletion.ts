import {sha256HexSync} from '@nestos/common';
import type {FileSystemsPort} from '@nestos/app-contracts/services';
import type {PendingConfirmationRecord, ResourceRef, SuperadminBatchItemRecord} from '@nestos/app-contracts/superadmin';
import {mailSubjectMatcher} from '@nestos/mail';
import type {MailMessageMatch, MailSelectedMessage} from '@nestos/mail/contracts';
import type {MailArchiveRequest} from '@nestos/superadmin';
import {FSError} from '@nestos/vfs-core';
import {withMailArchive} from '../host/mail-view';
import {mailLifecycle} from '../mail/lifecycle';
import type {MailDeletion} from '../mail/state';
import {prepareQuery} from './mail-archive';

export const mailReference = (actorId: string, item: MailSelectedMessage): ResourceRef => ({
    kind: 'mail-message', scope: 'user:' + actorId, id: sha256HexSync(item.id), revision: item.version,
});
export const MAX_MAIL_PREVIEW = 200;

export async function snapshotMailDeletion(vfs: FileSystemsPort, actorId: string, match: MailMessageMatch, signal: AbortSignal) {
    const page = await withMailArchive(vfs, archive => archive.snapshotMessages(match, MAX_MAIL_PREVIEW));
    signal.throwIfAborted();
    const targets = page.messages.map(message => ({target: mailReference(actorId, message), title: mailPreviewTitle(actorId, message),
        revision: message.version}));
    return {total: page.total, complete: !page.warnings.length, targets};
}

function mailPreviewTitle(actorId: string, message: MailSelectedMessage): string {
    const metadata = messageItem(actorId, message);
    return [metadata.subject, metadata.date, metadata.source, metadata.account].filter(Boolean).join(' · ');
}

export async function queryMailMessages(vfs: FileSystemsPort, actorId: string, request: MailArchiveRequest,
    prepared: ReturnType<typeof prepareQuery>, signal: AbortSignal) {
    const {fromDate, toDate, sourceId, offset = 0, revision, limit} = prepared.query;
    const page = await withMailArchive(vfs, archive => archive.selectMessages({fromDate, toDate, sourceId, offset, revision, limit,
        keywords: request.keywords, subjectPattern: request.subjectPattern, summaryOnly: request.mode === 'summary'}));
    signal.throwIfAborted();
    if (!page.sourceFound) return {scope: 'emails', status: 'source_not_found', code: 'MAIL_SOURCE_NOT_FOUND', complete: false};
    if (request.mode === 'summary') return {scope: 'emails', status: 'ok', matchingMessages: page.total, totalThreads: page.totalThreads,
        sourceCount: page.sourceCount, complete: !page.warnings.length, warnings: page.warnings, timeWindow: prepared.timeWindow,
        ...(prepared.requestedEndUtc ? {windowEndClamped: true} : {})};
    return boundMessages({messages: page.messages.map(message => messageItem(actorId, message)), total: page.total, revision: page.revision,
        warnings: page.warnings, complete: !page.warnings.length, timeWindow: prepared.timeWindow}, request, prepared);
}

type MessageItem = ReturnType<typeof messageItem>;
interface MessagePage {
    messages: MessageItem[]; total: number; revision: number; warnings: string[]; complete: boolean; timeWindow?: unknown;
}
function boundMessages(page: MessagePage, request: MailArchiveRequest, prepared: ReturnType<typeof prepareQuery>) {
    const {offset = 0} = prepared.query;
    const result = {scope: 'emails', status: 'ok', timeWindow: page.timeWindow, matchingMessages: page.total,
        complete: page.complete, warnings: page.warnings, items: [] as MessageItem[], nextCursor: undefined as string | undefined};
    for (const item of page.messages) {
        const next = offset + result.items.length + 1;
        const nextCursor = next < page.total ? JSON.stringify({offset: next, revision: page.revision,
            endUtc: prepared.timeWindow?.toUtc, digest: prepared.digest}) : undefined;
        if (new TextEncoder().encode(JSON.stringify({...result, items: [...result.items, item], nextCursor})).length > (request.maxBytes ?? 8192)) break;
        result.items.push(item);
        result.nextCursor = nextCursor;
    }
    if (page.messages.length && !result.items.length) throw new FSError('EINVAL', 'Mail result exceeds the configured byte budget');
    return result;
}

export function queryMaterialMailMessages(request: MailArchiveRequest, bytes: ArrayBuffer, metadata: {
    timeWindow: unknown; complete: boolean;
}) {
    const prepared = prepareQuery(request, Date.now()), offset = prepared.query.offset ?? 0;
    const match = mailSubjectMatcher(request.keywords, request.subjectPattern);
    const items = (JSON.parse(new TextDecoder().decode(bytes)) as MessageItem[]).filter(item => match(item.subject));
    if (request.mode === 'summary') return {scope: 'emails', status: 'ok', matchingMessages: items.length,
        totalThreads: new Set(items.map(item => item.url)).size, complete: metadata.complete, timeWindow: metadata.timeWindow};
    return boundMessages({messages: items.slice(offset, offset + (request.limit ?? 20)), total: items.length,
        revision: 0, warnings: metadata.complete ? [] : ['MAIL_MATERIAL_PARTIAL'], complete: metadata.complete,
        timeWindow: metadata.timeWindow}, request, prepared);
}

export function messageItem(actorId: string, item: MailSelectedMessage) {
    return {ref: mailReference(actorId, item), subject: item.subject.slice(0, 240), from: item.from.slice(0, 160),
        date: item.date ? new Date(item.date).toISOString() : undefined,
        source: (item.source.name || item.source.provider).slice(0, 120), sourceId: item.source.id, account: item.source.account.slice(0, 160),
        url: '#/emails/' + encodeURIComponent(item.threadId)};
}

async function inspectArchive(archive: import('@nestos/mail').MailArchive, actorId: string, ref: ResourceRef) {
    if (ref.kind !== 'mail-message' || ref.scope !== 'user:' + actorId || !/^[a-f0-9]{64}$/u.test(ref.id))
        throw new FSError('EACCES', 'Mail target is outside the current archive');
    const message = await archive.inspectMessage(path => sha256HexSync(path) === ref.id)
        .catch(error => {if (error instanceof Error && error.message === 'MAIL_MESSAGE_NOT_FOUND') throw new FSError('ENOENT', 'Mail is unavailable'); throw error;});
    if (message.version !== ref.revision) throw new FSError('ECONFLICT', 'Mail changed; preview again');
    return message;
}

const inspect = (vfs: FileSystemsPort, actorId: string, ref: ResourceRef) =>
    withMailArchive(vfs, archive => inspectArchive(archive, actorId, ref));

export function matchMailOperation(proposal: PendingConfirmationRecord, row: MailDeletion, actorId: string) {
    const item = proposal.items.find(entry => entry.operationId === row.operationId);
    if (row.confirmationId !== proposal.requestId || row.sessionId !== proposal.sessionId || row.batch !== proposal.isBatch ||
        (row.delegated && proposal.params.mcpDelegation === undefined))
        throw new FSError('EACCES', 'Mail operation does not match this confirmation');
    if (!item || item.target.kind !== 'mail-message' || item.target.scope !== 'user:' + actorId ||
        item.target.id !== sha256HexSync(row.path) || row.revision !== String(item.expectedRevisions.controlRevision))
        throw new FSError('EACCES', 'Mail target does not match this confirmation');
    return item;
}

function deletionInput(proposal: PendingConfirmationRecord, item: SuperadminBatchItemRecord, path: string) {
    return {path, sessionId: proposal.sessionId!, batch: proposal.isBatch, revision: String(item.expectedRevisions.controlRevision),
        ...(proposal.params.mcpDelegation !== undefined && {delegated: true}),
        operationId: item.operationId, confirmationId: proposal.requestId};
}

export function mailDeletion(vfs: () => FileSystemsPort, actorId: string, authorize: (record: PendingConfirmationRecord) => Promise<void>) {
    async function admit(proposal: PendingConfirmationRecord): Promise<void> {
        const assertAuthorized = () => authorize(proposal);
        await assertAuthorized();
        // The confirmed record is the durable queue. Reserve each delegated item only on dispatch.
        if (proposal.params.mcpDelegation !== undefined) return;
        const files = vfs(), lifecycle = await mailLifecycle(files);
        const inputs = await withMailArchive(files, archive => Promise.all(proposal.items.map(async item => {
            if (item.status !== 'pending' || await lifecycle.readOperation(item.operationId)) return undefined;
            const message = await inspectArchive(archive, actorId, item.target);
            return deletionInput(proposal, item, message.id);
        })));
        await lifecycle.admitBatch(inputs.filter(input => input !== undefined), proposal.operationId, assertAuthorized);
    }

    async function apply(proposal: PendingConfirmationRecord, item: SuperadminBatchItemRecord): Promise<SuperadminBatchItemRecord> {
        const assertAuthorized = () => authorize(proposal);
        const lifecycle = await mailLifecycle(vfs()), operation = await lifecycle.readOperation(item.operationId);
        if (operation) matchMailOperation(proposal, operation, actorId);
        try {
            if (!operation) await assertAuthorized();
            const path = operation?.path ?? (await inspect(vfs(), actorId, item.target)).id;
            await lifecycle.remove(deletionInput(proposal, item, path), assertAuthorized);
        }
        catch (error) {
            const current = await lifecycle.readOperation(item.operationId);
            if (current) matchMailOperation(proposal, current, actorId);
            if (current?.completedAt !== undefined) return {...item, status: 'succeeded', resultRef: item.target};
            if (current) return {...item, status: 'unknown', code: 'MAIL_DELETE_PENDING'};
            if ((error as {remoteCode?:string})?.remoteCode === 'MCP_DELEGATION_DENIED')
                return {...item, status: 'failed', code: 'MCP_DELEGATION_DENIED'};
            throw error;
        }
        return {...item, status: 'succeeded', resultRef: item.target};
    }
    return {
        id: 'mail.delete' as const,
        admit,
        async inspect(target: ResourceRef) {
            const message = await inspect(vfs(), actorId, target);
            return {title: mailPreviewTitle(actorId, message), revision: message.version};
        },
        apply,
        async reconcile(proposal: PendingConfirmationRecord, item: SuperadminBatchItemRecord) {
            const state = await (await mailLifecycle(vfs())).readOperation(item.operationId);
            if (state) return apply(proposal, item);
        },
    };
}
