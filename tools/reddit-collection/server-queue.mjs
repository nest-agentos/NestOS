import {setTimeout as delay} from 'node:timers/promises';

export const blocked = code => /(?:HTTP_(?:403|429)|POST_BLOCKED|PAGE_BLOCKED)$/.test(code ?? '');

export function serverQueue(now = Date.now, sleep = delay) {
    const servers = new Map();
    return async (url, signal, request, progress) => {
        const key = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
        const state = servers.get(key) ?? {next: 0, failures: 0};
        servers.set(key, state);
        state.pending = (state.pending ?? 0) + 1;
        const prior = state.tail;
        let release;
        state.tail = new Promise(resolve => {release = resolve;});
        try {
            await prior;
            signal?.throwIfAborted();
            return await run(state, now, sleep, signal, request, progress);
        } finally {
            state.pending--;
            release();
            if (servers.size > 256) for (const [host, slot] of servers) {
                if (!slot.pending && slot.next <= now() && !slot.failures) servers.delete(host);
            }
        }
    };
}

async function run(state, now, sleep, signal, request, progress) {
    const wait = state.next - now();
    if (wait > 0) {
        await progress?.(state.next, !!state.failures);
        if (state.failures) throw Object.assign(new Error(state.code), {code: state.code, retryAt: state.next});
        await sleep(Math.max(0, state.next - now()), undefined, {signal});
    }
    signal?.throwIfAborted();
    try {
        const result = await request();
        state.failures = 0;
        return result;
    } catch (error) {
        if (blocked(error.code)) {
            state.code = error.code;
            const backoff = error.code.endsWith('429') ? Math.min(3600000, 60000 * 2 ** state.failures++) : 3600000;
            state.failures ||= 1;
            state.next = Math.max(now() + backoff, error.retryAt || 0);
            error.retryAt = state.next;
            await progress?.(state.next, true);
        }
        throw error;
    } finally {
        state.next = Math.max(state.next, now() + 3000 + Math.floor(Math.random() * 2001));
    }
}

// Share lanes between loaded versions in this host, without storing URLs, credentials or user data.
const symbol = Symbol.for('nestos.collection.servers.v1');
export const schedule = globalThis[symbol] ??= serverQueue();

export function requestScheduler(context) {
    if (!context?.acquireServer || !context.releaseServer) return schedule;
    return async (url, signal, request, progress) => {
        const host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
        const state = await context.acquireServer(host);
        try {return await run(state, Date.now, delay, signal, request, progress);}
        finally {await context.releaseServer(state);}
    };
}

export function retryAt(value) {
    if (!value) return;
    const time = /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
    if (Number.isSafeInteger(time)) return time;
}
