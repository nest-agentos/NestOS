import {loadavg} from 'node:os';
import {expect, it, vi} from 'vitest';
import {workspaceRoot} from '@nestos/app-contracts';
import {SessionCommand} from '@nestos/llm-session/contracts';
import {textRuntime} from './helpers/text-runtime';

const queryTool = 'superadmin_query_mail', readTool = 'superadmin_read_mail_body';
const scope = '^Mail acceptance$';
const previewBody = Array.from({length: 10}, (_, i) => `Preview line ${i + 1}\n`).join('');
const tail = 'Tail evidence outside the preview';

it('runs mail counts, preview, and full body through real managed conversations and their Kernel tools', async () => {
    const fixture = await textRuntime();
    const {runtime, fetch} = fixture;
    try {
        const files = await runtime.vfs.openFileSystem(workspaceRoot('emails'));
        await files.driver.createFile({parentPath: '/source', name: 'sample.email', recursive: true,
            content: 'Subject: Mail acceptance\n\n' + previewBody + tail});
        const {sessionId} = await runtime.superadmin!.createSessionDraft({title: 'Mail acceptance'});
        await runtime.commandBus.execute(SessionCommand.Bind, {sessionId});
        await runTurn(fixture, sessionId, 1, '这封邮件有几封匹配？', 'cold');
        await runTurn(fixture, sessionId, 2, '看看这封邮件正文开头', 'warm');
        await runTurn(fixture, sessionId, 3, '读取这封邮件的完整正文', 'warm');
        await runTurn(fixture, sessionId, 4, '再次统计邮件数量', 'warm');
        expect(fetch.mock.calls).toHaveLength(10);
    } finally {await fixture.close();}
}, 20_000);

async function runTurn(fixture: Awaited<ReturnType<typeof textRuntime>>, sessionId: string, count: number, text: string, temperature: string) {
    const {runtime, fetch} = fixture, started = performance.now(), before = fetch.mock.calls.length;
    let exchange = 0;
    fetch.mockImplementation(async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as ModelRequest;
        return completion(request, scriptedTurn(request, count, ++exchange));
    });
    await runtime.commandBus.execute(SessionCommand.Send, {text, files: [], agentId: 'default'});
    await vi.waitFor(async () => {
        const {rounds} = await runtime.sessionRepository.readHistoryChain(sessionId);
        expect(rounds.filter(round => round.status === 'completed')).toHaveLength(count);
    }, {timeout: 4000, interval: 30});
    const elapsed = Math.round(performance.now() - started);
    expect(elapsed).toBeLessThan(5000);
    expect(fetch.mock.calls.length - before).toBe(count === 1 || count === 4 ? 2 : 3);
    console.info(JSON.stringify({operation: 'superadmin.mail.runtime', temperature, messages: 1, durationMs: elapsed,
        logicalAppCalls: 1, httpTransport: 0, modelFixtureExchanges: exchange, load1m: loadavg()[0]}));
}

interface ModelRequest {stream?: boolean; messages: Array<{role: string; content: string}>; tools?: Array<{function: {name: string}}>;}
function scriptedTurn(request: ModelRequest, turn: number, exchange: number) {
    if (exchange === 1) {
        expect(JSON.stringify(request.messages)).not.toContain(tail);
        expect(JSON.stringify(request.messages)).not.toContain('Preview line 10');
        expect(request.tools?.some(tool => tool.function.name === readTool)).toBe(true);
        return call(queryTool, {mode: turn === 1 || turn === 4 ? 'summary' : 'messages', subjectPattern: scope});
    }
    const output = JSON.parse(request.messages.filter(message => message.role === 'tool').at(-1)!.content);
    if (turn === 1 || turn === 4) {
        expect(output).toMatchObject({status: 'ok', matchingMessages: 1});
        return '邮件计数完成';
    }
    if (exchange === 2) return call(readTool, {ref: output.items[0].ref, ...(turn === 3 ? {mode: 'full'} : {})});
    expect(output.body).toBe(turn === 2 ? previewBody : previewBody + tail);
    expect(output.hasMore).toBe(turn === 2);
    return '邮件核对完成';
}

function call(name: string, args: object) {
    return {id: 'test-' + name, type: 'function', function: {name, arguments: JSON.stringify(args)}};
}

function completion(request: ModelRequest, reply: string | ReturnType<typeof call>) {
    const text = typeof reply === 'string', finish = text ? 'stop' : 'tool_calls';
    const message = {role: 'assistant', ...(text ? {content: reply} : {tool_calls: [reply]})};
    if (!request.stream) return Response.json({id: 'model-test', choices: [{index: 0, message, finish_reason: finish}]});
    const delta = text ? message : {...message, tool_calls: [{...reply, index: 0}]};
    const chunk = (value: object, reason: string | null) =>
        `data: ${JSON.stringify({id: 'model-test', choices: [{index: 0, delta: value, finish_reason: reason}]})}\n\n`;
    return new Response(chunk(delta, null) + chunk({}, finish) + 'data: [DONE]\n\n', {headers: {'content-type': 'text/event-stream'}});
}
