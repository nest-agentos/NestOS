import {createModuleLogger, t} from '@nestos/common';
import type {ChatOptions} from '@nestos/llm-ui';
import type {EditorOptions} from '../contracts';
import type {ImageEditingHost} from '../independent/image-editing';

const log = createModuleLogger('chat-project-attachment');

function attachmentName(original: string, id: string, revision: number): string {
    const extension = original.match(/\.[a-z0-9]{1,12}$/i)?.[0] ?? '';
    const base = original.slice(0, original.length - extension.length).replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 40);
    return (base || 'attachment') + '-' + id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 36) + '-' + revision + extension;
}

export function projectReference(options: Pick<EditorOptions, 'saveProjectAttachment' | 'readOnly'>,
    images: Pick<ImageEditingHost, 'read'>): ChatOptions['attachmentReference'] {
    const write = options.saveProjectAttachment;
    if (!write || options.readOnly) return;
    return {label: t('chatInput.saveProjectAttachment'), async save(item, signal) {
        const started = Date.now(), operationId = item.id;
        let stage = 'asset-read';
        try {
            signal.throwIfAborted();
            const content = await (await images.read(item.file, {signal})).arrayBuffer();
            signal.throwIfAborted(); stage = 'project-create';
            const path = await write(attachmentName(item.file.name, item.id, item.revision ?? 0), content, signal);
            log.info('attachment.save', {operationId, stage, result: 'success', durationMs: Date.now() - started});
            return path;
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            log.warn('attachment.save', {operationId, stage, result: 'failure', durationMs: Date.now() - started,
                code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code :
                    signal.aborted ? 'ABORTED' : stage === 'asset-read' ? 'ASSET_READ_FAILED' : 'PROJECT_CREATE_FAILED'});
            throw error;
        }
    }};
}
