import {LlmChatEffectAdapter} from '../effects/llm-chat-effect';
import { describe, expect, it, vi } from 'vitest';
import { createContextContentStore, createContextService } from '@nestos/llm-context';
import type { EffectExecutionContext } from '@nestos/durable-kernel';
import { ContextLlmEffect, ContextPrepareEffect, ContextToolEffect } from './effects';

function fixture() {
    const blobs = new Map<string, string>();
    const content = createContextContentStore({ get: async id => blobs.get(id) ?? null,
        putIfAbsent: async (id, body) => { if (!blobs.has(id)) blobs.set(id, body); } });
    const service = createContextService({ content, records: { get: async () => undefined } });
    const context: EffectExecutionContext = { sessionId: 's', taskId: 't', effectId: 'e', abortSignal: new AbortController().signal,
        grants: [{ handleId: 'llm', right: 'execute', resource: { id: 'r', sessionId: 's', kind: 'llm', uri: 'llm://test', generation: 1, createdAt: 1 } }],
        emit: async () => {} };
    return { blobs, content, service, context };
}

describe('durable context effects', () => {
    it('refuses missing or corrupted request bytes before invoking the provider', async () => {
        const f = fixture();
        const prepared = await f.service.prepare({ contextId: 't', operationId: 'p', request: { model: 'model' }, messages: [{ role: 'user', content: 'goal' }] });
        const execute = vi.fn(async () => ({ choices: [] } as never));
        const effect = new ContextLlmEffect(async () => f.service, { kind: 'llm.chat', version: '1', execute });
        const request = { cursor: prepared.cursor, resourceHandleId: 'llm', connectionId: 'c' };
        await effect.execute(request, f.context);
        expect(execute.mock.calls[0][0]).toMatchObject({ request: { model: 'model', messages: [{ content: 'goal' }] } });
        f.blobs.set(prepared.cursor.snapshot.id, '{}');
        await expect(effect.execute(request, f.context)).rejects.toThrow('missing or corrupt');
        f.blobs.delete(prepared.cursor.snapshot.id);
        await expect(effect.execute(request, f.context)).rejects.toThrow('missing or corrupt');
        expect(execute).toHaveBeenCalledTimes(1);
        await expect(effect.execute({ ...request, cursor: { ...request.cursor, contextId: 'other' } }, f.context)).rejects.toThrow('owner');
        expect(await effect.reconcile()).toMatchObject({ status: 'indeterminate' });
    });

    it('does not publish preparation after cancellation and waits until local work stops', async () => {
        const f = fixture(); const controller = new AbortController();
        let release!: () => void;
        const blocker = new Promise<void>(resolve => { release = resolve; });
        const prepare = vi.fn(async () => { await blocker; return {} as never; });
        const effect = new ContextPrepareEffect(async () => ({ ...f.service, prepare }));
        const context = { ...f.context, abortSignal: controller.signal };
        const request = { resourceHandleId: 'llm', connectionId: 'c', messages: [], request: {} };
        const execution = effect.execute(request, context);
        const failed = expect(execution).rejects.toThrow('cancelled');
        await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
        controller.abort(new Error('cancelled'));
        let stopped = false;
        const cancellation = effect.cancel(request, context).then(() => { stopped = true; });
        await Promise.resolve(); expect(stopped).toBe(false);
        release(); await failed; await cancellation; expect(stopped).toBe(true);
    });

    it('admits each adapter result once and preserves its original reference', async () => {
        const f = fixture();
        const admitOutput = vi.fn(f.service.admitOutput);
        const effect = new ContextToolEffect(async () => ({...f.service, admitOutput}), {
            kind:'tool.call', version:'1', execute:vi.fn(),
            executeWithOutputAdmission:async (request, _context, admit) => ({
                toolId:request.toolId, success:true, durationMs:1, ...await admit!('x'.repeat(33261)),
            }),
        });
        const context = {...f.context, grants:[{...f.context.grants[0],resource:{...f.context.grants[0].resource,kind:'tool'}}]};
        const request = {resourceHandleId:'llm',toolId:'read',args:{}};
        const full = await effect.execute(request,context);
        expect(full.output.length).toBe(33261);
        const limited = await effect.execute({...request,maxOutputBytes:1024},context);
        expect(await f.content.read(limited.contentRef!)).toBe(full.output);
        expect(admitOutput).toHaveBeenCalledTimes(2);
    });

    it('preserves indeterminate external effects when output storage fails', async () => {
        const f = fixture();
        const execute = vi.fn(async () => ({ toolId: 'write', success: true, durationMs: 1, output: 'changed' }));
        const reconcile = vi.fn(async () => ({ status: 'indeterminate' as const, error: { message: 'Unknown external result' } }));
        const service = { ...f.service, admitOutput: async () => { throw new Error('storage offline'); } };
        const effect = new ContextToolEffect(async () => service, { kind: 'tool.call', version: '1', execute, reconcile });
        const context = { ...f.context, grants: [{ ...f.context.grants[0], resource: { ...f.context.grants[0].resource, kind: 'tool' } }] };
        const request = { resourceHandleId: 'llm', toolId: 'write', args: {} };
        await expect(effect.execute(request, context)).rejects.toThrow('storage offline');
        expect(await effect.reconcile(request, context)).toMatchObject({ status: 'indeterminate' });
        expect(execute).toHaveBeenCalledTimes(1);
    });

    it('lets the model recover from attachment paths while failing on corrupted context content', async () => {
        const f = fixture();
        const log = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()};
        const effect = new ContextToolEffect(async () => f.service, {kind: 'tool.call', version: '1', execute: vi.fn()}, log);
        const context = {...f.context, grants: [{...f.context.grants[0], resource: {...f.context.grants[0].resource, kind: 'tool'}}]};
        const request = {resourceHandleId: 'llm', toolId: 'context_read'};
        const invalid = await effect.execute({...request, args: {ref: {path: '@asset/report.md'}, limit: 4000}}, context);
        expect(invalid).toMatchObject({success: false, recoverable: true, errorCode: 'CONTEXT_INVALID_REFERENCE'});
        expect(log.warn).toHaveBeenCalledWith('Context tool rejected', expect.objectContaining({code: 'CONTEXT_INVALID_REFERENCE', operationId: 'e'}));
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain('@asset/');
        const ref = await f.content.publish('stored evidence', 'text/plain');
        await expect(effect.execute({...request, args: {ref, limit: 6}}, context))
            .resolves.toMatchObject({success: true, output: '{"text":"stored","nextOffset":6}'});
        const missing = {...ref, id: 'a'.repeat(64), sha256: 'a'.repeat(64)};
        await expect(effect.execute({...request, args: {ref: missing}}, context))
            .resolves.toMatchObject({success: false, recoverable: true, errorCode: 'CONTEXT_INVALID_REFERENCE'});
        const source = '材料🙂'.repeat(3000);
        const large = await f.content.publish(source);
        const result = await effect.execute({...request, args: {ref: large, offset: 4}, maxOutputBytes: 1024}, context);
        const page = JSON.parse(result.output);
        expect(page.text).toBe(source.slice(4, page.nextOffset));
        expect(page.nextOffset).toBeGreaterThan(4);
        expect(result.contentRef).toBeUndefined();
        f.blobs.set(ref.id, 'tampered content');
        await expect(effect.execute({...request, args: {ref}}, context)).rejects.toThrow('missing or corrupt');
    });
});

it('counts the prepared v2 window and skill policies at dispatch', async () => {
    const {service, context} = fixture();
    const prepared = await service.prepare({contextId:'t',operationId:'p',request:{stream:false},
        messages:[{role:'system',content:'policy'}, {role:'system',content:'private',tags:['context-skill-policy']},
            {role:'user',content:'objective'}]});
    const emit = vi.fn();
    const llm = new LlmChatEffectAdapter({chat: async () => ({choices:[]})} as never);
    const effect = new ContextLlmEffect(async () => service, llm);
    await effect.execute({cursor:prepared.cursor, resourceHandleId:'llm', connectionId:'c'}, {...context,emit});
    const usage = emit.mock.calls.find(([event]) => event.type === 'context.usage')![0].payload;
    for (const key of ['systemPrompt','skills','currentInput','remainingTokens']) expect(usage[key]).toBeGreaterThan(0);
    expect(JSON.stringify(usage)).not.toContain('private');
});
