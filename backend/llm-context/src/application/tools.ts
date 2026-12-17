import {MissingContextContent} from '../content/store';
import {encodePage} from './read-page';
import type { ToolDefinition } from '../domain/message';
import type { ContentRef, IContextService, WorkingNotes } from '../domain/durable';
import { ContextError } from '../window/engine';

export const CONTEXT_TOOL_IDS = ['context_history', 'context_read', 'context_checkpoint'] as const;

const digest = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const contentRefSchema = { type: 'object', additionalProperties: false,
    properties: { id: digest, sha256: digest, bytes: { type: 'integer', minimum: 0 }, mediaType: { type: 'string' } },
    required: ['id', 'sha256', 'bytes', 'mediaType'] };

export function contextToolDefinitions(): ToolDefinition[] {
    return [
        tool('context_history', 'List recent task history or search it. Results are bounded. Pass the returned cursor unchanged to continue.', {
            query: { type: 'string' }, cursor: { type: 'object' }, limit: { type: 'integer', minimum: 1, maximum: 100 },
        }),
        tool('context_read', 'Read a bounded portion of stored output using the complete content reference printed in a truncation notice. Continue with the same ref and nextOffset only when needed. Stop at null. Never reread a range already in view. No attachment links or paths.', {
            ref: contentRefSchema, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 32768 },
        }, ['ref']),
        tool('context_checkpoint', 'Propose working notes for a new context window. Include progress, unresolved issues and next actions. This never completes the task or authorizes tools.', {
            text: { type: 'string' }, revision: { type: 'integer', minimum: 1 },
        }, ['text', 'revision']),
    ];
}

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDefinition {
    return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } };
}

export async function invokeContextTool(service: IContextService, contextId: string, name: string, args: Record<string, unknown>, maxBytes = Number.MAX_SAFE_INTEGER) {
    const ref = name === 'context_read' ? parseContentRef(args.ref) : undefined;
    if (ref) {
        const offset = (args.offset ?? 0) as number;
        const page = await service.read(ref, offset, args.limit as number).catch(async error => {
            if (!(error instanceof MissingContextContent)) throw error;
            const snapshot = await service.inspect(contextId);
            if (snapshot && JSON.stringify(snapshot).includes(ref.id)) throw error;
            throw new ContextError('CONTEXT_INVALID_REFERENCE',
                'Unknown output reference. Do not guess or retry it. Use available evidence and report any gaps.');
        });
        return {output: encodePage(page, offset, maxBytes)};
    }
    const current = await service.inspect(contextId);
    if (name === 'context_history') {
        const page = await service.history(contextId, {...args, maxBytes: Math.min(maxBytes, 8192)});
        return {output: JSON.stringify({revision:current?.revision, ...page})};
    }
    if (name !== 'context_checkpoint') throw new ContextError('CONTEXT_UNKNOWN_TOOL', 'Unknown context tool');
    if (!current || args.revision !== current.revision || typeof args.text !== 'string' || !args.text.trim()
        || new TextEncoder().encode(args.text).length > 8192) throw new ContextError('CONTEXT_CHECKPOINT_REQUIRED', 'Checkpoint requires current revision and bounded non-empty notes');
    const checkpoint: WorkingNotes = { revision: (current.notes?.revision ?? 0) + 1,
        basedOnRevision: current.revision, text: args.text, evidence: [current.history] };
    return { output: 'Checkpoint proposed. It will be applied at the next complete tool boundary.', checkpoint };
}

function parseContentRef(value: unknown): ContentRef {
    const ref = value as Partial<ContentRef> | null | undefined;
    if (typeof ref?.id !== 'string' || !/^[a-f0-9]{64}$/.test(ref.id) || ref.id !== ref.sha256
        || typeof ref.bytes !== 'number' || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0 || typeof ref.mediaType !== 'string') {
        throw new ContextError('CONTEXT_INVALID_REFERENCE',
            'context_read requires the complete ref from a stored-output truncation notice: id, sha256, bytes, and mediaType. For a Session attachment, use the original link in the reply.');
    }
    return { id: ref.id, sha256: ref.sha256, bytes: ref.bytes, mediaType: ref.mediaType };
}
