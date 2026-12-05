import {createModuleLogger, decodeFileText, encodeFileText, mayContainLegacyText, randomUUID, t, type FileTextEncoding} from '@nestos/common';

const log = createModuleLogger('file-text');
const binaryExtension = /\.(pdf|zip|gz|tar|7z|rar|png|jpe?g|gif|webp|avif|ico|mp[34]|wav|ogg|webm|mov|woff2?|ttf|bin|sqlite|db|docx?|xlsx?|pptx?)$/i;

export function decodeEditorFileText(path: string, bytes: ArrayBuffer, mimeType?: string) {
    if (binaryExtension.test(path)) return;
    const started = performance.now();
    const text = decodeFileText(bytes, path, {mimeType});
    if (text?.encoding !== 'utf-8' && (text || mayContainLegacyText(path, mimeType)))
        log.debug('editor.file.read', {operationId: randomUUID(), stage: 'encoding', result: text ? 'success' : 'fallback',
            encoding: text?.encoding, code: text ? undefined : 'FILE_TEXT_UNRECOGNIZED',
            bytes: bytes.byteLength, durationMs: performance.now() - started});
    return text;
}

export async function encodeEditorFileText(content: string, encoding: FileTextEncoding): Promise<ArrayBuffer> {
    const started = performance.now();
    try {
        return await encodeFileText(content, encoding, async (legacy, text) => {
            const {createMultibyteEncoder} = await import('@exodus/bytes/multi-byte.js');
            return createMultibyteEncoder(legacy)(text);
        });
    } catch (error) {
        log.warn('editor.file.save', {operationId: randomUUID(), stage: 'encoding', result: 'failure',
            encoding, code: 'FILE_TEXT_ENCODING_FAILED', durationMs: performance.now() - started});
        throw localizeFileTextError(error);
    }
}

export function localizeFileTextError(error: unknown): unknown {
    if ((error as {code?: unknown} | undefined)?.code === 'FILE_TEXT_UNREPRESENTABLE')
        return Object.assign(new Error(t('project.fileEncodingUnrepresentable'), {cause: error}), {code: 'FILE_TEXT_UNREPRESENTABLE'});
    return error;
}
