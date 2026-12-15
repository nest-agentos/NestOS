import {request as httpsRequest} from 'node:https';

const maxResponse = 1024 * 1024;
const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const decoder = new TextDecoder('utf-8', {fatal: true});

export class RelayError extends Error {}

function options({hostname, port, secureContext, token}, size, version) {
    return {
        protocol: 'https:', hostname, port, path: '/api/mcp', method: 'POST',
        agent: false, secureContext, rejectUnauthorized: true,
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': size,
            Accept: 'application/json, text/event-stream',
            Authorization: 'Bearer ' + token,
            ...(version ? {'MCP-Protocol-Version': version} : {}),
        },
    };
}

async function responseBody(response) {
    const bytes = [];
    let size = 0;
    for await (const chunk of response) {
        size += chunk.length;
        if (size > maxResponse) throw new RelayError('MCP_RESPONSE_TOO_LARGE');
        bytes.push(chunk);
    }
    try {
        return JSON.parse(decoder.decode(Buffer.concat(bytes, size)));
    } catch {
        throw new RelayError('MCP_RESPONSE_INVALID');
    }
}

async function receive(response, id, token) {
    const status = response.statusCode;
    if (id === undefined && status === 202) {
        response.destroy();
        return;
    }
    if (status !== 200 || id === undefined) throw new RelayError('MCP_HTTP_' + status);
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers['content-type']))
        throw new RelayError('MCP_RESPONSE_TYPE');
    const rpc = await responseBody(response);
    if (rpc?.jsonrpc !== '2.0' || rpc.id !== id || ('result' in rpc) === ('error' in rpc))
        throw new RelayError('MCP_RESPONSE_INVALID');
    const result = 'result' in rpc ? {result: rpc.result} : {error: rpc.error};
    const reply = {jsonrpc: '2.0', id, ...result};
    if (JSON.stringify(reply).includes(token)) throw new RelayError('MCP_RESPONSE_INVALID');
    return reply;
}

function post(request, opts, body, id, token, timeoutMs) {
    let timer;
    return new Promise((resolve, reject) => {
        const req = request(opts, res => {
            receive(res, id, token).then(resolve, error => {
                reject(error);
                res.destroy();
            });
        });
        req.on('error', reject);
        timer = setTimeout(() => {
            reject(new RelayError('MCP_TIMEOUT'));
            req.destroy();
        }, timeoutMs);
        req.end(body);
    }).finally(() => clearTimeout(timer));
}

export function createForwarder(config, request = httpsRequest, timeoutMs = 610_000) {
    let version;
    return async (rpc, body) => {
        const opts = options(config, Buffer.byteLength(body), version);
        const reply = await post(request, opts, body, rpc.id, config.token, timeoutMs);
        if (rpc.method === 'initialize' && versions.includes(reply?.result?.protocolVersion))
            version = reply.result.protocolVersion;
        return reply;
    };
}
