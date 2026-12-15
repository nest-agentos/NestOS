import {randomUUID} from 'node:crypto';
import {RelayError} from './https.mjs';

const maxLine = 32 * 1024;
const decoder = new TextDecoder('utf-8', {fatal: true});
const fields = new Set(['jsonrpc', 'id', 'method', 'params']);
const controls = new Set(['operation_status', 'operation_cancel']);

// Drain oversized lines without buffering the entire input or losing the next request.
async function* lines(input) {
    const buffer = Buffer.alloc(maxLine);
    let length = 0;
    for await (const chunk of input) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        let start = 0;
        while (start < bytes.length) {
            const newline = bytes.indexOf(10, start);
            const end = newline === -1 ? bytes.length : newline;
            if (length + end - start <= maxLine) bytes.copy(buffer, length, start, end);
            length = Math.min(maxLine + 1, length + end - start);
            if (newline === -1) break;
            if (length) yield length > maxLine ? null : buffer.subarray(0, length);
            length = 0;
            start = end + 1;
        }
    }
    if (length) yield length > maxLine ? null : buffer.subarray(0, length);
}

function validId(rpc) {
    if (rpc.id === undefined) return rpc.method.startsWith('notifications/');
    return Number.isSafeInteger(rpc.id) || (typeof rpc.id === 'string' && rpc.id.length <= 128);
}

function valid(rpc) {
    if (rpc?.jsonrpc !== '2.0' || typeof rpc.method !== 'string' || !rpc.method) return false;
    if (Object.keys(rpc).some(key => !fields.has(key))) return false;
    if (rpc.params !== undefined && (!rpc.params || typeof rpc.params !== 'object' || Array.isArray(rpc.params))) return false;
    return validId(rpc);
}

function parse(line) {
    if (line === null) return {failure: 'MCP_REQUEST_TOO_LARGE'};
    try {
        const body = decoder.decode(line);
        const rpc = JSON.parse(body);
        return valid(rpc) ? {rpc, body} : {failure: 'MCP_INVALID_REQUEST'};
    } catch {
        return {failure: 'MCP_PARSE_ERROR'};
    }
}

function networkCode(error) {
    if (error instanceof RelayError) return error.message;
    const safe = ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'ERR_TLS_CERT_ALTNAME_INVALID',
        'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN'];
    return safe.includes(error?.code) ? error.code : 'MCP_TRANSPORT_ERROR';
}

const failure = (id, code, message) => ({jsonrpc: '2.0', id, error: {code, message}});

function diagnostic(log) {
    const operationId = randomUUID(), started = performance.now();
    return (stage, code) => log({
        operation: 'mcp.stdio', operationId, stage, result: code ? 'failure' : 'success', code,
        durationMs: Math.round(performance.now() - started),
    });
}

async function dispatch({rpc, body}, forward, send, report) {
    let reply, code;
    try {
        reply = await forward(rpc, body);
        if (reply?.error || reply?.result?.isError) code = 'MCP_OPERATION_FAILED';
    } catch (cause) {
        code = networkCode(cause);
        if (rpc.id !== undefined) reply = failure(rpc.id, -32000, code);
    }
    await report('forward', code);
    if (reply) await send(reply);
}

function overloaded(rpc, count) {
    const control = rpc.method === 'tools/call' && controls.has(rpc.params?.name);
    return count >= (control ? 8 : 6);
}

export async function relay(input, forward, send, log) {
    const active = new Set();
    for await (const line of lines(input)) {
        const report = diagnostic(log);
        const message = parse(line);
        if (message.failure) {
            const code = message.failure === 'MCP_PARSE_ERROR' ? -32700 : -32600;
            await report('parse', message.failure);
            await send(failure(null, code, message.failure));
        } else if (overloaded(message.rpc, active.size)) {
            await report('admit', 'MCP_RELAY_BUSY');
            if (message.rpc.id !== undefined) await send(failure(message.rpc.id, -32001, 'MCP_RELAY_BUSY'));
        } else {
            const task = dispatch(message, forward, send, report).finally(() => active.delete(task));
            active.add(task);
        }
    }
    await Promise.all(active);
}
