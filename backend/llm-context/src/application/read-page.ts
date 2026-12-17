import type {ChatMessage} from '../domain/message';
import {ContextError} from '../window/engine';

type Page = {text: string; nextOffset: number | null};
const encoder = new TextEncoder();

// Advance within the original content, never within a serialized page of it.
function fitPage(page: Page, offset: number, limit: number, render: (value: Page) => string, wire = false) {
    let length = page.text.length;
    while (length > 0) {
        const full = length === page.text.length;
        const value = render(full ? page : {text: page.text.slice(0, length), nextOffset: offset + length});
        if (encoder.encode(wire ? JSON.stringify(value) : value).length <= limit) return value;
        length = Math.floor(length / 2);
        if (/[\uD800-\uDBFF]/.test(page.text.charAt(length - 1))) length--;
    }
    if (!page.text.length) return render(page);
    throw new ContextError('CONTEXT_INVALID_LIMIT', 'Context read budget cannot fit a character');
}

export function encodePage(page: Page, offset: number, limit: number) {
    return fitPage(page, offset, limit, value => JSON.stringify(value));
}

export function projectPages(messages: ChatMessage[], limit: number) {
    const offsets = new Map<string, number>();
    for (const message of messages) {
        if (message.role !== 'assistant') continue;
        for (const call of message.tool_calls ?? []) {
            if (call.function?.name !== 'context_read') continue;
            try { offsets.set(call.id, JSON.parse(call.function.arguments).offset ?? 0); }
            catch { continue; }
        }
    }
    if (!offsets.size || limit < 128) return messages;
    return messages.map(message => {
        const offset = message.role === 'tool' && offsets.get(message.tool_call_id ?? '');
        if (typeof offset !== 'number' || typeof message.content !== 'string') return message;
        let page: Page;
        try { page = JSON.parse(message.content); } catch { return message; }
        if (typeof page?.text !== 'string' || !(page.nextOffset === null || Number.isSafeInteger(page.nextOffset))) return message;
        const rendered = fitPage(page, offset, limit, value =>
            `[context_read nextOffset=${value.nextOffset}]\n${value.text}`, true);
        return {...message, content: rendered};
    });
}

function readRanges(messages: ChatMessage[]) {
    const calls = new Map<string, {ref: string; start: number}>();
    const ranges = [];
    for (const message of messages) {
        for (const call of message.tool_calls ?? []) {
            if (call.function?.name !== 'context_read') continue;
            try {
                const args = JSON.parse(call.function.arguments);
                if (args.ref?.id) calls.set(call.id, {ref: args.ref.id, start: args.offset ?? 0});
            } catch { continue; }
        }
        if (message.role !== 'tool' || typeof message.content !== 'string') continue;
        const call = calls.get(message.tool_call_id ?? '');
        const match = /^\[context_read nextOffset=(\d+|null)\]\n/.exec(message.content);
        if (call && match) ranges.push({...call, message, body:message.content.slice(match[0].length), next:match[1]});
    }
    return ranges;
}

// Use a reminder only if the exact evidence remains visible after window selection.
export function omitRepeatedPages(prior: ChatMessage[], incoming: ChatMessage[]) {
    const available = readRanges(prior);
    const replacements = new Map<ChatMessage, string>();
    for (const page of readRanges(incoming)) {
        const seen = available.find(previous => previous.ref === page.ref && previous.start <= page.start
            && previous.body.startsWith(page.body, page.start - previous.start));
        if (seen && page.body.length) replacements.set(page.message,
            `[Range already visible in tool call ${seen.message.tool_call_id}. Use that evidence. nextOffset=${seen.next}]`);
    }
    if (!replacements.size) return incoming;
    return incoming.map(m => replacements.has(m) ? {...m, content: replacements.get(m)!} : m);
}
