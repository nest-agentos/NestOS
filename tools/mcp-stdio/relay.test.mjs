import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {test} from 'node:test';
import {createForwarder} from './https.mjs';
import {relay} from './relay.mjs';

const config = {hostname: 'nest.test', port: 2000, secureContext: {}, token: 'nmg_' + 'a'.repeat(43)};
const rpc = (id, method = 'ping', params) => ({jsonrpc: '2.0', id, method, params});
const line = request => JSON.stringify(request) + '\n';
const answer = (id, result = {}) => ({jsonrpc: '2.0', id, result});
const finite = value => Readable.from([Buffer.from(value)]);

function mockRequest(handle) {
    return (opts, receive) => {
        const req = new EventEmitter();
        req.destroy = () => req.emit('close');
        req.end = body => {
            const result = handle(opts, JSON.parse(body));
            if (result instanceof Error) return req.emit('error', result);
            const {status = 200, payload = '', type = 'application/json'} = result;
            const stream = finite(payload);
            receive(Object.assign(stream, {statusCode: status, headers: {'content-type': type}}));
        };
        return req;
    };
}

async function run(chunks, forward) {
    const replies = [], logs = [];
    await relay(Readable.from(chunks), forward, reply => replies.push(reply), log => logs.push(log));
    return {replies, logs};
}

test('fixed mTLS endpoint, fixed headers, negotiated protocol and notification without a response', async () => {
    const calls = [];
    const forward = createForwarder(config, mockRequest((opts, input) => {
        calls.push({opts, input});
        if (input.id === undefined) return {status: 202};
        return {payload: JSON.stringify(answer(input.id, {protocolVersion: '2025-06-18'}))};
    }));
    await run([line(rpc(1, 'initialize', {protocolVersion: '2025-06-18'}))], forward);
    const params = {name: 'fs_read', arguments: {path: '/private', headers: {Authorization: 'wrong'}, note: '中文'}};
    const {replies} = await run([line(rpc(undefined, 'notifications/initialized')), line(rpc('2', 'tools/call', params))], forward);
    assert.deepEqual(replies.map(x => x.id), ['2']);
    assert.equal(calls.length, 3);
    const {opts, input} = calls.at(-1);
    assert.deepEqual(opts, {protocol: 'https:', method: 'POST', path: '/api/mcp', hostname: 'nest.test',
        port: 2000, secureContext: config.secureContext, agent: false, rejectUnauthorized: true,
        headers: {'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(JSON.stringify(input)),
            Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + config.token,
            'MCP-Protocol-Version': '2025-06-18'}});
    assert.equal(opts.secureContext, config.secureContext);
    assert.deepEqual(input.params, params);
});

test('bad input, batch, arbitrary transport properties and oversized UTF-8 lines never reach HTTPS', async () => {
    const received = [];
    const exact = JSON.stringify(rpc(6)).padEnd(32768);
    const {replies} = await run([Buffer.from([0xff, 10]), '[{}]\n{\n', line({...rpc(2), headers: {}}),
        line({...rpc(3), path: '/api/mcp/grants'}), '字'.repeat(10922), '字'.repeat(20000),
        '\n' + exact + '\n', line(rpc(7)).trimEnd()], async request => {
        received.push(request.id);
        return answer(request.id);
    });
    assert.deepEqual(received, [6, 7]);
    assert.deepEqual(replies.filter(x => x.error).map(x => x.error.code), [-32700, -32600, -32700, -32600, -32600, -32600]);
});

test('controls retain two slots while six analyses are running, excess work is refused', async () => {
    const received = [];
    const names = [...Array(7).fill('session_batch'), 'operation_status', 'operation_cancel', 'operation_status'];
    const {replies} = await run(names.map((name, id) => line(rpc(id, 'tools/call', {name}))), async request => {
        received.push(request.id);
        await new Promise(resolve => setImmediate(resolve));
        return answer(request.id);
    });
    assert.deepEqual(received, [0, 1, 2, 3, 4, 5, 7, 8]);
    assert.deepEqual(replies.filter(x => x.error?.message === 'MCP_RELAY_BUSY').map(x => x.id), [6, 9]);
    assert.equal(replies.length, 10);
});

test('no redirects, raw transport details, oversized responses, unmatched IDs or credentials in output', async () => {
    const secret = 'PEM and mail body must stay private';
    const cases = [
        [{status: 307, payload: secret}, 'MCP_HTTP_307'],
        [{status: 401, payload: secret}, 'MCP_HTTP_401'],
        [{status: 202}, 'MCP_HTTP_202'],
        [new Error(secret), 'MCP_TRANSPORT_ERROR'],
        [{type: 'text/plain', payload: secret}, 'MCP_RESPONSE_TYPE'],
        [{payload: 'x'.repeat(1048577)}, 'MCP_RESPONSE_TOO_LARGE'],
        [{payload: JSON.stringify(answer(999))}, 'MCP_RESPONSE_INVALID'],
        [{payload: JSON.stringify(answer(1, {key: config.token}))}, 'MCP_RESPONSE_INVALID'],
    ];
    for (const [response, code] of cases) {
        let calls = 0;
        const forward = createForwarder(config, mockRequest(() => {calls++; return response;}));
        const output = await run([line(rpc(1, 'tools/call', {name: secret}))], forward);
        assert.equal(calls, 1);
        assert.equal(output.replies[0].error.message, code);
        assert.equal(output.logs[0].code, code);
        assert.equal(JSON.stringify(output).includes(secret), false);
        assert.equal(JSON.stringify(output).includes(config.token), false);
    }
});

test('total timeout destroys request and does not retry or reply to notifications', async () => {
    let closed = 0;
    const forward = createForwarder(config, () => {
        const req = new EventEmitter();
        req.end = () => {};
        req.destroy = () => {closed++;};
        return req;
    }, 5);
    const {replies, logs} = await run([line(rpc(1)) + line(rpc(undefined, 'notifications/initialized'))], forward);
    assert.equal(closed, 2);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].error.message, 'MCP_TIMEOUT');
    assert.deepEqual(logs.map(entry => entry.code), ['MCP_TIMEOUT', 'MCP_TIMEOUT']);
});

test('signs the exact body and one challenge without replaying the tool on another failure',async()=>{
    const {generateKeyPairSync,verify,randomBytes}=await import('node:crypto');
    const {privateKey,publicKey}=generateKeyPairSync('ed25519'),nonce=randomBytes(32).toString('base64url');
    let calls=0;
    const client=createForwarder({...config,instanceKey:privateKey},mockRequest(({headers},body)=>{
        if(++calls===1)return {status:401,payload:JSON.stringify({nonce,code:'MCP_INSTANCE_PROOF_REQUIRED'})};
        const [token,challenge,signature]=headers.Authorization.split('.');
        assert.equal(token,'Bearer '+config.token);
        assert.equal(challenge,nonce);
        assert.ok(verify(null,Buffer.from('nestos-mcp-v1\n'+nonce+'\n'+JSON.stringify(body)),publicKey,Buffer.from(signature,'base64url')));
        return {payload:JSON.stringify(answer(body.id))};
    }));
    assert.deepEqual(await client(rpc(7),JSON.stringify(rpc(7))),answer(7));
    assert.equal(calls,2);
});
