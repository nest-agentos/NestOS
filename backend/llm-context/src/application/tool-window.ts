import type {ChatMessage} from '../domain/message';
import type {ContextPrepareInput, ContextServicePorts, WindowSelection} from '../domain/durable';
import {ContextError, measureContext} from '../window/engine';
import {projectPages, omitRepeatedPages} from './read-page';

type Select = (messages: ChatMessage[]) => WindowSelection;
type Result = ChatMessage & {role: 'tool'; content: string};
const isResult = (m: ChatMessage): m is Result => m.role === 'tool' && typeof m.content === 'string';

function original(input: ContextPrepareInput, message: ChatMessage) {
    const id = message.tool_call_id;
    return id && input.toolOutputs && Object.hasOwn(input.toolOutputs, id) ? input.toolOutputs[id] : undefined;
}

async function restoreResults(ports: ContextServicePorts, input: ContextPrepareInput) {
    if (!input.toolOutputs || input.policy?.maxToolOutputBytes) return input.messages;
    return Promise.all(input.messages.map(async message => {
        const ref = isResult(message) && original(input, message);
        return ref ? {...message, content: await ports.content.read(ref)} : message;
    }));
}

function trySelect(select: Select, messages: ChatMessage[]) {
    try { return select(messages); }
    catch (error) {
        if (!(error instanceof ContextError) || error.code !== 'CONTEXT_REQUIRED_INPUT_TOO_LARGE') throw error;
    }
}

export async function selectToolWindow(ports: ContextServicePorts, input: ContextPrepareInput, select: Select, prior: ChatMessage[]) {
    const tools = input.request.tools as Array<{function?: {name?: string}}> | undefined;
    const refs = Object.values(input.toolOutputs ?? {});
    if (!input.messages.some(isResult) || !Array.isArray(tools) || !tools.some(t => t.function?.name === 'context_read'))
        return {selection: select(input.messages), refs};
    const messages = await restoreResults(ports, input);
    const budget = measureContext(ports.engine!, {...input.request, messages: []}, input.policy);
    const available = Math.max(0, budget.maxInputTokens - budget.inputTokens);
    // Only retrieval pages share a page budget. Original results use the full request window.
    const pageLimit = Math.floor(budget.maxInputTokens / 4 / messages.filter(isResult).length);
    const limited = projectPages(messages, pageLimit);
    const unique = limited === messages ? limited : omitRepeatedPages(prior, limited);
    if (unique !== limited) {
        const reduced = trySelect(select, unique);
        if (reduced && !reduced.removed.length) return {selection: reduced, refs};
    }
    const full = trySelect(select, limited);
    if (full) return {selection: full, refs};
    const pages = new Set(limited.filter((m, i) => m !== messages[i]));
    return summarizeResults(ports, input, limited, select, available, pages);
}

async function summarizeResults(ports: ContextServicePorts, input: ContextPrepareInput, messages: ChatMessage[],
    select: Select, available: number, pages: Set<ChatMessage>) {
    const results = messages.filter(isResult).filter(m => !pages.has(m));
    const refs = await Promise.all(results.map(m => original(input, m) ?? ports.content.publish(m.content, 'text/plain')));
    const notices = new Map(results.map((m, i) => [m, `[Original output: context_read ref=${JSON.stringify(refs[i])}]`]));
    const render = (summary: string) => messages.map(m => {
        if (pages.has(m)) return {...m, content:'[Page too large. Use the same ref and offset with a smaller limit.]'};
        if (!isResult(m)) return m;
        const prefix = m === results[0] && summary ? `[Derived batch summary]\n${summary}\n` : '';
        return {...m, content: prefix + notices.get(m)};
    });
    const fallback = select(render(''));
    const strategy = input.policy?.strategy;
    if (!results.length || !ports.summarize || (strategy && strategy !== 'summary-tail') || input.policy?.maxToolOutputBytes)
        return {selection: fallback, refs};
    const tokens = Math.min(input.policy?.summaryTokens ?? 1024, Math.floor(available / 8));
    if (!tokens) return {selection: fallback, refs};
    const summary = await summarizeChunks(ports, input, results, tokens);
    const selection = trySelect(select, render(summary)) ?? fallback;
    if (selection !== fallback) selection.explanation.summarizedToolOutputs = results.length;
    return {selection, refs};
}

async function summarizeChunks(ports: ContextServicePorts, input: ContextPrepareInput, results: Result[], tokens: number) {
    let summary = '';
    const source = results.map(m => `Tool call ${m.tool_call_id}\n${m.content}`).join('\n\n');
    for (let offset = 0; offset < source.length;) {
        const chunk = summaryChunk(ports, input, source, offset, summary);
        summary = await ports.summarize!(chunk.messages, tokens);
        if (!summary.trim() || new TextEncoder().encode(summary).length > tokens * 4)
            throw new ContextError('CONTEXT_COMPACTION_NO_PROGRESS', 'Tool summary is empty or exceeds its output budget');
        offset = chunk.end;
    }
    return summary;
}

function summaryChunk(ports: ContextServicePorts, input: ContextPrepareInput, source: string, offset: number, prior: string) {
    const engine = ports.engine!;
    const {maxInputTokens} = measureContext(engine, {messages: []}, input.policy);
    let end = Math.min(offset + maxInputTokens, source.length);
    while (end > offset) {
        if (end < source.length && /[\uD800-\uDBFF]/.test(source[end - 1])) end--;
        if (end <= offset) break;
        const messages: ChatMessage[] = [{role: 'user', content: source.slice(offset, end)}];
        if (prior) messages.unshift({role: 'user', content: 'Previous partial summary:\n' + prior});
        const request = {messages: [{role: 'user', content: JSON.stringify(messages)}]};
        if (measureContext(engine, request, input.policy).inputTokens <= maxInputTokens * 0.9) return {messages, end};
        end = offset + Math.floor((end - offset) / 2);
    }
    throw new ContextError('CONTEXT_REQUIRED_INPUT_TOO_LARGE', 'Tool summary cannot fit the input window');
}
