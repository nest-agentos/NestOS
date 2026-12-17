import {ToolWorkerPool} from './pool';

type Window = {next:number; failures:number; code?:string};
type Slot = {pool: ToolWorkerPool; pending: number; window: Window};
const servers = new Map<string, Slot>();

function slotFor(host: string) {
    if (typeof host !== 'string' || !/^[a-z0-9._:-]{1,253}$/.test(host)) throw Error('TOOL_SERVER_INVALID');
    if (servers.size > 256) for (const [key, slot] of servers) {
        if (!slot.pending && slot.window.next <= Date.now()) servers.delete(key);
    }
    const slot = servers.get(host) ?? {pool:new ToolWorkerPool(1),pending:0,window:{next:0,failures:0}};
    servers.set(host,slot);
    return slot;
}

function bounded(value:Window): Window {
    const next = Number.isSafeInteger(value?.next) ? Math.min(value.next,Date.now()+86400000) : Date.now();
    const failures = Number.isSafeInteger(value?.failures) ? Math.max(0, Math.min(20,value.failures)) : 0;
    const code = typeof value?.code === 'string' && /^[A-Z0-9_]{1,75}$/.test(value.code) ? value.code : undefined;
    return {next, failures, code};
}

/** A worker owns at most one live request. On exit, release it even when its IPC peer crashed. */
export function serverSlots(parent?:AbortSignal) {
    const stop = new AbortController();
    const signal = parent ? AbortSignal.any([stop.signal,parent]) : stop.signal;
    let held: Slot | undefined, unlock: (()=>void) | undefined;
    function releaseServer(value:Window) {
        if (!held || !unlock) return;
        held.window = bounded(value);
        held.pending--;
        held = undefined;
        unlock();
        unlock = undefined;
    }
    async function acquireServer(host:string) {
        if (held) throw Error('TOOL_SERVER_BUSY');
        const slot = held = slotFor(host);
        slot.pending++;
        try {
            const release = await slot.pool.acquire(signal);
            if (signal.aborted) {release(); throw signal.reason;}
            unlock = release;
        }
        catch (error) {slot.pending--; held = undefined; throw error;}
        return {...slot.window};
    }
    return {acquireServer, releaseServer: async (value:Window) => releaseServer(value),
        close() {stop.abort(); if (held) releaseServer(held.window);}};
}
