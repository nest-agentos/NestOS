import { describe, expect, it } from 'vitest';
import { createContextContentStore, contextKey } from '../content/store';
import { createContextService } from './service';
import { createContextEngine } from '../window/engine';
import type { ContextPrepareInput, PreparedContext } from '../domain/durable';

function fixture() {
    const blobs = new Map<string, string>();
    const records = new Map<string, { version: number; value: unknown }>();
    const content = createContextContentStore({ get: async id => blobs.get(id) ?? null,
        putIfAbsent: async (id, value) => { if (!blobs.has(id)) blobs.set(id, value); } });
    const service = () => createContextService({ content, records: { get: async key => records.get(key)?.value },
        summarize: async () => 'Preserve the original goal; inspect the remaining errors.' });
    const commit = (prepared: PreparedContext) => {
        for (const write of prepared.writes) {
            if ((records.get(write.key)?.version ?? null) !== write.expectedVersion) throw new Error('CAS conflict');
        }
        for (const write of prepared.writes) records.set(write.key, { value: write.value, version: (records.get(write.key)?.version ?? 0) + 1 });
    };
    return { blobs, content, records, service, commit };
}
const initial: ContextPrepareInput = { contextId: 'task', operationId: 'prepare-1',
    request: { model: 'test', tools: [] }, messages: [{ role: 'system', content: 'Keep rules' }, { role: 'user', content: 'Original goal' }] };

describe('durable context', () => {
    it('rejects live attachment data before any content publication', async () => {
        const f = fixture();
        await expect(f.service().prepare({ ...initial, messages: [{ role: 'user', content: 'image',
            attachments: [{ type: 'image', source: new ArrayBuffer(8) }] }] })).rejects.toThrow('resolve live attachments');
        expect(f.blobs.size).toBe(0);
    });
    it('publishes immutable requests before head commit and restores identical bytes after restart', async () => {
        const f = fixture();
        const result = await f.service().prepare(initial);
        expect(await f.service().inspect('task')).toBeNull();
        f.commit(result);
        const restored = await f.service().request(result.cursor);
        expect(restored.request.messages.map(({ tags: _tags, ...message }) => message)).toEqual(initial.messages);
        expect((await f.service().prepare(initial)).writes).toEqual([]);
        await expect(f.service().prepare({ ...initial, messages: [{ role: 'user', content: 'changed' }] })).rejects.toThrow('identity was reused');
        expect((await f.service().inspect('task'))?.digest).toBe(restored.digest);
    });

    it('rejects stale candidates without advancing head or publishing receipts', async () => {
        const f = fixture(); const first = await f.service().prepare(initial); f.commit(first);
        const next = { ...initial, previous: first.cursor, messages: [{ role: 'assistant' as const, content: 'progress' }] };
        const left = await f.service().prepare({ ...next, operationId: 'left' });
        const right = await f.service().prepare({ ...next, operationId: 'right' });
        f.commit(left);
        expect(() => f.commit(right)).toThrow('CAS conflict');
        expect(f.records.has(contextKey('task', 'receipt/right'))).toBe(false);
        expect((await f.service().inspect('task'))?.revision).toBe(2);
    });

    it('keeps source history retrievable across three window rotations', async () => {
        const f = fixture(); let current = await f.service().prepare(initial); f.commit(current);
        for (let i = 0; i < 3; i++) {
            current = await f.service().prepare({ ...initial, operationId: `next-${i}`, previous: current.cursor,
                policy: { maxMessages: 2, keepRecent: 1, strategy: 'summary-tail' },
                messages: [{ role: 'assistant', content: `evidence-${i}` }, { role: 'user', content: `follow-up-${i}` }] });
            f.commit(current);
        }
        const view = await f.service().inspect('task');
        expect(view?.generation).toBe(3);
        expect(view?.request.messages.some(message => message.content === 'Keep rules')).toBe(true);
        expect(view?.request.messages.at(-1)?.content).toBe('follow-up-2');
        expect(view?.request.messages.some(message => message.content === 'Original goal')).toBe(true);
        expect(view?.notes?.revision).toBe(3);
        const history = await f.service().history('task', { query: 'Original goal' });
        expect(history.items[0].message.content).toBe('Original goal');
    });

    it('requires evidence and a matching revision for checkpoint reset', async () => {
        const f = fixture(); const first = await f.service().prepare(initial); f.commit(first);
        const old = await f.service().request(first.cursor);
        const next = { ...initial, operationId: 'reset', previous: first.cursor,
            messages: [{ role: 'assistant' as const, content: 'progress' }],
            notes: { revision: 1, basedOnRevision: 0, text: 'Continue inspecting', evidence: [old.history] } };
        await expect(f.service().prepare(next)).rejects.toThrow('current notes');
        const valid = await f.service().prepare({ ...next, notes: { ...next.notes, basedOnRevision: 1 } });
        f.commit(valid);
        expect((await f.service().inspect('task'))?.explanation.strategy).toBe('checkpoint-reset');
    });

    it('externalizes Unicode output without exceeding the byte bound and verifies content on read', async () => {
        const f = fixture(); const original = '证据🙂'.repeat(1_000_000);
        const result = await f.service().admitOutput(original, 1024);
        expect(new TextEncoder().encode(result.output).length).toBeLessThanOrEqual(1024);
        expect(await f.content.read(result.contentRef!)).toBe(original);
        const second = await f.service().admitOutput(original, 1024);
        expect(second.contentRef).toEqual(result.contentRef);
        expect(f.blobs.size).toBe(1);
        f.blobs.set(result.contentRef!.id, 'corrupt');
        await expect(f.service().read(result.contentRef!)).rejects.toThrow('missing or corrupt');
    });

    it('delivers a 33 KB result inline when the full request fits, including its schemas and history', async () => {
        const f = fixture(), service = f.service();
        const text = '信'.repeat(11087);
        const result = await service.admitOutput(text);
        expect(result).toEqual({output:text});
        const first = await service.prepare({...initial, messages:[...initial.messages, {role:'assistant',content:'x'.repeat(9500)}]});
        f.commit(first);
        const next = await service.prepare({...initial, operationId:'result', previous:first.cursor,
            request:{tools:[{function:{name:'context_read',description:'x'.repeat(10000)}}]},
            messages:[{role:'assistant', content:'', tool_calls:[{id:'a',type:'function',function:{name:'batch',arguments:'{}'}}]},
                {role:'tool', tool_call_id:'a', content:result.output}]});
        const snapshot = await service.request(next.cursor);
        expect(snapshot.request.messages.at(-1)?.content).toBe(text);
        expect(snapshot.toolOutputRefs).toBeUndefined();
        expect(snapshot.explanation.strategy).toBe('retain');
    });

    it('uses the original reference once for oversized results and respects explicit preview limits', async () => {
        const f = fixture(), service = f.service();
        const text = '文'.repeat(35000);
        for (const maxToolOutputBytes of [undefined, 2048]) {
            const {output,contentRef} = await service.admitOutput(text, maxToolOutputBytes);
            const next = await service.prepare({...initial, operationId:String(maxToolOutputBytes),
                policy:{maxMessages:100,maxToolOutputBytes}, toolOutputs:{a:contentRef!},
                request:{tools:[{function:{name:'context_read'}}]},
                messages:[...initial.messages,{role:'assistant',content:'',tool_calls:[
                    {id:'a',type:'function',function:{name:'batch',arguments:'{}'}}]},
                    {role:'tool',tool_call_id:'a',content:output}]});
            const snapshot = await service.request(next.cursor);
            expect(snapshot.toolOutputRefs).toEqual([contentRef]);
            expect(await f.content.read(contentRef!)).toBe(text);
            const modelText = String(snapshot.request.messages.at(-1)?.content);
            if (maxToolOutputBytes) expect(modelText).toBe(output);
            else expect(modelText).toContain('Derived batch summary');
        }
    });

    it('bounds a batch of individually small tool results while retaining the original exchange', async () => {
        const f = fixture(), service = f.service();
        const names = Array.from({length: 10}, (_, i) => `call-${i}`);
        const outputs = names.map(name => ({role: 'tool' as const, tool_call_id: name, content: '邮件🙂'.repeat(700)}));
        const messages: ContextPrepareInput['messages'] = [...initial.messages, {role: 'assistant', content: '',
            tool_calls: names.map(id => ({id, type: 'function', function: {name: 'find', arguments: '{}'}}))}, ...outputs];
        const result = await service.prepare({...initial, messages, request: {tools: [{function: {name: 'context_read'}}]}});
        f.commit(result);
        const snapshot = await service.request(result.cursor);
        const projected = snapshot.request.messages.filter(message => message.role === 'tool');
        expect(projected.map(message => message.tool_call_id)).toEqual(names);
        expect(projected.every(message => String(message.content).includes('context_read'))).toBe(true);
        expect(snapshot.explanation.externalizedToolOutputs).toBe(names.length);
        expect(snapshot.explanation.summarizedToolOutputs).toBe(names.length);
        expect(projected[0].content).toContain('Derived batch summary');
        expect(await f.content.read(snapshot.toolOutputRefs![0])).toBe(outputs[0].content);
        expect(await f.content.read(snapshot.history)).toContain(outputs[0].content);
    });

    it('summarizes only on overflow and retains the complete latest exchange', async () => {
        const f = fixture(), service = f.service();
        const first = await service.prepare({...initial, messages: [...initial.messages, {role: 'assistant', content: 'old'.repeat(3200)}]});
        f.commit(first);
        expect((await service.request(first.cursor)).notes).toBeNull();
        const next: ContextPrepareInput = {...initial, previous: first.cursor, operationId: 'auto',
            policy: {maxMessages: 100, maxInputTokens: 11000}, messages: [
                {role: 'assistant', content: '', tool_calls: [{id: 'a', type: 'function', function: {name: 'read', arguments: '{}'}}]},
                {role: 'tool', tool_call_id: 'a', content: 'new'.repeat(600)}]};
        const auto = await service.prepare(next);
        expect(auto.explanation.strategy).toBe('summary-tail');
        const snapshot = await service.request(auto.cursor);
        expect(snapshot.notes?.revision).toBe(1);
        expect(snapshot.request.messages.slice(-2)).toEqual(next.messages);
        expect(snapshot.request.messages.some(m => m.content === 'Original goal')).toBe(true);
        const manual = await service.prepare({...next, operationId: 'manual', policy: {...next.policy!, strategy: 'prune'}});
        expect(manual.explanation.strategy).toBe('prune');
        expect((await service.request(manual.cursor)).notes).toBeNull();
    });

    it('leaves room after automatic compaction so the next exchange needs no second summary', async () => {
        const f = fixture(), service = f.service();
        let previous: PreparedContext['cursor'] | undefined;
        const rotations = [];
        for (let i = 0; i < 9; i++) {
            const step: PreparedContext = await service.prepare({...initial, previous, operationId: String(i),
                policy: {maxMessages: 100, maxInputTokens: 16000, summaryTokens: 100},
                messages: [...(i ? [] : initial.messages), {role: 'assistant', content: 'x'.repeat(2000)}]});
            f.commit(step);
            previous = step.cursor;
            if (step.explanation.strategy === 'summary-tail') rotations.push(i);
        }
        expect(rotations).toEqual([7]);
    });

    it('projects parallel reads as raw text with an offset into each original, without nested references', async () => {
        const f = fixture(), service = f.service(), names = ['a','b','c','d'];
        const text = JSON.stringify({data: '邮件🙂'.repeat(2000)});
        const output = JSON.stringify({text, nextOffset: null});
        const messages: ContextPrepareInput['messages'] = [...initial.messages, {role: 'assistant', content: '',
            tool_calls: names.map(id => ({id, type: 'function', function: {name: 'context_read', arguments: '{"offset":20}'}}))},
            ...names.map(id => ({role: 'tool' as const, tool_call_id: id, content: output}))];
        const result = await service.prepare({...initial, messages, request: {tools: [{function: {name: 'context_read'}}]}});
        const snapshot = await service.request(result.cursor);
        expect(snapshot.toolOutputRefs).toBeUndefined();
        for (const message of snapshot.request.messages.slice(-4)) {
            const [,offset,body] = /^\[context_read nextOffset=(\d+)\]\n(.*)$/.exec(String(message.content))!;
            expect(body).toBe(text.slice(0, Number(offset) - 20));
            expect(body.startsWith('{"data":')).toBe(true);
        }
        expect(JSON.parse(await f.content.read(snapshot.history)).messages.at(-1).content).toBe(output);
    });

    it('omits a repeated range only while the preceding original is still visible', async () => {
        const f = fixture(), service = f.service();
        const request = {tools:[{function:{name:'context_read'}}]};
        const page = (id:string, offset:number): ContextPrepareInput['messages'] => [
            {role:'assistant',content:'',tool_calls:[{id,type:'function',function:{name:'context_read',
                arguments:JSON.stringify({ref:{id:'original'},offset})}}]},
            {role:'tool',tool_call_id:id,content:JSON.stringify({text:'evidence'.slice(offset), nextOffset:null})}];
        const first = await service.prepare({...initial,request,messages:[...initial.messages,...page('first',0)]});
        f.commit(first);
        const next = {...initial,request,previous:first.cursor,operationId:'repeat',messages:page('second',2)};
        const visible = await service.prepare(next);
        expect((await service.request(visible.cursor)).request.messages.at(-1)?.content).toContain('already visible');
        const pruned = await service.prepare({...next,policy:{maxMessages:2,keepRecent:1,strategy:'prune'}});
        expect((await service.request(pruned.cursor)).request.messages.at(-1)?.content).toContain('idence');
    });

    it('archives a large final answer without making it the next model request', async () => {
        const f = fixture(); const first = await f.service().prepare(initial); f.commit(first);
        const final = await f.service().prepare({ ...initial, previous: first.cursor, operationId: 'final', archiveOnly: true,
            messages: [{ role: 'assistant', content: 'answer'.repeat(100_000) }] });
        f.commit(final);
        expect((await f.service().inspect('task'))?.request).toEqual((await f.service().request(first.cursor)).request);
        expect((await f.service().history('task', { query: 'answer' })).items).toHaveLength(1);
    });

    it('counts schemas and retains complete tool groups and developer rules', () => {
        const engine = createContextEngine();
        const messages = [{ role: 'developer' as const, content: 'policy' }, { role: 'user' as const, content: 'goal' },
            { role: 'assistant' as const, content: '', tool_calls: [{ id: 'c', type: 'function' as const, function: { name: 'read', arguments: '{}' } }] },
            { role: 'tool' as const, tool_call_id: 'c', content: 'result' }];
        expect(engine.select(messages, {}, { maxMessages: 1 }).messages).toEqual(messages);
        expect(() => engine.select(messages, { tools: ['x'.repeat(5000)] }, { maxMessages: 2, maxInputTokens: 500 })).toThrow('Required context');
        expect(() => engine.select(messages.slice(0, -1), {})).toThrow('missing results');
    });
});
