import type {MailExecution} from './mail-execution';
import type {FileSystemsPort} from '@nestos/app-contracts/services';
import {sha256HexSync} from '@nestos/common';

import {safeCode} from '@nestos/mail';
import {MAIL_BODY_TOOL, type MailBodyRequest} from '@nestos/superadmin';
import {FSError} from '@nestos/vfs-core';
import {withMailArchive} from '../host/mail-view';
import {bodyReadBudget} from './mail-body-budget';

const PREVIEW_BYTES = 2048;
const PAGE_BYTES = 11 * 1024;

export async function readArchivedMailBody(vfs: FileSystemsPort, actorId: string, request: MailBodyRequest,
    signal: AbortSignal, execution: MailExecution, delegated = false) {
    if (request.ref.scope !== 'user:' + actorId) throw new FSError('EACCES', 'Mail reference is outside the current archive');
    return budgetedMailBody(request, signal, execution, async () => {
        const {ref, mode} = request;
        const format = mode === 'source' ? 'source' : 'body';
        return withMailArchive(vfs, archive => archive.readArchivedMessage(id => sha256HexSync(id) === ref.id, ref.revision, format))
            .catch(error => {if ((error as {code?: string})?.code) throw error; throw failure(safeCode(error));});
    }, delegated);
}

export async function budgetedMailBody(request: MailBodyRequest, signal: AbortSignal, execution: MailExecution,
    fetchBody: () => Promise<{body: string; threadId: string; bodyFormat?: string}>, delegated = false) {
    const {ref, mode, cursor} = request;
    const versionKey = sha256HexSync(JSON.stringify([ref.scope, ref.id, ref.revision, mode]));
    const offset = cursorOffset(cursor, versionKey);
    const budget = bodyReadBudget(execution, {delegated,refId: ref.id, mode: mode === 'preview' ? 'preview' : 'full',
        requestId: sha256HexSync(JSON.stringify([versionKey, offset]))});
    const available = await budget.remaining();
    signal.throwIfAborted();
    const message = await fetchBody();
    signal.throwIfAborted();
    const page = bodyPage(message.body, mode, offset, available, versionKey);
    await budget.commit(page.bytes);
    return {status: 'ok', tool: MAIL_BODY_TOOL, taskId: execution.taskId, ref, mode, ...page,
        bodyFormat: message.bodyFormat, url: '#/emails/' + encodeURIComponent(message.threadId)};
}

function cursorOffset(cursor: string | undefined, versionKey: string) {
    if (cursor === undefined) return 0;
    const [key, position, extra] = cursor.split('.');
    if (key !== versionKey || !/^\d{1,8}$/u.test(position ?? '') || extra !== undefined || Number(position) < 1)
        throw failure('MAIL_BODY_CURSOR_INVALID');
    return Number(position);
}

function bodyPage(body: string, mode: MailBodyRequest['mode'], offset: number, available: number, versionKey: string) {
    if (offset > 0 && (offset >= body.length || /^[\uDC00-\uDFFF]$/u.test(body[offset])))
        throw failure('MAIL_BODY_CURSOR_INVALID');
    const selected = mode === 'preview' ? body.match(/^(?:[^\n]*\n){10}/u)?.[0] ?? body : body.slice(offset);
    const cap = mode === 'preview' ? PREVIEW_BYTES : PAGE_BYTES;
    const {read, written} = fitBody(selected, Math.min(cap, available));
    if (selected && read === 0) throw failure('MAIL_BODY_BUDGET_EXCEEDED');
    const next = offset + read, hasMore = next < body.length;
    return {body: selected.slice(0, read), bytes: written, hasMore,
        ...(mode === 'preview' ? {lineLimit: 10} : hasMore ? {nextCursor: versionKey + '.' + next} : {})};
}

function fitBody(text: string, bytes: number) {
    const encoder = new TextEncoder();
    const buffer = new Uint8Array(bytes);
    let limit = bytes;
    for (;;) {
        const {read = 0, written = 0} = encoder.encodeInto(text, buffer.subarray(0, limit));
        const json = JSON.stringify(JSON.stringify(text.slice(0, read)));
        const size = encoder.encode(json).byteLength;
        // Leave room for the receipt and cursor inside the normal context envelope.
        if (size <= PAGE_BYTES) return {read, written};
        limit = Math.floor(limit * PAGE_BYTES / size);
    }
}

function failure(code: string) {return Object.assign(new Error(code), {code});}
