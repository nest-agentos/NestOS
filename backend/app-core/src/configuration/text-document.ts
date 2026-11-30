import {createModuleLogger, sha256Hex} from '@nestos/common';
import type {ISessionRepository} from '@nestos/llm-session/contracts';
import type {ApplicationBackend} from '@nestos/app-contracts/services';

type Request = Parameters<ApplicationBackend['generateText']>[0];
export interface TextDocument {name: string; bytes: ArrayBuffer}
const sizeLimit = 512 * 1024;
const log = createModuleLogger('text-generation');

export function prepareTextDocument(document: Request['document']): TextDocument | undefined {
    if (document === undefined) return;
    if (!document || typeof document.name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(document.name)
        || typeof document.text !== 'string' || !document.text.length) throw failure('TEXT_DOCUMENT_INVALID');
    if (document.text.length > sizeLimit) throw failure('TEXT_INPUT_TOO_LARGE');
    const bytes = new TextEncoder().encode(document.text);
    if (bytes.byteLength > sizeLimit) throw failure('TEXT_INPUT_TOO_LARGE');
    return {name: document.name, bytes: bytes.buffer};
}

export async function storeTextDocument(repository: ISessionRepository, request: Request, document: TextDocument, signal: AbortSignal) {
    const {sessionId, operationId} = request, started = performance.now();
    const size = document.bytes.byteLength;
    const sha256 = await sha256Hex(document.bytes);
    const name = `${sha256}-${document.name}`;
    const fields = () => ({sessionId, operationId, stage: 'document-write', bytes: size, durationMs: Math.round(performance.now() - started)});
    signal.throwIfAborted();
    try {
        await repository.writeAttachment(sessionId, name, document.bytes);
        log.debug('text.document', {...fields(), result: 'success'});
    } catch (error) {
        const storageCode = (error as {code?: unknown})?.code;
        log.warn('text.document', {...fields(), result: 'failure', code: 'TEXT_DOCUMENT_WRITE_FAILED',
            storageCode: typeof storageCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(storageCode) ? storageCode : undefined});
        throw failure('TEXT_DOCUMENT_WRITE_FAILED');
    }
    return {name, type: 'text/plain', size, content: {sha256, bytes: size}};
}

function failure(code: string): Error {return Object.assign(new Error(code), {code});}
